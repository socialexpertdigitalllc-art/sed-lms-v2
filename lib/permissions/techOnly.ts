import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * "Connect Claude (MCP)" lets Claude do anything in the LMS, so only members
 * of the Tech department can hold it. The grant routes check this first, and
 * two database triggers (migration 0108) refuse any other path.
 */
export const MCP_PERMISSION = "mcp.access";
export const MCP_TECH_ONLY_MESSAGE = "Connect Claude (MCP) can only be given to members of the Tech department.";

/** Is this person in the Tech department (slug "tech")? Throws when it can't be looked up. */
export async function isTechMember(admin: SupabaseClient, userId: string): Promise<boolean> {
  const { data: dept, error: deptError } = await admin.from("departments").select("id").eq("slug", "tech").maybeSingle();
  if (deptError) throw new Error(`Could not check the Tech department: ${deptError.message}`);
  if (!dept) return false;
  const { data: membership, error } = await admin
    .from("department_members")
    .select("user_id")
    .eq("department_id", dept.id)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw new Error(`Could not check the Tech department: ${error.message}`);
  return Boolean(membership);
}

/** The triggers raise check_violation. */
export function isTechOnlyViolation(error: { code?: string } | null | undefined): boolean {
  return error?.code === "23514";
}
