import { AsyncLocalStorage } from "node:async_hooks";

/**
 * A person's session to act in INSTEAD of the request's cookies — for work
 * done on someone's behalf outside their browser (a message to SED AI on
 * Telegram, a rule the scheduler runs). While set, every createClient() in
 * that async scope is that person's own RLS client, so the app's endpoints,
 * permission checks and row-level security treat the work exactly as if they
 * had done it themselves. Set ONLY by lib/auth/actAs.ts and, for Claude's own
 * account, lib/mcp/claudeAccount.ts — which also names the person Claude is
 * working for (`onBehalfOf`, read through lib/auth/onBehalfOf.ts).
 */
export const actingSession = new AsyncLocalStorage<{ accessToken: string; userId: string; onBehalfOf?: string }>();
