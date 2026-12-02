import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { ttlGateOpen } from "@/lib/cache/ttl";
import { reminderAllowed, shouldRemind } from "@/lib/notifications/logic";
import { getRule } from "@/lib/notifications/rules";
import { allHitlistLeadIds, seesHitlistLeads } from "@/lib/hitlist/visibility";
import { getUserPermissions } from "@/lib/permissions/resolver";

type ReminderSetting = { enabled: boolean; statuses?: string[] | null };

/**
 * Per-user reminder settings for the agents in play. Tolerates the `statuses`
 * column not existing yet (migration 0066): falls back to enabled-only rows.
 */
async function loadReminderSettings(
  admin: ReturnType<typeof createAdminClient>,
  userIds: string[],
): Promise<Map<string, ReminderSetting>> {
  const map = new Map<string, ReminderSetting>();
  if (!userIds.length) return map;
  const res = await admin
    .from("user_notification_settings")
    .select("user_id, enabled, statuses")
    .eq("event_key", "followup_reminder")
    .in("user_id", userIds);
  let data = res.data;
  const error = res.error;
  if (error && /statuses/i.test(error.message)) {
    const fallback = await admin
      .from("user_notification_settings")
      .select("user_id, enabled")
      .eq("event_key", "followup_reminder")
      .in("user_id", userIds);
    data = (fallback.data ?? []) as unknown as typeof data;
  }
  for (const row of data ?? []) {
    map.set(row.user_id as string, {
      enabled: Boolean(row.enabled),
      statuses: (row as { statuses?: string[] | null }).statuses ?? null,
    });
  }
  return map;
}

export const runtime = "nodejs";

export async function POST(req: Request) {
  const expected = process.env.WGE_PROCESSOR_SECRET;
  const secret = req.headers.get("x-wge-secret");
  // Fail closed: if the secret isn't configured, reject everything (never
  // process unauthenticated, which would otherwise pass when expected is undefined).
  if (!expected || !secret || secret !== expected) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const rule = await getRule("followup_reminder");
    if (!rule || !rule.enabled) {
      return NextResponse.json({ created: 0 });
    }

    const admin = createAdminClient();

    const { data: leads } = await admin
      .from("leads")
      .select("id, business_name, agent_id, status, follow_up_time")
      .is("deleted_at", null)
      .not("follow_up_time", "is", null)
      .not("agent_id", "is", null)
      .in("status", ["Ready", "Long Term"]);

    if (!leads || leads.length === 0) {
      return NextResponse.json({ created: 0 });
    }

    const agentIds = Array.from(new Set(leads.map((l) => l.agent_id as string)));
    const settings = await loadReminderSettings(admin, agentIds);
    // No reminder about a HitList lead to an agent who can't see it any more
    // ("View HitList Leads").
    const onHitlist = await allHitlistLeadIds(admin).catch(() => new Set<string>());
    const seesHitlist = new Map<string, boolean>();
    for (const id of new Set(leads.filter((l) => onHitlist.has(l.id)).map((l) => l.agent_id as string))) {
      seesHitlist.set(id, seesHitlistLeads(await getUserPermissions(id)));
    }

    const now = new Date();
    const rows: {
      user_id: string;
      event_key: string;
      lead_id: string;
      title: string;
      body: string;
      dedup_key: string;
      target_url: string;
      bell: string;
      deliver_after: string;
    }[] = [];

    for (const lead of leads) {
      if (!shouldRemind(lead.follow_up_time, rule.delay_minutes, now)) continue;
      if (!reminderAllowed(lead.status, settings.get(lead.agent_id))) continue;
      if (onHitlist.has(lead.id) && !seesHitlist.get(lead.agent_id)) continue;
      rows.push({
        user_id: lead.agent_id,
        event_key: "followup_reminder",
        lead_id: lead.id,
        title: "Follow-up due soon",
        body: `${lead.business_name} — follow up soon`,
        dedup_key: `followup_reminder:${lead.id}:${lead.follow_up_time}:${lead.agent_id}`,
        target_url: `/leads/${lead.id}`,
        bell: "general",
        deliver_after: now.toISOString(),
      });
    }

    if (rows.length) {
      await admin
        .from("notifications")
        .upsert(rows, { onConflict: "dedup_key", ignoreDuplicates: true });
    }

    // Housekeeping piggybacked on the poller: a notification nobody opened in
    // 30 days is noise, not news — auto-mark it read so bells stay honest
    // signals. Gated to every 6h: running it on EVERY tick was thousands of
    // needless daily UPDATE scans + WAL for a 30-DAY policy (disk-IO budget
    // incident, 2026-08-17) — hours of lag on a month-scale rule costs nothing.
    if (ttlGateOpen("notifications", "auto-read-housekeeping", 6 * 3_600_000)) {
      try {
        const cutoff = new Date(now.getTime() - 30 * 86_400_000).toISOString();
        await admin
          .from("notifications")
          .update({ read_at: now.toISOString() })
          .is("read_at", null)
          .lt("created_at", cutoff);
      } catch {
        /* best-effort */
      }
    }

    return NextResponse.json({ created: rows.length });
  } catch (error) {
    return NextResponse.json({ error }, { status: 500 });
  }
}
