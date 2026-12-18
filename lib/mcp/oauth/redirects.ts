/**
 * Where a sign-in may send its code: Claude Code on the person's own computer
 * (a loopback address, any port), claude.ai and claude.com. Nothing else, no
 * matter what a client registered — a code can't be sent to a stranger.
 */

const CLAUDE_CALLBACKS = new Set(["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"]);
const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(?::\d{1,5})?\/callback$/;

export const isAllowedRedirectUri = (uri: string): boolean => CLAUDE_CALLBACKS.has(uri) || LOOPBACK.test(uri);

/** Exact, except that a loopback address matches on any port (RFC 8252 §7.3). */
export function redirectUriMatches(registered: string, presented: string): boolean {
  if (registered === presented) return true;
  const a = LOOPBACK.exec(registered);
  const b = LOOPBACK.exec(presented);
  return Boolean(a && b && a[1] === b[1]);
}
