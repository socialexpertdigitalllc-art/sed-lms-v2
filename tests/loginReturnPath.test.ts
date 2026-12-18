// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Signing in takes you to the page you asked for (Claude's connect page
 * depends on it) — and never to another site.
 */

let claims: unknown = null;
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims: async () => ({ data: claims ? { claims } : null }) } }) }));
const redirect = vi.hoisted(() => vi.fn((to: string) => { throw new Error(`REDIRECT ${to}`); }));
vi.mock("next/navigation", () => ({ redirect }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { signInWithPassword: async () => ({ data: { user: { id: "u" } }, error: null }) } }) }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => ({ from: () => ({ insert: async () => ({}) }) }) }));

const { safeNext } = await import("@/lib/auth/safeNext");
const { updateSession } = await import("@/lib/supabase/middleware");
const { login } = await import("@/app/login/actions");

const go = async (path: string, method = "GET") => (await updateSession(new NextRequest(`https://lms.test${path}`, { method }))).headers.get("location");

beforeEach(() => {
  claims = null;
});

describe("safeNext", () => {
  it("accepts a path on this site, with its query", () => {
    for (const p of ["/mcp/connect?client_id=x", "/leads/1", "/a?to=https://x.com/cb"]) expect(safeNext(p), p).toBe(p);
  });
  it("rejects anything that could leave it", () => {
    for (const p of ["//evil.com", "https://evil.com", "/\\evil.com", "\\/evil.com", "javascript:x", "evil.com", "", "/\t/evil.com", "/\n/evil.com", `/${"a".repeat(2000)}`, null, undefined, 5, "/login", "/login?next=/x"]) {
      expect(safeNext(p), String(p)).toBeNull();
    }
  });
});

describe("the middleware", () => {
  it("sends an unauthenticated page GET to /login with where it was going", async () => {
    expect(await go("/mcp/connect?client_id=a&state=b%26c")).toBe(`https://lms.test/login?next=${encodeURIComponent("/mcp/connect?client_id=a&state=b%26c")}`);
  });
  it("keeps a bare /login for API paths and non-GETs", async () => {
    expect(await go("/api/leads")).toBe("https://lms.test/login");
    expect(await go("/leads", "POST")).toBe("https://lms.test/login");
  });
  it("a signed-in person on /login goes on to where they were going", async () => {
    claims = { sub: "u" };
    expect(await go("/login?next=%2Fleads%3Fa%3D1")).toBe("https://lms.test/leads?a=1");
    expect(await go("/login?next=https%3A%2F%2Fevil.com")).toBe("https://lms.test/dashboard");
    expect(await go("/login")).toBe("https://lms.test/dashboard");
  });
});

describe("signing in", () => {
  const signIn = (next?: string) => {
    const f = new FormData();
    f.set("identifier", "a@b.c");
    f.set("password", "x");
    if (next !== undefined) f.set("next", next);
    return login(null, f);
  };
  it("returns to the page", async () => {
    await expect(signIn("/mcp/connect?client_id=x")).rejects.toThrow("REDIRECT /mcp/connect?client_id=x");
    await expect(signIn("//evil.com")).rejects.toThrow("REDIRECT /dashboard");
    await expect(signIn()).rejects.toThrow("REDIRECT /dashboard");
  });
});
