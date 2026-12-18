import type { createAdminClient } from "@/lib/supabase/admin";

type Admin = ReturnType<typeof createAdminClient>;

/**
 * HitList leads assigned to closers (migration 0103, lead_hitlist.assigned_closer_id).
 *
 * One closer per HitList lead. HitList managers (hitlist.manage — admins)
 * assign with one click or in bulk; everyone who sees the HitList sees who has
 * which lead and can filter by it. Closers are the members of the Closing
 * department (the same list as the lead's "Closed by" picker). Separate from
 * leads.closed_by, which stays the record of who closed the deal.
 */

/** Lead id → assigned closer's id (HitList leads that have one). */
export type HitlistAssignees = Record<string, string>;
export type Closer = { id: string; name: string };

/** At most this many leads in one bulk assignment. */
export const MAX_BULK_ASSIGN = 500;
const CHUNK = 150;

/** Every HitList lead's closer. Empty before migration 0103 (no such column yet). */
export async function loadHitlistAssignees(admin: Admin): Promise<HitlistAssignees> {
  const { data, error } = await admin.from("lead_hitlist").select("lead_id, assigned_closer_id").not("assigned_closer_id", "is", null);
  if (error || !data) return {};
  const map: HitlistAssignees = {};
  for (const r of data as { lead_id: string; assigned_closer_id: string | null }[]) if (r.assigned_closer_id) map[r.lead_id] = r.assigned_closer_id;
  return map;
}

/** The Closing department's members, A→Z. */
export async function loadClosers(admin: Admin): Promise<Closer[]> {
  const { data: dept } = await admin.from("departments").select("id").eq("slug", "closing").maybeSingle();
  if (!dept) return [];
  const { data: members } = await admin
    .from("department_members")
    .select("user_id, profiles!department_members_user_id_fkey(id, display_name, is_active)")
    .eq("department_id", (dept as { id: string }).id);
  type Row = { profiles: { id: string; display_name: string | null; is_active?: boolean | null } | null };
  return ((members ?? []) as unknown as Row[])
    .filter((m) => m.profiles?.id && m.profiles.is_active !== false)
    .map((m) => ({ id: m.profiles!.id, name: m.profiles!.display_name?.trim() || "Unnamed closer" }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export type AssignResult =
  | { ok: true; assigned: string[]; skipped: string[] }
  | { ok: false; status: number; error: string };

/**
 * Assign HitList leads to a closer (or take them off a closer with null).
 * Only leads ON the HitList are touched; others come back in `skipped`.
 * Each change is logged on its lead; the closer hears about it once.
 */
export async function assignHitlistCloser(
  admin: Admin,
  args: { leadIds: string[]; closerId: string | null; actorId: string },
): Promise<AssignResult> {
  const leadIds = [...new Set(args.leadIds.filter((x) => typeof x === "string" && x))];
  if (!leadIds.length) return { ok: false, status: 400, error: "Pick at least one lead." };
  if (leadIds.length > MAX_BULK_ASSIGN) return { ok: false, status: 400, error: `At most ${MAX_BULK_ASSIGN} leads at a time.` };

  let closerName: string | null = null;
  if (args.closerId) {
    const closer = (await loadClosers(admin)).find((c) => c.id === args.closerId);
    if (!closer) return { ok: false, status: 422, error: "That person isn't a closer (Closing department)." };
    closerName = closer.name;
  }

  // Which of them are on the HitList, and with which closer now.
  const current = new Map<string, string | null>();
  for (let i = 0; i < leadIds.length; i += CHUNK) {
    const { data, error } = await admin
      .from("lead_hitlist")
      .select("lead_id, assigned_closer_id")
      .in("lead_id", leadIds.slice(i, i + CHUNK));
    if (error) {
      return /assigned_closer_id/.test(error.message)
        ? { ok: false, status: 503, error: "Closer assignment isn't set up in the database yet (migration 0103)." }
        : { ok: false, status: 500, error: error.message };
    }
    for (const r of (data ?? []) as { lead_id: string; assigned_closer_id: string | null }[]) current.set(r.lead_id, r.assigned_closer_id);
  }
  const skipped = leadIds.filter((id) => !current.has(id));
  const changing = leadIds.filter((id) => current.has(id) && current.get(id) !== args.closerId);
  if (!changing.length) return { ok: true, assigned: [], skipped };

  const now = new Date().toISOString();
  for (let i = 0; i < changing.length; i += CHUNK) {
    const { error } = await admin
      .from("lead_hitlist")
      .update({ assigned_closer_id: args.closerId, assigned_by: args.actorId, assigned_at: now, updated_at: now })
      .in("lead_id", changing.slice(i, i + CHUNK));
    if (error) return { ok: false, status: 500, error: error.message };
  }

  await admin.from("activity_log").insert(
    changing.map((id) => ({
      user_id: args.actorId,
      action: "lead.hitlist_closer",
      entity_type: "lead",
      entity_id: id,
      old_value: { hitlist_closer: current.get(id) ?? null },
      new_value: { hitlist_closer: args.closerId, closer_name: closerName },
    })),
  );

  if (args.closerId) await notifyCloser(admin, args.closerId, changing, args.actorId);
  return { ok: true, assigned: changing, skipped };
}

async function notifyCloser(admin: Admin, closerId: string, leadIds: string[], actorId: string): Promise<void> {
  try {
    const { notify } = await import("@/lib/notifications/notify");
    const nonce = new Date().toISOString();
    if (leadIds.length === 1) {
      const { data } = await admin.from("leads").select("business_name").eq("id", leadIds[0]).maybeSingle();
      const name = (data as { business_name?: string | null } | null)?.business_name ?? "A lead";
      await notify(
        "hitlist_assigned",
        { leadId: leadIds[0], hitlistCloser: { user_id: closerId }, actorId },
        {
          title: "HitList lead assigned to you",
          body: `${name} is yours on the HitList.`,
          dedupKey: `hitlist_assigned:${leadIds[0]}:${closerId}:${nonce}`,
          targetUrl: `/leads/${leadIds[0]}`,
        },
      );
      return;
    }
    await notify(
      "hitlist_assigned",
      { hitlistCloser: { user_id: closerId }, actorId },
      {
        title: `${leadIds.length} HitList leads assigned to you`,
        body: `You have ${leadIds.length} new HitList leads.`,
        dedupKey: `hitlist_assigned:bulk:${closerId}:${nonce}`,
        targetUrl: `/hitlist?closer=${closerId}`,
      },
    );
  } catch {
    /* a notification is never worth failing the assignment over */
  }
}
