// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** The sign-in as Claude goes through it: discover, register, ask, swap the code for tokens. */

process.env.APP_PUBLIC_URL = "https://lms.test";
let mem: MemoryDb;
let signedIn: string | null = "sam";
const gate = vi.hoisted(() => ({ checkMcpAccess: vi.fn() }));
vi.mock("@/lib/mcp/gate", () => gate);
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: signedIn ? { id: signedIn } : null } }) } }) }));
vi.mock("@supabase/ssr", () => ({ createServerClient: () => ({ auth: { getClaims: async () => ({ data: null }) } }) }));

const resourceRoot = await import("@/app/.well-known/oauth-protected-resource/route");
const resourcePath = await import("@/app/.well-known/oauth-protected-resource/api/mcp/route");
const server = await import("@/app/.well-known/oauth-authorization-server/route");
const register = await import("@/app/api/mcp/oauth/register/route");
const token = await import("@/app/api/mcp/oauth/token/route");
const revoke = await import("@/app/api/mcp/oauth/revoke/route");
const authorize = await import("@/app/api/mcp/oauth/authorize/route");
const { updateSession } = await import("@/lib/supabase/middleware");

const CB = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(`https://lms.test${path}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers }, body: new URLSearchParams(form).toString() });

beforeEach(() => {
  signedIn = "sam";
  gate.checkMcpAccess.mockReset().mockResolvedValue({ allowed: true, userId: "sam", displayName: "Sam" });
  mem = memorySupabase(
    { mcp_clients: [], mcp_auth_codes: [], mcp_tokens: [] },
    { mcp_tokens: () => ({ rotated_at: null, revoked_at: null, last_used_at: null }), mcp_auth_codes: () => ({ used_at: null }), mcp_clients: () => ({ last_used_at: null }) },
  );
});

async function client(over: Record<string, unknown> = {}) {
  const res = await register.POST(new Request("https://lms.test/api/mcp/oauth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ client_name: "Claude", redirect_uris: [CB], ...over }) }));
  expect(res.status).toBe(201);
  return (await res.json()) as { client_id: string; client_secret?: string };
}
const ask = (clientId: string, over: Record<string, string> = {}) => ({
  response_type: "code", client_id: clientId, redirect_uri: CB, state: "st&1", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: "https://lms.test/api/mcp", scope: "lms", decision: "allow", ...over,
});
const allow = (form: Record<string, string>, headers: Record<string, string> = { Origin: "https://lms.test" }) => authorize.POST(post("/api/mcp/oauth/authorize", form, headers));
async function codeFor(clientId: string) {
  const res = await allow(ask(clientId));
  expect(res.status).toBe(303);
  return new URL(res.headers.get("location")!).searchParams.get("code")!;
}
const swap = (clientId: string, code: string) => ({ grant_type: "authorization_code", client_id: clientId, code, redirect_uri: CB, code_verifier: VERIFIER, resource: "https://lms.test/api/mcp" });

describe("discovery", () => {
  it("serves both documents; the path-suffixed one matches the root one", async () => {
    const root = await (await resourceRoot.GET()).json();
    expect(root.resource).toBe("https://lms.test/api/mcp");
    expect(await (await resourcePath.GET()).json()).toEqual(root);
    expect((await (await server.GET()).json()).issuer).toBe("https://lms.test");
  });
});

describe("token endpoint", () => {
  it("the full flow returns tokens; the code works once", async () => {
    const c = await client();
    const code = await codeFor(c.client_id);
    const res = await token.POST(post("/t", swap(c.client_id, code)));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const pair = await res.json();
    expect(pair).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "lms" });
    const next = await token.POST(post("/t", { grant_type: "refresh_token", client_id: c.client_id, refresh_token: pair.refresh_token }));
    expect((await next.json()).access_token).not.toBe(pair.access_token);
    const replay = await token.POST(post("/t", swap(c.client_id, code)));
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe("invalid_grant");
    expect(mem.tables.mcp_clients[0].last_used_at).toBeTruthy();
  });

  it("a client with a secret must present it, by header or form", async () => {
    const c = await client({ token_endpoint_auth_method: "client_secret_basic" });
    const basic = (secret: string) => ({ Authorization: `Basic ${Buffer.from(`${encodeURIComponent(c.client_id)}:${encodeURIComponent(secret)}`).toString("base64")}` });
    const code = await codeFor(c.client_id);
    for (const req of [post("/t", swap(c.client_id, code)), post("/t", swap(c.client_id, code), basic("wrong"))]) {
      const res = await token.POST(req);
      expect(res.status).toBe(401);
      expect((await res.json()).error).toBe("invalid_client");
    }
    const { client_id: _omit, ...noId } = swap(c.client_id, code);
    expect((await token.POST(post("/t", noId, basic(c.client_secret!)))).status).toBe(200);
    const p = await client({ token_endpoint_auth_method: "client_secret_post" });
    expect((await token.POST(post("/t", { ...swap(p.client_id, await codeFor(p.client_id)), client_secret: p.client_secret! }))).status).toBe(200);
  });

  it("no tokens when access was lost between Allow and the swap", async () => {
    const c = await client();
    const code = await codeFor(c.client_id);
    gate.checkMcpAccess.mockResolvedValue({ allowed: false, reason: "No more." });
    const res = await token.POST(post("/t", swap(c.client_id, code)));
    expect(await res.json()).toEqual({ error: "invalid_grant", error_description: "No more." });
    expect(mem.tables.mcp_tokens).toHaveLength(0);
  });

  it("unknown clients, grant types and missing fields get OAuth errors", async () => {
    const c = await client();
    const err = async (form: Record<string, string>) => (await (await token.POST(post("/t", form))).json()).error;
    expect(await err({ grant_type: "authorization_code", client_id: "nope" })).toBe("invalid_client");
    expect(await err({ grant_type: "password", client_id: c.client_id })).toBe("unsupported_grant_type");
    expect(await err({ grant_type: "authorization_code", client_id: c.client_id })).toBe("invalid_request");
    expect(await err({ grant_type: "refresh_token", client_id: c.client_id })).toBe("invalid_request");
  });

  it("revoke always answers 200 and ends the connection", async () => {
    const c = await client();
    const pair = await (await token.POST(post("/t", swap(c.client_id, await codeFor(c.client_id))))).json();
    expect((await revoke.POST(post("/r", { token: "made-up", client_id: c.client_id }))).status).toBe(200);
    expect(mem.tables.mcp_tokens[0].revoked_at).toBeNull();
    expect((await revoke.POST(post("/r", { token: pair.refresh_token, client_id: c.client_id }))).status).toBe(200);
    expect(mem.tables.mcp_tokens[0].revoked_at).toBeTruthy();
  });
});

describe("the person's decision", () => {
  it("allow sends the code back with state and issuer; deny says so", async () => {
    const c = await client();
    const yes = new URL((await allow(ask(c.client_id))).headers.get("location")!);
    expect(`${yes.origin}${yes.pathname}`).toBe(CB);
    expect(yes.searchParams.get("state")).toBe("st&1");
    expect(yes.searchParams.get("iss")).toBe("https://lms.test");
    const no = await allow(ask(c.client_id, { decision: "deny" }));
    expect(no.status).toBe(303);
    expect(new URL(no.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect(new URL(no.headers.get("location")!).searchParams.get("code")).toBeNull();
    expect(mem.tables.mcp_auth_codes).toHaveLength(1);
  });

  it("needs a session and this site's own page", async () => {
    const c = await client();
    for (const headers of [{ Origin: "https://evil.com" }, { Origin: "null" }, {} as Record<string, string>]) expect((await allow(ask(c.client_id), headers as Record<string, string>)).status).toBe(403);
    signedIn = null;
    expect((await allow(ask(c.client_id))).status).toBe(403);
    expect(mem.tables.mcp_auth_codes).toHaveLength(0);
  });

  it("refuses someone without the permission, and no code is made", async () => {
    const c = await client();
    gate.checkMcpAccess.mockResolvedValue({ allowed: false, reason: "You need the Connect Claude (MCP) permission." });
    const res = await allow(ask(c.client_id));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Connect Claude (MCP) permission");
    expect(mem.tables.mcp_auth_codes).toHaveLength(0);
  });

  it("a request that doesn't add up is never redirected", async () => {
    const c = await client();
    for (const over of [
      { redirect_uri: "https://evil.com/cb" }, { redirect_uri: "https://claude.com/api/mcp/auth_callback" }, { client_id: "nope" }, { response_type: "token" },
      { code_challenge_method: "plain" }, { code_challenge: "" }, { resource: "https://other.test/api/mcp" },
    ] as Record<string, string>[]) {
      const res = await allow(ask(c.client_id, over));
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });
});

describe("the session middleware", () => {
  const go = async (path: string, method = "GET") => (await updateSession(new NextRequest(`https://lms.test${path}`, { method }))).headers.get("location");
  it("lets Claude's own requests through without a session, and nothing next to them", async () => {
    for (const p of ["/.well-known/oauth-authorization-server", "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/api/mcp"]) expect(await go(p), p).toBeNull();
    for (const p of ["/api/mcp", "/api/mcp/oauth/token", "/api/mcp/oauth/register", "/api/mcp/oauth/revoke", "/api/mcp/oauth/authorize"]) expect(await go(p, "POST"), p).toBeNull();
    for (const p of ["/api/mcp/connections", "/api/mcpx", "/.well-known/other"]) expect(await go(p, "POST"), p).toBe("https://lms.test/login");
    expect(await go("/mcp/connect?client_id=x")).toBe("https://lms.test/login?next=%2Fmcp%2Fconnect%3Fclient_id%3Dx");
  });
});
