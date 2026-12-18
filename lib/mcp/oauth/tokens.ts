import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { checkMcpAccess } from "@/lib/mcp/gate";
import { ACCESS_TOKEN_TTL_S, REFRESH_REUSE_GRACE_S, REFRESH_TOKEN_TTL_S } from "./config";
import { randomToken, sha256Hex } from "./crypto";
import type { OAuthError } from "./http";

/**
 * Claude's tokens. An access token lasts an hour; each refresh swaps the pair
 * for a new one, and the rows of one connection share a family id, so ending
 * it ends them all. SERVER ONLY.
 */

export interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

type Now = () => number;
const iso = (ms: number) => new Date(ms).toISOString();
const fail = (what: string, error: { message: string } | null) => {
  if (error) throw new Error(`Could not ${what}: ${error.message}`);
};

export async function issueTokens(
  admin: SupabaseClient,
  input: { userId: string; clientId: string; scope: string; familyId?: string },
  now: Now = Date.now,
): Promise<TokenResponse> {
  const access = randomToken();
  const refresh = randomToken();
  const { error } = await admin.from("mcp_tokens").insert({
    family_id: input.familyId ?? randomUUID(),
    user_id: input.userId,
    client_id: input.clientId,
    access_hash: sha256Hex(access),
    refresh_hash: sha256Hex(refresh),
    scope: input.scope,
    access_expires_at: iso(now() + ACCESS_TOKEN_TTL_S * 1000),
    refresh_expires_at: iso(now() + REFRESH_TOKEN_TTL_S * 1000),
    created_at: iso(now()),
  });
  fail("save the tokens", error);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope: input.scope };
}

export async function refreshTokens(
  admin: SupabaseClient,
  input: { refreshToken: string; clientId: string },
  now: Now = Date.now,
): Promise<{ ok: true; userId: string; tokens: TokenResponse } | { ok: false; body: OAuthError }> {
  const no = (error_description: string) => ({ ok: false as const, body: { error: "invalid_grant", error_description } });
  const { data: row, error } = await admin
    .from("mcp_tokens")
    .select("id, family_id, user_id, client_id, scope, refresh_expires_at, rotated_at, revoked_at")
    .eq("refresh_hash", sha256Hex(input.refreshToken))
    .maybeSingle();
  fail("check the refresh token", error);
  if (!row || row.client_id !== input.clientId || row.revoked_at || Date.parse(row.refresh_expires_at as string) <= now()) {
    return no("This connection has ended. Connect to the LMS again.");
  }
  const familyId = row.family_id as string;
  const userId = row.user_id as string;

  // Asked fresh, not from the cache. A check that fails throws: the client
  // tries again instead of being disconnected by a busy database.
  const access = await checkMcpAccess(admin, userId);
  if (!access.allowed) {
    await revokeFamily(admin, familyId, now);
    return no(access.reason);
  }

  let rotatedAt = row.rotated_at as string | null;
  if (!rotatedAt) {
    const { data: claimed, error: claimError } = await admin
      .from("mcp_tokens")
      .update({ rotated_at: iso(now()) })
      .eq("id", row.id as string)
      .is("rotated_at", null)
      .is("revoked_at", null)
      .select("id")
      .maybeSingle();
    fail("swap the tokens", claimError);
    if (!claimed) rotatedAt = iso(now()); // another request swapped it this very moment
  }
  if (rotatedAt) {
    if (now() - Date.parse(rotatedAt) > REFRESH_REUSE_GRACE_S * 1000) {
      // An old token turning up later is a copy someone kept.
      await revokeFamily(admin, familyId, now);
      return no("This connection has ended. Connect to the LMS again.");
    }
    // A retry: the pair it never received is dropped. One already in use
    // belongs to another copy of Claude on the same sign-in, and stays.
    const { error: dropError } = await admin
      .from("mcp_tokens")
      .update({ revoked_at: iso(now()) })
      .eq("family_id", familyId)
      .neq("id", row.id as string)
      .gte("created_at", rotatedAt)
      .is("last_used_at", null)
      .is("rotated_at", null)
      .is("revoked_at", null);
    fail("swap the tokens", dropError);
  }
  return { ok: true, userId, tokens: await issueTokens(admin, { userId, clientId: input.clientId, scope: row.scope as string, familyId }, now) };
}

