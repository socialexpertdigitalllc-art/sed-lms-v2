import type { SupabaseClient } from "@supabase/supabase-js";
import { mintSessionFor } from "@/lib/auth/actAs";
import { actingSession } from "@/lib/auth/actingSession";

/**
 * The hidden "Claude (MCP)" account: a member of the Admin department, so it
 * holds every permission, and the one Claude makes changes as. It never signs
 * in itself; scripts/create-claude-account.mjs creates it. SERVER ONLY.
 */

export const DEFAULT_CLAUDE_EMAIL = "claude-mcp@lms.sedsolutions.online";

export interface ClaudeAccount {
  id: string;
  displayName: string;
}

export class ClaudeAccountMissing extends Error {}

export async function getClaudeAccount(admin: SupabaseClient): Promise<ClaudeAccount> {
  const email = (process.env.MCP_CLAUDE_EMAIL || DEFAULT_CLAUDE_EMAIL).trim().toLowerCase();
  const { data, error } = await admin.from("profiles").select("id, display_name, is_active").eq("email", email).maybeSingle();
  if (error) throw new Error(`Could not look up the Claude (MCP) account: ${error.message}`);
  if (!data) throw new ClaudeAccountMissing("The Claude (MCP) account is not set up. Run scripts/create-claude-account.mjs.");
  // The emergency stop: deactivating this account ends every Claude connection at once.
  if (data.is_active === false) throw new ClaudeAccountMissing("The Claude (MCP) account is deactivated.");
  return { id: data.id as string, displayName: (data.display_name as string | null) || "Claude (MCP)" };
}

/** Sign in again when less than this is left on the session. */
const MIN_LEFT_S = 300;

type Session = { accessToken: string; expiresAt: number };
let current: { accountId: string; session: Promise<Session> } | null = null;

async function claudeSession(accountId: string): Promise<Session> {
  if (current?.accountId === accountId) {
    const held = await current.session.catch(() => null);
    if (held && held.expiresAt - Date.now() / 1000 >= MIN_LEFT_S) return held;
  }
  // Calls that arrive together share one sign-in.
  const entry = { accountId, session: mintSessionFor(accountId) };
  current = entry;
  try {
    return await entry.session;
  } catch (e) {
    if (current === entry) current = null;
    throw e;
  }
}

/**
 * Run `fn` signed in as the Claude account, with the person it works for
 * carried along (see lib/auth/onBehalfOf.ts). The session is kept and reused.
 */
export async function withClaudeSession<T>(account: ClaudeAccount, onBehalfOfUserId: string, fn: () => Promise<T>): Promise<T> {
  const { accessToken } = await claudeSession(account.id);
  return actingSession.run({ accessToken, userId: account.id, onBehalfOf: onBehalfOfUserId }, fn);
}

/** Test hook. */
export function resetClaudeSessionCache(): void {
  current = null;
}
