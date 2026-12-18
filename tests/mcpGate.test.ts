import { describe, it, expect, beforeEach, vi } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";
import { ttlResetAll } from "@/lib/cache/ttl";
import { cachedMcpAccess, checkMcpAccess, GATE_MESSAGES, invalidateMcpAccess } from "@/lib/mcp/gate";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Who may have Claude connected: Tech department + mcp.access + an active account. */

let db: MemoryDb;
let banned: Record<string, string | undefined>;
let admin: SupabaseClient;
beforeEach(() => {
  ttlResetAll();
  banned = {};
  db = memorySupabase({
    profiles: [
      { id: "techie", display_name: "Tess", is_active: true, is_system: false },
      { id: "seller", display_name: "Sal", is_active: true, is_system: false },
      { id: "claude", display_name: "Claude (MCP)", is_active: true, is_system: true },
    ],
    departments: [{ id: "d-tech", slug: "tech" }, { id: "d-sales", slug: "sales" }],
    department_members: [
      { department_id: "d-tech", user_id: "techie" },
      { department_id: "d-tech", user_id: "claude" },
      { department_id: "d-sales", user_id: "seller" },
    ],
    department_permissions: [],
    user_permission_overrides: [
      { user_id: "techie", permission_key: "mcp.access", is_granted: true, expires_at: null },
      { user_id: "claude", permission_key: "mcp.access", is_granted: true, expires_at: null },
    ],
  });
  admin = Object.assign(db.client, {
    auth: { admin: { getUserById: async (id: string) => ({ data: { user: { id, banned_until: banned[id] } }, error: null }) } },
  }) as unknown as SupabaseClient;
});

/** Every read of `table` fails, as when the database is busy. */
function breakTable(table: string) {
  const from = admin.from.bind(admin);
  const failing: object = new Proxy({}, {
    get: (_t, key) => (key === "then" ? (done: (v: unknown) => void) => done({ data: null, error: { message: "timeout" } }) : () => failing),
  });
  admin.from = ((t: string) => (t === table ? failing : from(t))) as typeof admin.from;
  return () => void (admin.from = from);
}

const refused = (reason: string) => ({ allowed: false, reason });

describe("checkMcpAccess", () => {
  it("allows an active Tech member with the permission", async () => {
    expect(await checkMcpAccess(admin, "techie")).toEqual({ allowed: true, userId: "techie", displayName: "Tess" });
  });

  it("allows it when the permission comes from the Tech department", async () => {
    db.tables.user_permission_overrides = [];
    db.tables.department_permissions.push({ department_id: "d-tech", permission_key: "mcp.access" });
    expect((await checkMcpAccess(admin, "techie")).allowed).toBe(true);
  });

  it("refuses a Tech member without the permission", async () => {
    db.tables.user_permission_overrides = [];
    expect(await checkMcpAccess(admin, "techie")).toEqual(refused(GATE_MESSAGES.noPermission));
  });

  it("refuses a permission held outside Tech", async () => {
    db.tables.user_permission_overrides.push({ user_id: "seller", permission_key: "mcp.access", is_granted: true, expires_at: null });
    expect(await checkMcpAccess(admin, "seller")).toEqual(refused(GATE_MESSAGES.notTech));
  });

  it("refuses an expired grant", async () => {
    db.tables.user_permission_overrides[0].expires_at = "2020-01-01T00:00:00Z";
    expect(await checkMcpAccess(admin, "techie")).toEqual(refused(GATE_MESSAGES.noPermission));
  });

  it("refuses a deactivated profile", async () => {
    db.tables.profiles[0].is_active = false;
    expect(await checkMcpAccess(admin, "techie")).toEqual(refused(GATE_MESSAGES.inactive));
  });

  it("refuses a banned sign-in, and allows it once the ban is over", async () => {
    banned.techie = new Date(Date.now() + 3600_000).toISOString();
    expect(await checkMcpAccess(admin, "techie")).toEqual(refused(GATE_MESSAGES.inactive));
    banned.techie = new Date(Date.now() - 3600_000).toISOString();
    expect((await checkMcpAccess(admin, "techie")).allowed).toBe(true);
  });

  it("a lookup that fails is an error, never a refusal or a way in, and isn't remembered", async () => {
    // Tech holds it, this person is denied it: losing the overrides must not let them in.
    db.tables.department_permissions.push({ department_id: "d-tech", permission_key: "mcp.access" });
    for (const table of ["department_members", "department_permissions", "user_permission_overrides", "departments"]) {
      const mend = breakTable(table);
      await expect(cachedMcpAccess(admin, "techie"), table).rejects.toThrow(/Could not check/);
      mend();
      expect(await cachedMcpAccess(admin, "techie"), table).toMatchObject({ allowed: true });
      invalidateMcpAccess();
    }
  });

  it("refuses the Claude account itself", async () => {
    expect(await checkMcpAccess(admin, "claude")).toEqual(refused(GATE_MESSAGES.inactive));
  });

  it("refuses an account that doesn't exist", async () => {
    expect(await checkMcpAccess(admin, "ghost")).toEqual(refused(GATE_MESSAGES.unknown));
  });
});

describe("cachedMcpAccess", () => {
  it("serves the cached answer until invalidateMcpAccess", async () => {
    expect((await cachedMcpAccess(admin, "techie")).allowed).toBe(true);
    db.tables.department_members = [];
    expect((await cachedMcpAccess(admin, "techie")).allowed).toBe(true);
    invalidateMcpAccess("techie");
    expect(await cachedMcpAccess(admin, "techie")).toEqual(refused(GATE_MESSAGES.notTech));
  });

  it("asks again after a minute", async () => {
    vi.useFakeTimers();
    try {
      expect((await cachedMcpAccess(admin, "techie")).allowed).toBe(true);
      db.tables.department_members = [];
      vi.advanceTimersByTime(61_000);
      expect((await cachedMcpAccess(admin, "techie")).allowed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
