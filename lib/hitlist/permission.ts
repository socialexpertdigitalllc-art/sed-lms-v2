/**
 * "View HitList Leads" (migration 0105): once a lead is on the HitList only
 * people with this permission see it, anywhere in the LMS. Safe to import in
 * the browser; the server-side checks are in ./visibility.ts.
 */
export const VIEW_HITLIST_LEADS = "hitlist.view_leads";

/** Do these permissions see HitList leads? */
export function seesHitlistLeads(perms: Set<string>): boolean {
  return perms.has(VIEW_HITLIST_LEADS);
}
