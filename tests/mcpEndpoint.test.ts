// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** The address Claude talks to: who gets in, what they are told, and that every call is written down. */

process.env.APP_PUBLIC_URL = "https://lms.test";
let mem: MemoryDb;
const gate = vi.hoisted(() => ({ checkMcpAccess: vi.fn(), cachedMcpAccess: vi.fn() }));
const account = vi.hoisted(() => {
  class ClaudeAccountMissing extends Error {}
  return { ClaudeAccountMissing, getClaudeAccount: vi.fn(), withClaudeSession: async (_a: unknown, _p: string, fn: () => unknown) => fn() };
});
vi.mock("@/lib/mcp/gate", () => gate);
vi.mock("@/lib/mcp/claudeAccount", () => account);
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mem.client, actingSession: { getStore: () => undefined } }));
vi.mock("@/lib/settings/appSettings", () => ({ getAppSettings: async () => ({ work_timezone: "Asia/Karachi" }) }));

const route = await import("@/app/api/mcp/route");
const { MCP_TOOLS } = await import("@/lib/mcp/tools");
const { clearCatalogCache } = await import("@/lib/mcp/tools/tables");
const { issueTokens } = await import("@/lib/mcp/oauth/tokens");

let bearer = "";
let rpc: ReturnType<typeof vi.fn>;
const CATALOG = [{ name: "leads", approx_rows: 1, columns: [{ name: "id", type: "uuid", nullable: false }, { name: "business_name", type: "text", nullable: true }], foreign_keys: [] }];

beforeEach(async () => {
  clearCatalogCache();
  const allowed = { allowed: true, userId: "sam", displayName: "Sam" };
  gate.checkMcpAccess.mockReset().mockResolvedValue(allowed);
  gate.cachedMcpAccess.mockReset().mockResolvedValue(allowed);
  account.getClaudeAccount.mockReset().mockResolvedValue({ id: "claude", displayName: "Claude (MCP)" });
  mem = memorySupabase(
    { mcp_clients: [{ client_id: "c1", name: "Claude Code" }], mcp_tokens: [], mcp_audit: [], leads: [{ id: "l1", business_name: "Alpha" }] },
    { mcp_tokens: () => ({ rotated_at: null, revoked_at: null, last_used_at: null }) },
  );
  rpc = vi.fn(async (fn: string) => (fn === "mcp_table_catalog" ? { data: CATALOG, error: null } : { data: { rows: [{ text: "x".repeat(100_000) }], truncated: false }, error: null }));
  (mem.client as unknown as { rpc: unknown }).rpc = rpc;
  bearer = (await issueTokens(mem.client, { userId: "sam", clientId: "c1", scope: "lms" })).access_token;
});

const request = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("https://lms.test/api/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${bearer}`, ...headers },
    body: JSON.stringify(body),
  });
const send = async (method: string, params: unknown = {}, headers: Record<string, string> = {}) => route.POST(request({ jsonrpc: "2.0", id: 1, method, params }, headers));
const INIT = { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } };
type CallOut = { result: { content: { type: string; text: string }[]; isError?: boolean } };
const callTool = async (name: string, args: unknown) => ((await (await send("tools/call", { name, arguments: args })).json()) as CallOut).result;

