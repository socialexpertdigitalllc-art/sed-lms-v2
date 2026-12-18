// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ActionContext, ActionDef } from "@/lib/assistant/actions/types";
import type { McpCallContext } from "@/lib/mcp/tools/types";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** Changes through Claude: prepared, confirmed, undone; and the raw table edit, with its brakes. */

let mem: MemoryDb;
const sessions: string[] = [];
const ran: { key: string; ctx: ActionContext; values: Record<string, unknown> }[] = [];
let failWith: Error | null = null;

const base = { group: "Leads", description: "Does it", confirmLabel: "Go", allowed: () => null, fields: [{ name: "name", label: "Name", type: "text", required: true }] } as const;
const DEFS = [
  { ...base, key: "thing.make", title: "Make a thing", risk: "standard", label: (v: Record<string, unknown>) => String(v.name ?? ""),
    execute: async (values: Record<string, unknown>, ctx: ActionContext) => {
      if (failWith) throw failWith;
      ran.push({ key: "thing.make", ctx, values });
      return { message: "Made it", data: { id: "00000000-0000-4000-8000-0000000000aa", kind: "lead" } };
    },
    undo: { run: async () => "gone again" } },
  { ...base, key: "thing.drop", title: "Drop a thing", risk: "critical", label: (v: Record<string, unknown>) => String(v.name ?? ""), execute: async (values: Record<string, unknown>, ctx: ActionContext) => (ran.push({ key: "thing.drop", ctx, values }), { message: "Dropped" }) },
  { ...base, key: "email.send", title: "Send an email", group: "Email", risk: "standard", selfOnly: true, execute: async (values: Record<string, unknown>, ctx: ActionContext) => (ran.push({ key: "email.send", ctx, values }), { message: "Sent" }) },
] as unknown as ActionDef[];
vi.mock("@/lib/assistant/actions/registry", () => ({ ACTION_DEFS: DEFS, getActionDef: (k: string) => DEFS.find((d) => d.key === k), actionCatalogue: () => "" }));
vi.mock("@/lib/mcp/claudeAccount", () => ({ withClaudeSession: async (a: { id: string }, p: string, fn: () => unknown) => (sessions.push(`${a.id} for ${p}`), fn()) }));
vi.mock("@/lib/auth/actAs", () => ({ actAs: async (id: string, fn: () => unknown) => (sessions.push(`as ${id}`), fn()) }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => mem.client, actingSession: { getStore: () => undefined } }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/settings/appSettings", () => ({ getAppSettings: async () => ({ work_timezone: "Asia/Karachi" }) }));

const { actionTools } = await import("@/lib/mcp/tools/actions");
const { writeTableTool } = await import("@/lib/mcp/tools/write");
const { clearCatalogCache } = await import("@/lib/mcp/tools/tables");
const { clearActionSettingsCache } = await import("@/lib/assistant/actions/store");

const col = (name: string) => ({ name, type: "text", nullable: true });
const CATALOG = [
  { name: "leads", approx_rows: 2, columns: [col("id"), col("business_name"), col("status")], foreign_keys: [] },
  { name: "company_mailboxes", approx_rows: 1, columns: [col("id"), col("email_address"), col("encrypted_password")], foreign_keys: [] },
  ...["mcp_tokens", "mcp_clients", "mcp_auth_codes", "mcp_audit"].map((name) => ({ name, approx_rows: 1, columns: [col("id"), col("tool")], foreign_keys: [] })),
];

const ctxFor = (person: string): McpCallContext => ({
  admin: mem.client as SupabaseClient,
  session: { person: { id: person, displayName: person }, tokenId: "t", familyId: "f", clientId: "c", claude: { id: "claude", displayName: "Claude (MCP)" }, origin: "https://lms.test" },
});
const tools = () => [...actionTools(), writeTableTool()];
const call = (name: string, args: Record<string, unknown>, person = "sam") => tools().find((t) => t.name === name)!.run(args, ctxFor(person));
const prepare = async (key: string, person = "sam") => (await call("prepare_action", { key, fields: { name: "Widget" } }, person)).data as { action_id: string; confirm_phrase?: string };

beforeEach(() => {
  sessions.length = 0;
  ran.length = 0;
  failWith = null;
  clearActionSettingsCache();
  clearCatalogCache();
  mem = memorySupabase(
    {
      leads: Array.from({ length: 30 }, (_, i) => ({ id: `l${i}`, business_name: `Lead ${i}`, status: i < 2 ? "Ready" : "Dropped" })),
      company_mailboxes: [{ id: "m1", email_address: "a@b.c", encrypted_password: "SEKRET" }],
      mcp_tokens: [{ id: "t1" }], mcp_audit: [{ id: "a1", tool: "x" }], activity_log: [], assistant_actions: [], assistant_action_settings: [],
      departments: [{ id: "d-admin", slug: "admin" }], department_members: [{ department_id: "d-admin", user_id: "claude" }], department_permissions: [], user_permission_overrides: [],
    },
    { assistant_actions: () => ({ approver_id: null, approval_note: null, decided_at: null, reported_at: null, result: null, error: null, undo_until: null, executed_at: null, on_behalf_of: null }) },
  );
  (mem.client as unknown as { rpc: unknown }).rpc = async () => ({ data: CATALOG, error: null });
});

describe("list_actions and describe_action", () => {
  it("list the catalogue, saying who each runs as", async () => {
    const list = (await call("list_actions", {})).data as Record<string, unknown>[];
    expect(list).toContainEqual({ key: "thing.make", title: "Make a thing", group: "Leads", risk: "standard", runs_as: "claude", undo: true });
    expect(list).toContainEqual({ key: "email.send", title: "Send an email", group: "Email", risk: "standard", runs_as: "you", undo: false });
    expect((await call("list_actions", { group: "email" })).data).toHaveLength(1);
  });
  it("describe the fields, or say there is no such action", async () => {
    expect((await call("describe_action", { key: "thing.make" })).data).toMatchObject({ action: "thing.make", fields: [expect.objectContaining({ name: "name" })] });
    await expect(call("describe_action", { key: "nope" })).rejects.toThrow(/list_actions/);
  });
});

describe("prepare_action", () => {
  it("works as Claude for the person, and changes nothing", async () => {
    const out = await prepare("thing.make");
    expect(sessions).toEqual(["claude for sam"]);
    expect(mem.tables.assistant_actions[0]).toMatchObject({ user_id: "claude", on_behalf_of: "sam", source: "mcp", status: "proposed" });
    expect(out).toMatchObject({ status: "ready_to_confirm", title: "Make a thing — Widget", risk: "standard", undo: expect.stringMatching(/minutes/) });
    expect(ran).toHaveLength(0);
  });
  it("what is the person's own runs as them", async () => {
    await prepare("email.send");
    expect(sessions).toEqual(["as sam"]);
    expect(mem.tables.assistant_actions[0]).toMatchObject({ user_id: "sam", on_behalf_of: null });
  });
  it("says what is missing, and ignores SED AI's switches", async () => {
    expect((await call("prepare_action", { key: "thing.make", fields: {} })).data).toMatchObject({ status: "needs_input", missing: [expect.objectContaining({ field: "name" })] });
    mem.tables.assistant_action_settings.push({ action_key: "thing.make", enabled: false, require_approval: true, auto_run: true });
    clearActionSettingsCache();
    expect(await prepare("thing.make")).toMatchObject({ status: "ready_to_confirm" });
    await expect(call("prepare_action", { key: "nope", fields: {} })).rejects.toThrow();
    await expect(call("prepare_action", { key: "thing.make", fields: "x" })).rejects.toThrow(/fields/);
  });
});

describe("confirm_action", () => {
  it("makes the change, for the person, and logs who asked", async () => {
    const { action_id } = await prepare("thing.make");
    const out = await call("confirm_action", { action_id });
    expect(out.data).toMatchObject({ status: "done", message: "Made it", undo_until: expect.any(String) });
    expect(out.audit?.actionId).toBe(action_id);
    expect(ran[0].ctx).toMatchObject({ userId: "claude", onBehalfOf: "sam", ownerId: "sam", isAdmin: true, timezone: "Asia/Karachi" });
    expect(mem.tables.activity_log[0]).toMatchObject({ user_id: "claude", action: "mcp.action", entity_type: "lead", new_value: { action_key: "thing.make", action_id, requested_by: { id: "sam", name: "sam" } } });
    await expect(call("confirm_action", { action_id })).rejects.toThrow(/already/i);
  });
  it("needs the phrase for a high-impact change", async () => {
    const { action_id, confirm_phrase } = await prepare("thing.drop");
    expect(confirm_phrase).toBe("Widget");
    await expect(call("confirm_action", { action_id })).rejects.toThrow(/Widget/);
    await call("confirm_action", { action_id, confirm_phrase });
    expect(ran).toHaveLength(1);
  });
  it("refuses an action that isn't this person's, or isn't Claude's", async () => {
    const { action_id } = await prepare("thing.make", "ali");
    await expect(call("confirm_action", { action_id })).rejects.toThrow("No such action.");
    const mine = await prepare("email.send", "ali");
    await expect(call("confirm_action", { action_id: mine.action_id })).rejects.toThrow("No such action.");
    const own = await prepare("thing.make");
    mem.tables.assistant_actions.find((a) => a.id === own.action_id)!.source = "chat";
    await expect(call("confirm_action", { action_id: own.action_id })).rejects.toThrow("No such action.");
    for (const bad of ["not-a-uuid", "00000000-0000-4000-8000-000000000000", undefined]) await expect(call("confirm_action", { action_id: bad })).rejects.toThrow("No such action.");
    expect(ran).toHaveLength(0);
  });
  it("a change that failed is an error, not a success", async () => {
    const { action_id } = await prepare("thing.make");
    const { RouteError } = await import("@/lib/assistant/actions/invoke");
    failWith = new RouteError("The lead is gone.", 404, null);
    await expect(call("confirm_action", { action_id })).rejects.toThrow(/The lead is gone/);
    expect(mem.tables.activity_log).toHaveLength(0);
  });
});

describe("undo_action", () => {
  it("undoes it once, only for the person it was for", async () => {
    const { action_id } = await prepare("thing.make");
    await call("confirm_action", { action_id });
    await expect(call("undo_action", { action_id }, "ali")).rejects.toThrow("No such action.");
    expect((await call("undo_action", { action_id })).data).toMatchObject({ status: "undone" });
    await expect(call("undo_action", { action_id })).rejects.toThrow(/no longer be undone/);
  });
});

describe("write_table", () => {
  const write = (args: Record<string, unknown>) => call("write_table", args);
  it("needs a filter to update or delete, and something to write", async () => {
    for (const operation of ["update", "delete"]) {
      await expect(write({ table: "leads", operation, values: { status: "x" } })).rejects.toThrow(/filter/);
      await expect(write({ table: "leads", operation, values: { status: "x" }, filters: [] })).rejects.toThrow(/filter/);
    }
    await expect(write({ table: "leads", operation: "update", filters: [{ column: "id", op: "eq", value: "l1" }] })).rejects.toThrow(/values/);
    await expect(write({ table: "leads", operation: "insert" })).rejects.toThrow(/rows/);
    await expect(write({ table: "leads", operation: "truncate" })).rejects.toThrow(/operation/);
    expect(mem.writes).toHaveLength(0);
  });
  it("stops before touching more than 25 rows unless told to", async () => {
    const args = { table: "leads", operation: "update", values: { status: "Ready" }, filters: [{ column: "status", op: "eq", value: "Dropped" }] };
    await expect(write(args)).rejects.toThrow("This would change 28 rows. Pass confirm_many: true if that is intended.");
    expect(mem.writes).toHaveLength(0);
    expect((await write({ ...args, confirm_many: true })).data).toMatchObject({ changed: 28 });
    const rows = Array.from({ length: 26 }, (_, i) => ({ id: `n${i}` }));
    await expect(write({ table: "leads", operation: "insert", rows })).rejects.toThrow(/26 rows/);
  });
  it("never touches the sign-in tables or the audit", async () => {
    for (const table of ["mcp_tokens", "mcp_clients", "mcp_auth_codes"]) await expect(write({ table, operation: "delete", filters: [{ column: "id", op: "eq", value: "t1" }] })).rejects.toThrow(/no table called/i);
    await expect(write({ table: "mcp_audit", operation: "delete", filters: [{ column: "id", op: "eq", value: "a1" }] })).rejects.toThrow(/read-only/);
  });
  it("gives before and after without secrets, and keeps the before rows", async () => {
    const out = await write({ table: "company_mailboxes", operation: "update", values: { email_address: "n@b.c" }, filters: [{ column: "id", op: "eq", value: "m1" }] });
    expect(out.data).toEqual({ changed: 1, before: [{ id: "m1", email_address: "a@b.c" }], after: [{ id: "m1", email_address: "n@b.c" }] });
    expect(out.audit).toMatchObject({ table: "company_mailboxes", ids: ["m1"], before: [{ id: "m1", email_address: "a@b.c" }] });
    expect(mem.tables.activity_log[0]).toMatchObject({ user_id: "claude", action: "mcp.write_table", entity_type: "company_mailboxes", old_value: [{ id: "m1", email_address: "a@b.c" }], new_value: { operation: "update", requested_by: { id: "sam" } } });
    expect(JSON.stringify([out, mem.tables.activity_log])).not.toContain("SEKRET");
  });
  it("won't write or filter on a secret or unknown column", async () => {
    const id = [{ column: "id", op: "eq", value: "m1" }];
    await expect(write({ table: "company_mailboxes", operation: "update", values: { encrypted_password: "x" }, filters: id })).rejects.toThrow(/secret column/);
    await expect(write({ table: "company_mailboxes", operation: "insert", rows: [{ encrypted_password: "x" }] })).rejects.toThrow(/secret column/);
    await expect(write({ table: "company_mailboxes", operation: "delete", filters: [{ column: "encrypted_password", op: "like", value: "S%" }] })).rejects.toThrow(/secret column/);
    await expect(write({ table: "leads", operation: "update", values: { nope: 1 }, filters: id })).rejects.toThrow(/no column "nope"/);
  });
  it("inserts and deletes", async () => {
    expect((await write({ table: "leads", operation: "insert", rows: [{ id: "new", business_name: "New" }] })).data).toMatchObject({ changed: 1, before: [] });
    expect((await write({ table: "leads", operation: "delete", filters: [{ column: "id", op: "eq", value: "new" }] })).data).toMatchObject({ changed: 1, after: [] });
    expect(mem.tables.leads).toHaveLength(30);
    expect((await write({ table: "leads", operation: "delete", filters: [{ column: "id", op: "eq", value: "new" }] })).data).toMatchObject({ changed: 0 });
  });
  it("everything that changes data says so to Claude's permission prompt", () => {
    const hints = Object.fromEntries(tools().map((t) => [t.name, t.annotations]));
    for (const n of ["confirm_action", "undo_action", "write_table"]) expect(hints[n]).toMatchObject({ destructiveHint: true, readOnlyHint: false });
    for (const n of ["list_actions", "describe_action"]) expect(hints[n]).toMatchObject({ readOnlyHint: true });
    expect(hints.prepare_action).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});
