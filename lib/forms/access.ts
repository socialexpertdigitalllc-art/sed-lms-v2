import type { createAdminClient } from "@/lib/supabase/admin";
import { hiddenLeadIds } from "@/lib/hitlist/visibility";

type Admin = ReturnType<typeof createAdminClient>;

/**
 * Who may see which endpoints/submissions. Mirrors lib/tickets/scope.ts:
 * `leads.view_all` sees everything; otherwise only rows on leads currently
 * assigned to the user. Endpoints with no lead are visible only to managers.
 */
/** `hidden`: HitList leads the user can't see ("View HitList Leads") — their
 *  endpoints and submissions are out of scope whatever else applies. */
export type FormScope = ({ all: true; manage: boolean } | { all: false; leadIds: Set<string>; manage: boolean }) & {
  hidden?: Set<string>;
};

export async function allowedFormScope(admin: Admin, userId: string, perms: Set<string>): Promise<FormScope> {
  const manage = perms.has("forms.manage");
  const hidden = await hiddenLeadIds(admin, perms);
  const extra = hidden.size ? { hidden } : {};
  if (perms.has("leads.view_all")) return { all: true, manage, ...extra };
  // Agent OR closer: the form_submission_received rule can target lead_closer,
  // so a closer's bell must land on a page that shows them the submission.
  const { data } = await admin
    .from("leads")
    .select("id")
    .or(`agent_id.eq.${userId},closed_by.eq.${userId}`)
    .is("deleted_at", null);
  return {
    all: false,
    leadIds: new Set((data ?? []).map((l) => l.id as string).filter((id) => !hidden.has(id))),
    manage,
    ...extra,
  };
}

export function endpointInScope(e: { lead_id: string | null }, scope: FormScope): boolean {
  if (e.lead_id !== null && scope.hidden?.has(e.lead_id)) return false;
  if (scope.all) return true;
  if (e.lead_id === null) return scope.manage;
  return scope.leadIds.has(e.lead_id);
}

/** Submissions carry a denormalised lead_id, so the same rule applies. */
export const submissionInScope = endpointInScope;

/** May the caller ATTACH work to this lead? Null (no lead) is always fine —
 *  lead-less endpoints are a manager concern and the caller already holds
 *  forms.manage on every path that gets here. */
export function leadInScope(leadId: string | null, scope: FormScope): boolean {
  if (leadId !== null && scope.hidden?.has(leadId)) return false;
  if (leadId === null || scope.all) return true;
  return scope.leadIds.has(leadId);
}
