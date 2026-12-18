import type { SupabaseClient } from "@supabase/supabase-js";
import { permissionsOf } from "@/lib/assistant/actions/people";
import { ttlCached, ttlInvalidate } from "@/lib/cache/ttl";
import { isTechMember, MCP_PERMISSION } from "@/lib/permissions/techOnly";

/**
 * Who may have Claude connected: an active Tech member holding
 * "Connect Claude (MCP)". Checked when connecting, on every refresh, and (from
 * a one-minute cache) on every call — so losing any of them ends the access.
 * SERVER ONLY.
 */

export const GATE_MESSAGES = {
  noPermission: "You need the Connect Claude (MCP) permission. Only Tech department members can have it.",
  notTech: "Connect Claude (MCP) is only for members of the Tech department.",
  inactive: "This account is deactivated.",
  unknown: "That account no longer exists.",
} as const;

export type McpAccess = { allowed: true; userId: string; displayName: string } | { allowed: false; reason: string };

export async function checkMcpAccess(admin: SupabaseClient, userId: string): Promise<McpAccess> {
  const no = (reason: string): McpAccess => ({ allowed: false, reason });
  const [{ data: profile, error }, { data: auth, error: authError }] = await Promise.all([
    admin.from("profiles").select("id, display_name, is_active, is_system").eq("id", userId).maybeSingle(),
    admin.auth.admin.getUserById(userId),
  ]);
  // A lookup that failed is not an answer: never let someone in (or tell them
  // they were removed) because the database was busy.
  if (error) throw new Error(`Could not check MCP access: ${error.message}`);
  if (!profile) return no(GATE_MESSAGES.unknown);
  if (authError) throw new Error(`Could not check MCP access: ${authError.message}`);
  const bannedUntil = (auth?.user as { banned_until?: string } | null)?.banned_until;
  if (profile.is_active === false || profile.is_system || (bannedUntil && Date.parse(bannedUntil) > Date.now())) {
    return no(GATE_MESSAGES.inactive);
  }
  if (!(await permissionsOf(admin, userId, { strict: true })).has(MCP_PERMISSION)) return no(GATE_MESSAGES.noPermission);
  if (!(await isTechMember(admin, userId))) return no(GATE_MESSAGES.notTech);
  return { allowed: true, userId, displayName: (profile.display_name as string | null) || "Someone" };
}

const GATE_TTL_MS = 60_000;

export function cachedMcpAccess(admin: SupabaseClient, userId: string): Promise<McpAccess> {
  return ttlCached("mcp-gate", userId, GATE_TTL_MS, () => checkMcpAccess(admin, userId));
}

export function invalidateMcpAccess(userId?: string): void {
  ttlInvalidate("mcp-gate", userId);
}
