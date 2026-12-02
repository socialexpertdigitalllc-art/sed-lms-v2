import type { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { VIEW_HITLIST_LEADS, seesHitlistLeads } from "./permission";

type Admin = ReturnType<typeof createAdminClient>;

/**
 * "View HitList Leads" (migration 0104). Once a lead is on the HitList only
 * people with this permission see it, anywhere in the LMS; off the HitList it
 * is visible again under the usual rules.
 *
 * The database enforces it for every read made with the person's own session
 * (the leads read policy, and every table whose policy looks at leads). The
 * service-role reads (createAdminClient) bypass that, so the routes that use
 * them re-check here — the same pattern as their hand-written ownership check.
 */
export { VIEW_HITLIST_LEADS, seesHitlistLeads };

const PAGE = 1000;

/** The lead ids in a lead_hitlist read (only real ones: a row must carry a lead_id). */
function leadIdsOf(data: unknown): string[] {
  return Array.isArray(data)
    ? data.map((r) => (r as { lead_id?: unknown } | null)?.lead_id).filter((x): x is string => typeof x === "string")
    : [];
}

/** Every lead on the HitList. One read; paged only past the API's 1,000-row page. */
export async function allHitlistLeadIds(admin: Admin): Promise<Set<string>> {
  const { data, error } = await admin.from("lead_hitlist").select("lead_id");
  if (error) throw new Error(`HitList read failed: ${error.message}`);
  const first = leadIdsOf(data);
  if (first.length < PAGE) return new Set(first);
  const ids = new Set<string>();
  for (let from = 0; ; from += PAGE) {
    const { data: page, error: e } = await admin
      .from("lead_hitlist")
      .select("lead_id")
      .order("lead_id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (e) throw new Error(`HitList read failed: ${e.message}`);
    const got = leadIdsOf(page);
    for (const id of got) ids.add(id);
    if (got.length < PAGE) break;
  }
  return ids;
}

/**
 * The HitList leads these permissions may NOT see: none for someone with
 * hitlist.view_leads, every HitList lead otherwise.
 */
export async function hiddenLeadIds(admin: Admin, perms: Set<string>): Promise<Set<string>> {
  return seesHitlistLeads(perms) ? new Set() : allHitlistLeadIds(admin);
}

/** Is this one lead hidden from these permissions? (one indexed lookup) */
export async function isLeadHidden(admin: Admin, perms: Set<string>, leadId: string): Promise<boolean> {
  if (seesHitlistLeads(perms)) return false;
  const { data, error } = await admin.from("lead_hitlist").select("lead_id").eq("lead_id", leadId).maybeSingle();
  if (error) throw new Error(`HitList read failed: ${error.message}`);
  return (data as { lead_id?: unknown } | null)?.lead_id === leadId;
}

/** The subset of `leadIds` that are on the HitList. */
export async function hitlistedAmong(admin: Admin, leadIds: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  const ids = [...new Set(leadIds.filter(Boolean))];
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = ids.slice(i, i + 150);
    const { data, error } = await admin.from("lead_hitlist").select("lead_id").in("lead_id", chunk);
    if (error) throw new Error(`HitList read failed: ${error.message}`);
    for (const id of leadIdsOf(data)) if (chunk.includes(id)) out.add(id);
  }
  return out;
}

/**
 * Of `userIds`, who may hear about `leadId`? Everyone when the lead is not on
 * the HitList; otherwise only those with hitlist.view_leads (a notification
 * names the lead and links to it).
 */
export async function usersWhoMaySeeLead(admin: Admin, leadId: string, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return userIds;
  try {
    const { data, error } = await admin.from("lead_hitlist").select("lead_id").eq("lead_id", leadId).maybeSingle();
    if (error || (data as { lead_id?: unknown } | null)?.lead_id !== leadId) return userIds;
    const allowed = await Promise.all(userIds.map(async (u) => seesHitlistLeads(await getUserPermissions(u))));
    return userIds.filter((_, i) => allowed[i]);
  } catch {
    // Can't tell (a failed read): a notification is not worth losing over it.
    return userIds;
  }
}
