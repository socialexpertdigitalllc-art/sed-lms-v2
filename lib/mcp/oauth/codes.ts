import type { SupabaseClient } from "@supabase/supabase-js";
import { AUTH_CODE_TTL_S } from "./config";
import { pkceS256Matches, randomToken, sha256Hex } from "./crypto";
import type { OAuthError } from "./http";
import { revokeFamily } from "./tokens";

/** The one-time code Claude swaps for its tokens, five minutes after Allow at most. SERVER ONLY. */

export async function issueAuthCode(
  admin: SupabaseClient,
  input: { clientId: string; userId: string; redirectUri: string; codeChallenge: string; resource: string; scope: string },
  now: () => number = Date.now,
): Promise<string> {
  const code = randomToken();
  const { error } = await admin.from("mcp_auth_codes").insert({
    code_hash: sha256Hex(code),
    client_id: input.clientId,
    user_id: input.userId,
    redirect_uri: input.redirectUri,
    code_challenge: input.codeChallenge,
    resource: input.resource,
    scope: input.scope,
    expires_at: new Date(now() + AUTH_CODE_TTL_S * 1000).toISOString(),
  });
  if (error) throw new Error(`Could not save the sign-in code: ${error.message}`);
  return code;
}

/** The connection a code opens, known from the code itself, so a replay can end it. */
function familyOf(codeHash: string): string {
  const h = codeHash;
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export async function redeemAuthCode(
  admin: SupabaseClient,
  input: { code: string; clientId: string; redirectUri: string; codeVerifier: string; resource: string | null },
  now: () => number = Date.now,
): Promise<{ ok: true; userId: string; scope: string; familyId: string } | { ok: false; body: OAuthError }> {
  const no = (error_description: string) => ({ ok: false as const, body: { error: "invalid_grant", error_description } });
  const hash = sha256Hex(input.code);
  // Claimed first, checked after: two requests with the same code can't both win.
  const { data: row, error } = await admin
    .from("mcp_auth_codes")
    .update({ used_at: new Date(now()).toISOString() })
    .eq("code_hash", hash)
    .is("used_at", null)
    .select("client_id, user_id, redirect_uri, code_challenge, resource, scope, expires_at")
    .maybeSingle();
  if (error) throw new Error(`Could not check the sign-in code: ${error.message}`);
  if (!row) {
    // Used before: someone else may hold it, so whatever it opened is closed.
    await revokeFamily(admin, familyOf(hash), now);
    return no("That code is not valid any more. Connect again.");
  }
  if (Date.parse(row.expires_at as string) <= now()) return no("That code has expired. Connect again.");
  if (row.client_id !== input.clientId) return no("That code belongs to another client.");
  if (row.redirect_uri !== input.redirectUri) return no("The redirect_uri does not match.");
  if (input.resource !== null && input.resource !== row.resource) return no("The resource does not match.");
  if (!pkceS256Matches(input.codeVerifier, row.code_challenge as string)) return no("The code_verifier does not match.");
  return { ok: true, userId: row.user_id as string, scope: row.scope as string, familyId: familyOf(hash) };
}
