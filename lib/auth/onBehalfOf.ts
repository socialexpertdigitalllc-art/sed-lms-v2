import { actingSession } from "@/lib/auth/actingSession";

/**
 * Who to credit for a change: the person it is made FOR. Normally that is
 * whoever is signed in. When the Claude (MCP) account does the work, it is the
 * person who asked Claude — so their lead has their name on it, their contract
 * their signature. The activity log's user_id stays the session user.
 *
 * Set only by server code (lib/mcp/claudeAccount.ts), never from a request.
 */
export function onBehalfOf(sessionUserId: string): string {
  return actingSession.getStore()?.onBehalfOf ?? sessionUserId;
}
