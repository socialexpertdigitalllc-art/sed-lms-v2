// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { McpCallContext, McpTool } from "@/lib/mcp/tools/types";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** What Claude can read: everything, except passwords, keys and tokens. */

let mem: MemoryDb;
const rpc = vi.fn();
const sessions: string[] = [];
vi.mock("@/lib/mcp/claudeAccount", () => ({
  withClaudeSession: async (a: { id: string }, p: string, fn: () => unknown) => (sessions.push(`${a.id} for ${p}`), fn()),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mem.client, actingSession: { getStore: () => undefined } }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/settings/appSettings", () => ({ getAppSettings: async () => ({ work_timezone: "" }) }));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => new Set() }));

const { sedAiTools, REEXPOSED_TOOL_NAMES } = await import("@/lib/mcp/tools/sedai");
const { tableTools, clearCatalogCache } = await import("@/lib/mcp/tools/tables");
const { sqlTool } = await import("@/lib/mcp/tools/sql");
const { recordCall, logActivity } = await import("@/lib/mcp/audit");
const { maskArgs, isSecretColumn, stripSecrets } = await import("@/lib/mcp/secrets");
const { McpToolError } = await import("@/lib/mcp/tools/types");
const { ALL_TOOLS } = await import("@/lib/assistant/tools");

const col = (name: string, type = "text") => ({ name, type, nullable: true });
const CATALOG = [
  { name: "leads", approx_rows: 2, columns: [col("id", "uuid"), col("business_name"), col("status"), col("price_quoted", "numeric"), col("deleted_at", "timestamptz")], foreign_keys: [{ column: "agent_id", references: "profiles.id" }] },
  { name: "company_mailboxes", approx_rows: 1, columns: [col("id", "uuid"), col("email_address"), col("encrypted_password")], foreign_keys: [] },
  { name: "push_subscriptions", approx_rows: 1, columns: [col("id", "uuid"), col("user_id", "uuid"), col("endpoint"), col("auth"), col("p256dh")], foreign_keys: [] },
  { name: "mcp_tokens", approx_rows: 1, columns: [col("id", "uuid"), col("access_hash")], foreign_keys: [] },
  { name: "mcp_audit", approx_rows: 1, columns: [col("id", "uuid"), col("tool")], foreign_keys: [] },
];

let ctx: McpCallContext;
beforeEach(() => {
  sessions.length = 0;
  clearCatalogCache();
  mem = memorySupabase({
    leads: [
      { id: "l1", business_name: "Alpha Roofing", status: "Ready", price_quoted: 500, deleted_at: null },
      { id: "l2", business_name: "Beta Plumbing", status: "Dropped", price_quoted: 900, deleted_at: "2026-01-01" },
      ...Array.from({ length: 600 }, (_, i) => ({ id: `x${i}`, business_name: `Z ${i}`, status: "Bulk", price_quoted: i, deleted_at: null })),
    ],
    company_mailboxes: [{ id: "m1", email_address: "a@b.c", encrypted_password: "SEKRET" }],
    push_subscriptions: [{ id: "p1", user_id: "u", endpoint: "SEKRET", auth: "SEKRET", p256dh: "SEKRET" }],
    departments: [{ id: "d-admin", slug: "admin" }],
    department_members: [{ department_id: "d-admin", user_id: "claude" }],
    department_permissions: [{ department_id: "d-admin", permission_key: "assistant.act" }, { department_id: "d-admin", permission_key: "leads.view" }],
    user_permission_overrides: [],
    mcp_audit: [],
    activity_log: [],
  });
  rpc.mockReset().mockImplementation(async (fn: string) => (fn === "mcp_table_catalog" ? { data: CATALOG, error: null } : { data: { rows: [{ n: 1 }], truncated: false }, error: null }));
  (mem.client as unknown as { rpc: unknown }).rpc = rpc;
  ctx = {
    admin: mem.client as SupabaseClient,
    session: { person: { id: "sam", displayName: "Sam" }, tokenId: "tok", familyId: "fam", clientId: "c1", claude: { id: "claude", displayName: "Claude (MCP)" }, origin: "https://lms.test" },
  };
});

const tool = (name: string): McpTool => [...sedAiTools(), ...tableTools(), sqlTool()].find((t) => t.name === name)!;
const call = async (name: string, args: Record<string, unknown>) => (await tool(name).run(args, ctx)).data as never;

describe("SED AI's read tools", () => {
  it("are exactly the listed ones, with their own schemas", () => {
    const tools = sedAiTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...REEXPOSED_TOOL_NAMES].sort());
    for (const t of tools) {
      expect(t.inputSchema).toEqual(ALL_TOOLS.find((x) => x.name === t.name)!.parameters);
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });

  it("run as Claude's account, for the person, with full admin reading", async () => {
    const spy = vi.spyOn(ALL_TOOLS.find((t) => t.name === "describe_data")!, "run");
    const out = (await call("describe_data", {})) as { access: string };
    expect(out.access).toMatch(/^Admin/);
    expect(sessions).toEqual(["claude for sam"]);
    expect(spy.mock.calls[0][1]).toMatchObject({ userId: "claude", isAdmin: true, timezone: "America/Los_Angeles", act: { mode: "act", source: "mcp", isAdmin: true } });
  });

  it("say what was wrong in words", async () => {
    await expect(call("calculate", { expression: "1 +" })).rejects.toBeInstanceOf(McpToolError);
    expect(await call("calculate", { expression: "2+2" })).toMatchObject({ result: 4 });
  });
});

describe("tables", () => {
  it("never shows the sign-in tables", async () => {
    const list = (await call("list_tables", {})) as { name: string }[];
    expect(list.map((t) => t.name)).toEqual(["leads", "company_mailboxes", "push_subscriptions", "mcp_audit"]);
    for (const name of ["query_table", "describe_table"]) await expect(call(name, { table: "mcp_tokens" })).rejects.toThrow(/no table called/i);
  });

  it("describe_table marks secret columns and gives no type for them", async () => {
    const d = (await call("describe_table", { table: "company_mailboxes" })) as { columns: unknown[] };
    expect(d.columns).toContainEqual({ name: "encrypted_password", redacted: true });
    expect(d.columns).toContainEqual({ name: "email_address", type: "text", nullable: true });
  });

  it("refuses a secret column in columns, filters and order_by", async () => {
    for (const extra of [{ columns: ["id", "encrypted_password"] }, { filters: [{ column: "encrypted_password", op: "like", value: "a%" }] }, { order_by: "encrypted_password" }]) {
      await expect(call("query_table", { table: "company_mailboxes", ...extra })).rejects.toThrow("encrypted_password is a secret column and can't be read.");
    }
  });

  it("leaves secrets out when no columns are named", async () => {
    for (const table of ["push_subscriptions", "company_mailboxes"]) expect(JSON.stringify(await call("query_table", { table }))).not.toContain("SEKRET");
  });

  it("caps at 500 rows and says when there are more", async () => {
    const big = (await call("query_table", { table: "leads", limit: 9999 })) as { rows: unknown[]; more: boolean };
    expect(big.rows).toHaveLength(500);
    expect(big.more).toBe(true);
    expect(((await call("query_table", { table: "leads" })) as { rows: unknown[] }).rows).toHaveLength(50);
    const page = (await call("query_table", { table: "leads", order_by: "price_quoted", desc: true, limit: 2, offset: 1 })) as { rows: { price_quoted: number }[] };
    expect(page.rows.map((r) => r.price_quoted)).toEqual([599, 598]);
  });

  it("applies the filters", async () => {
    const names = async (filters: unknown[]) => ((await call("query_table", { table: "leads", columns: ["business_name"], filters })) as { rows: { business_name: string }[] }).rows.map((r) => r.business_name);
    expect(await names([{ column: "business_name", op: "ilike", value: "%roof%" }])).toEqual(["Alpha Roofing"]);
    expect(await names([{ column: "status", op: "in", value: ["Ready", "Dropped"] }])).toEqual(["Alpha Roofing", "Beta Plumbing"]);
    expect(await names([{ column: "status", op: "in", value: ["Ready", "Dropped"] }, { column: "deleted_at", op: "is_null" }])).toEqual(["Alpha Roofing"]);
    expect(await names([{ column: "deleted_at", op: "not_null" }])).toEqual(["Beta Plumbing"]);
    expect(await names([{ column: "price_quoted", op: "gt", value: 800 }, { column: "status", op: "neq", value: "Bulk" }])).toEqual(["Beta Plumbing"]);
  });

  it("explains a wrong table, column, or filter", async () => {
    await expect(call("query_table", { table: "nope" })).rejects.toThrow(/no table called "nope"/i);
    await expect(call("query_table", { table: "leads", columns: ["nope"] })).rejects.toThrow(/business_name/);
    await expect(call("query_table", { table: "leads", filters: [{ column: "status", op: "regex", value: "x" }] })).rejects.toThrow(/op/);
    await expect(call("query_table", { table: "leads", filters: [{ column: "status", op: "in", value: "x" }] })).rejects.toThrow(/list/);
  });
});

describe("run_sql", () => {
  it("returns the rows", async () => {
    expect(await call("run_sql", { query: "select 1 as n" })).toEqual({ rows: [{ n: 1 }], truncated: false });
    expect(rpc).toHaveBeenCalledWith("mcp_run_sql", { query: "select 1 as n" });
    await expect(call("run_sql", { query: " " })).rejects.toThrow(/query/);
  });
  it("passes a database error on", async () => {
    rpc.mockImplementation(async (fn: string) => (fn === "mcp_table_catalog" ? { data: CATALOG, error: null } : { data: null, error: { code: "42703", message: 'column "x" does not exist' } }));
    await expect(call("run_sql", { query: "select x" })).rejects.toThrow('column "x" does not exist');
  });
  it("turns a refusal over a secret column into the columns that can be read", async () => {
    rpc.mockImplementation(async (fn: string) => (fn === "mcp_table_catalog" ? { data: CATALOG, error: null } : { data: null, error: { code: "42501", message: "permission denied for table company_mailboxes" } }));
    await expect(call("run_sql", { query: "select * from company_mailboxes" })).rejects.toThrow(/name the columns.*id, email_address/i);
    rpc.mockImplementation(async (fn: string) => (fn === "mcp_table_catalog" ? { data: CATALOG, error: null } : { data: null, error: { code: "42501", message: "permission denied for table mcp_tokens" } }));
    await expect(call("run_sql", { query: "select * from mcp_tokens" })).rejects.toThrow(/can't be read/i);
  });
});

describe("secrets and the audit", () => {
  it("knows the secret columns and masks them anywhere in a call", () => {
    expect(isSecretColumn("company_mailboxes", "encrypted_password")).toBe(true);
    expect(isSecretColumn("assistant_link_codes", "code")).toBe(true);
    expect(isSecretColumn("app_settings", "push_vapid")).toBe(true);
    expect(isSecretColumn("leads", "code")).toBe(false);
    expect(stripSecrets("push_subscriptions", { id: 1, auth: "x" })).toEqual({ id: 1 });
    expect(maskArgs({ fields: { password: "x", name: "y", list: [{ api_key: "z" }] } })).toEqual({ fields: { password: "•••", name: "y", list: [{ api_key: "•••" }] } });
  });

  it("recordCall stores the call masked, and never throws", async () => {
    const entry = { session: ctx.session, tool: "prepare_action", args: { fields: { password: "hunter2" } }, ok: true, summary: "Ready", durationMs: 12, table: "company_mailboxes", ids: ["m1"], before: [{ id: "m1", encrypted_password: "SEKRET" }] };
    await recordCall(mem.client, entry);
    expect(mem.tables.mcp_audit[0]).toMatchObject({ user_id: "sam", token_id: "tok", tool: "prepare_action", ok: true, summary: "Ready", duration_ms: 12, table_name: "company_mailboxes", record_ids: ["m1"], before_rows: [{ id: "m1" }] });
    expect(JSON.stringify(mem.tables.mcp_audit)).not.toMatch(/hunter2|SEKRET/);
    await recordCall(mem.client, { ...entry, args: { query: "x".repeat(50_000) } });
    expect(JSON.stringify(mem.tables.mcp_audit[1].args).length).toBeLessThan(21_000);
    const broken = { from: () => ({ insert: async () => ({ error: { message: "down" } }) }) } as unknown as SupabaseClient;
    await expect(recordCall(broken, entry)).resolves.toBeUndefined();
    await expect(recordCall({ from: () => { throw new Error("x"); } } as unknown as SupabaseClient, entry)).resolves.toBeUndefined();
  });

  it("logActivity names who asked", async () => {
    await logActivity(mem.client, { actorId: "claude", action: "mcp.action", entityType: "lead", entityId: "l1", oldValue: null, newValue: { action_key: "lead.create" }, requestedBy: { id: "sam", name: "Sam" } });
    expect(mem.tables.activity_log[0]).toMatchObject({ user_id: "claude", action: "mcp.action", entity_type: "lead", new_value: { action_key: "lead.create", requested_by: { id: "sam", name: "Sam" } } });
  });
});