describe("getting in", () => {
  it("POST without a token is 401 with resource_metadata in WWW-Authenticate", async () => {
    const res = await send("initialize", INIT, { Authorization: "" });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toBe('Bearer resource_metadata="https://lms.test/.well-known/oauth-protected-resource/api/mcp", scope="lms"');
  });

  it('a wrong, expired or revoked token is 401 with error="invalid_token"', async () => {
    const expect401 = async (headers?: Record<string, string>) => {
      const res = await send("initialize", INIT, headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
    };
    await expect401({ Authorization: "Bearer nope" });
    const row = mem.tables.mcp_tokens[0];
    const until = row.access_expires_at;
    row.access_expires_at = "2020-01-01T00:00:00Z";
    await expect401();
    row.access_expires_at = until;
    row.revoked_at = "2026-01-01T00:00:00Z";
    await expect401();
  });

  it("POST from Origin https://evil.example is 403", async () => {
    expect((await send("initialize", INIT, { Origin: "https://evil.example" })).status).toBe(403);
    for (const Origin of ["https://lms.test", "https://claude.ai", "https://claude.com"]) expect((await send("initialize", INIT, { Origin })).status, Origin).toBe(200);
  });

  it("a person who left Tech gets 403 with the notTech message", async () => {
    gate.cachedMcpAccess.mockResolvedValue({ allowed: false, reason: "Connect Claude (MCP) is only for members of the Tech department." });
    const res = await send("tools/list");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Connect Claude (MCP) is only for members of the Tech department." });
  });

  it("missing Claude account gives 503 with the setup message", async () => {
    account.getClaudeAccount.mockRejectedValue(new account.ClaudeAccountMissing("The Claude (MCP) account is not set up."));
    const res = await send("tools/list");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "The Claude (MCP) account is not set up." });
  });

  it("a lookup that fails is a 503 without internals, not a refusal", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    gate.cachedMcpAccess.mockRejectedValue(new Error("db password is hunter2"));
    const res = await send("tools/list");
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("hunter2");
  });

  it("GET and DELETE are 405", async () => {
    for (const res of [route.GET(), route.DELETE()]) {
      expect(res.status).toBe(405);
      expect(res.headers.get("Allow")).toBe("POST");
    }
  });
});

describe("using it", () => {
  it("initialize then tools/list returns every MCP_TOOLS name with annotations", async () => {
    const init = (await (await send("initialize", INIT)).json()) as { result: { serverInfo: { name: string }; instructions: string } };
    expect(init.result.serverInfo.name).toBe("sed-lms");
    expect(init.result.instructions).toMatch(/prepare_action/);
    // "my leads" is Sam's, not the Claude account's.
    expect(init.result.instructions).toMatch(/on behalf of Sam\b/);
    const { result } = (await (await send("tools/list")).json()) as { result: { tools: { name: string; annotations: object; inputSchema: { type: string } }[] } };
    expect(result.tools.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
    expect(new Set(result.tools.map((t) => t.name)).size).toBe(result.tools.length);
    expect(result.tools).toHaveLength(25);
    for (const t of result.tools) {
      expect(t.name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
      expect(t.annotations).toHaveProperty("readOnlyHint");
      expect(t.inputSchema.type).toBe("object");
    }
  });

  it("tools/call query_table returns rows and writes one mcp_audit row", async () => {
    const out = await callTool("query_table", { table: "leads" });
    expect(out.isError).toBeFalsy();
    expect(JSON.parse(out.content[0].text)).toEqual({ rows: [{ id: "l1", business_name: "Alpha" }], more: false });
    expect(mem.tables.mcp_audit).toHaveLength(1);
    expect(mem.tables.mcp_audit[0]).toMatchObject({ user_id: "sam", token_id: mem.tables.mcp_tokens[0].id, tool: "query_table", ok: true, table_name: "leads" });
  });

  it("a refusal is in words, a crash is not; both are written down", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const refused = await callTool("query_table", { table: "nope" });
    expect(refused).toMatchObject({ isError: true });
    expect(refused.content[0].text).toMatch(/no table called "nope"/);
    expect(await callTool("no_such_tool", {})).toMatchObject({ isError: true });
    rpc.mockRejectedValue(new Error("secret internals"));
    const crashed = await callTool("run_sql", { query: "select 1" });
    expect(crashed).toMatchObject({ isError: true, content: [{ type: "text", text: "This failed on the server." }] });
    expect(errors).toHaveBeenCalled();
    expect(mem.tables.mcp_audit.map((r) => [r.tool, r.ok])).toEqual([["query_table", false], ["no_such_tool", false], ["run_sql", false]]);
    expect(JSON.stringify(mem.tables.mcp_audit)).not.toContain("secret internals");
  });

  it("a result over 60,000 chars is truncated with the narrower-slice note", async () => {
    const { text } = (await callTool("run_sql", { query: "select 1" })).content[0];
    expect(text.length).toBeLessThan(60_100);
    expect(text).toMatch(/truncated — ask for a narrower slice\]$/);
  });
});
