import type { createAdminClient } from "@/lib/supabase/admin";
import { hiddenLeadIds } from "@/lib/hitlist/visibility";

type Admin = ReturnType<typeof createAdminClient>;

/** `hidden`: HitList leads the user can't see ("View HitList Leads") — their
 *  tickets are out of scope whatever else applies. */
export type TicketScope = ({ all: true } | { all: false; leadIds: Set<string> }) & { hidden?: Set<string> };

/**
 * Resolve which tickets a user may see. With `tickets.view_all` the whole
 * queue is visible; otherwise only tickets the user created or tickets on
 * leads currently assigned to them (leads.agent_id = userId, non-deleted).
 */
export async function allowedTicketScope(
  admin: Admin,
  userId: string,
  perms: Set<string>
): Promise<TicketScope> {
  const hidden = await hiddenLeadIds(admin, perms);
  const extra = hidden.size ? { hidden } : {};
  if (perms.has("tickets.view_all")) return { all: true, ...extra };
  const { data } = await admin
    .from("leads")
    .select("id")
    .eq("agent_id", userId)
    .is("deleted_at", null);
  return { all: false, leadIds: new Set((data ?? []).map((l) => l.id as string).filter((id) => !hidden.has(id))), ...extra };
}

export function ticketInScope(
  t: { created_by: string | null; lead_id: string },
  userId: string,
  scope: TicketScope
): boolean {
  if (scope.hidden?.has(t.lead_id)) return false;
  if (scope.all) return true;
  return (t.created_by !== null && t.created_by === userId) || scope.leadIds.has(t.lead_id);
}

/**
 * Object-level gate for ticket mutations (resolve, item toggles): the actor
 * must have the ticket in view scope OR be its current assignee. Assignees
 * stay able to work tickets on leads that aren't theirs.
 */
export function canActOnTicket(
  t: { created_by: string | null; lead_id: string; assigned_to: string | null },
  userId: string,
  scope: TicketScope
): boolean {
  if (scope.hidden?.has(t.lead_id)) return false;
  return ticketInScope(t, userId, scope) || t.assigned_to === userId;
}
