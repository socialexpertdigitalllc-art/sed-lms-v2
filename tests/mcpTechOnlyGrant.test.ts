import { describe, it, expect, vi, beforeEach } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** mcp.access (Connect Claude) can only ever be given inside the Tech department. */

const state = vi.hoisted(() => ({
  db: null as unknown as { client: { from: (t: string) => unknown } },
  /** Answer every write to this table with a database error. */
  failWrites: null as null | { table: string; error: { code: string; message: string } },
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: "admin-1" } } }) } }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const fail = state.failWrites;
      if (fail?.table === table) return { upsert: async () => ({ data: null, error: fail.error }) };
      return state.db.client.from(table);
    },
  }),
}));
vi.mock("@/lib/permissions/resolver", () => ({
  getUserPermissions: async () => new Set(["admin.permissions.manage"]),
  invalidateUserPermissions: () => {},
}));

import { POST as overridePost } from "@/app/api/admin/users/[id]/overrides/route";
import { POST as departmentPost } from "@/app/api/admin/departments/[id]/permissions/route";
import { MCP_TECH_ONLY_MESSAGE } from "@/lib/permissions/techOnly";

const json = (body: unknown) => new Request("http://x", { method: "POST", body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const override = (id: string, body: unknown) => overridePost(json(body), params(id));
const department = (id: string, body: unknown) => departmentPost(json(body), params(id));

let db: MemoryDb;
beforeEach(() => {
  state.failWrites = null;
  db = memorySupabase({
    departments: [
      { id: "d-tech", slug: "tech" },
      { id: "d-sales", slug: "sales" },
    ],
    department_members: [
      { department_id: "d-tech", user_id: "techie" },
      { department_id: "d-sales", user_id: "seller" },
    ],
    user_permission_overrides: [],
    department_permissions: [],
    activity_log: [],
  });
  state.db = db as never;
});

describe("a person's override", () => {
  it("refuses granting mcp.access to a non-Tech user", async () => {
    const res = await override("seller", { permissionKey: "mcp.access", isGranted: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(MCP_TECH_ONLY_MESSAGE);
    expect(db.tables.user_permission_overrides).toEqual([]);
  });

  it("grants mcp.access to a Tech user", async () => {
    const res = await override("techie", { permissionKey: "mcp.access", isGranted: true });
    expect(res.status).toBe(200);
    expect(db.tables.user_permission_overrides).toEqual([
      expect.objectContaining({ user_id: "techie", permission_key: "mcp.access", is_granted: true }),
    ]);
  });

  it("allows revoking mcp.access from anyone", async () => {
    expect((await override("seller", { permissionKey: "mcp.access", isGranted: false })).status).toBe(200);
    expect((await override("seller", { permissionKey: "mcp.access", remove: true })).status).toBe(200);
    expect(db.tables.user_permission_overrides).toEqual([]);
  });

  it("leaves every other permission as it was", async () => {
    expect((await override("seller", { permissionKey: "leads.view", isGranted: true })).status).toBe(200);
  });

  it("maps a 23514 database error to the Tech-only 422", async () => {
    state.failWrites = { table: "user_permission_overrides", error: { code: "23514", message: "raised by the trigger" } };
    const res = await override("techie", { permissionKey: "mcp.access", isGranted: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(MCP_TECH_ONLY_MESSAGE);
  });
});

describe("a department's permissions", () => {
  it("refuses mcp.access on a non-Tech department", async () => {
    const res = await department("d-sales", { permissionKey: "mcp.access", enabled: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(MCP_TECH_ONLY_MESSAGE);
    expect(db.tables.department_permissions).toEqual([]);
  });

  it("allows mcp.access on the Tech department", async () => {
    expect((await department("d-tech", { permissionKey: "mcp.access", enabled: true })).status).toBe(200);
    expect(db.tables.department_permissions).toHaveLength(1);
  });

  it("allows taking it off any department", async () => {
    expect((await department("d-sales", { permissionKey: "mcp.access", enabled: false })).status).toBe(200);
  });

  it("maps a 23514 database error to the Tech-only 422, and logs nothing", async () => {
    state.failWrites = { table: "department_permissions", error: { code: "23514", message: "raised by the trigger" } };
    const res = await department("d-tech", { permissionKey: "mcp.access", enabled: true });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe(MCP_TECH_ONLY_MESSAGE);
    expect(db.tables.activity_log).toEqual([]);
  });
});
