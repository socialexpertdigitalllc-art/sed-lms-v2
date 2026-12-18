/** Longest address carried through the sign-in page. */
const MAX = 2000;

/**
 * The page to go to after signing in, from the login page's `next`: a path on
 * this site, or null. Anything a browser could read as another site
 * ("//evil.com", "/\evil.com", control characters it drops) is refused.
 */
export function safeNext(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX) return null;
  if (!/^\/(?![/\\])/.test(value) || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  if (/^\/login(?:[/?#]|$)/.test(value)) return null;
  return value;
}