export async function verifyAccessToken(
  admin: SupabaseClient,
  token: string,
  now: Now = Date.now,
): Promise<{ tokenId: string; familyId: string; userId: string; clientId: string; expiresAt: number } | null> {
  const { data: row, error } = await admin
    .from("mcp_tokens")
    .select("id, family_id, user_id, client_id, access_expires_at, rotated_at, revoked_at, last_used_at")
    .eq("access_hash", sha256Hex(token))
    .maybeSingle();
  fail("check the token", error);
  if (!row || row.revoked_at) return null;
  const expires = Date.parse(row.access_expires_at as string);
  if (expires <= now()) return null;
  if (row.rotated_at && now() - Date.parse(row.rotated_at as string) > REFRESH_REUSE_GRACE_S * 1000) return null;
  if (!row.last_used_at || now() - Date.parse(row.last_used_at as string) >= 60_000) {
    await admin.from("mcp_tokens").update({ last_used_at: iso(now()) }).eq("id", row.id as string);
  }
  return { tokenId: row.id as string, familyId: row.family_id as string, userId: row.user_id as string, clientId: row.client_id as string, expiresAt: expires / 1000 };
}

export async function revokeFamily(admin: SupabaseClient, familyId: string, now: Now = Date.now): Promise<void> {
  const { error } = await admin.from("mcp_tokens").update({ revoked_at: iso(now()) }).eq("family_id", familyId).is("revoked_at", null);
  fail("end the connection", error);
}

/** Ends the connection a token (either kind) belongs to, if it is this client's. */
export async function revokeByToken(admin: SupabaseClient, token: string, clientId: string, now: Now = Date.now): Promise<void> {
  const hash = sha256Hex(token);
  for (const column of ["access_hash", "refresh_hash"]) {
    const { data, error } = await admin.from("mcp_tokens").select("family_id, client_id").eq(column, hash).maybeSingle();
    fail("end the connection", error);
    if (data && data.client_id === clientId) return revokeFamily(admin, data.family_id as string, now);
  }
}

export interface McpConnection {
  familyId: string;
  clientName: string;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
}

/** A person's live connections, newest first. */
export async function listConnections(admin: SupabaseClient, userId: string, now: Now = Date.now): Promise<McpConnection[]> {
  const { data, error } = await admin
    .from("mcp_tokens")
    .select("family_id, client_id, created_at, last_used_at, refresh_expires_at")
    .eq("user_id", userId)
    .is("revoked_at", null)
    .order("created_at", { ascending: true });
  fail("list the connections", error);
  const rows = (data ?? []) as { family_id: string; client_id: string; created_at: string; last_used_at: string | null; refresh_expires_at: string }[];
  const ids = [...new Set(rows.map((r) => r.client_id))];
  const { data: clients } = ids.length ? await admin.from("mcp_clients").select("client_id, name").in("client_id", ids) : { data: [] };
  const nameOf = new Map(((clients ?? []) as { client_id: string; name: string | null }[]).map((c) => [c.client_id, c.name]));
  const families = new Map<string, McpConnection>();
  for (const r of rows) {
    const seen = families.get(r.family_id);
    const last = [seen?.lastUsedAt, r.last_used_at].filter((x): x is string => Boolean(x)).sort((a, b) => Date.parse(a) - Date.parse(b)).pop() ?? null;
    families.set(r.family_id, {
      familyId: r.family_id,
      clientName: nameOf.get(r.client_id) || "Claude",
      createdAt: seen?.createdAt ?? r.created_at,
      lastUsedAt: last,
      expiresAt: r.refresh_expires_at,
    });
  }
  return [...families.values()].filter((c) => Date.parse(c.expiresAt) > now()).reverse();
}
