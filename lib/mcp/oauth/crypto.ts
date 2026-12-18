import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** Tokens, codes and secrets for Claude's sign-in: random, and only ever stored hashed. SERVER ONLY. */

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** PKCE (RFC 7636), S256: whoever redeems the code is whoever asked for it. */
export function pkceS256Matches(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !challenge) return false;
  return safeEqual(createHash("sha256").update(verifier).digest("base64url"), challenge);
}
