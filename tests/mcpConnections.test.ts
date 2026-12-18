// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** Who sees, and who can end, a Claude connection: its owner, and whoever manages users. */

let mem: MemoryDb;
let me: string | null = "sam";
let perms = new Set<string>();
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getUser: async () => ({ data: { user: me ? { id: me } : null } }) } }) }));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => perms }));

const { GET, DELETE } = await import("@/app/api/mcp/connections/route");

const SAM = "00000000-0000-4000-8000-000000000001";
const ALI = "00000000-0000-4000-8000-000000000002";
const later = new Date(Date.now() + 864e5).toISOString();
const row = (id: string, user_id: string, family_id: string) => ({
  id, user_id, family_id, client_id: "c1", created_at: "2026-12-18T10:00:00Z", last_used_at: null, access_expires_at: later, refresh_expires_at: later, rotated_at: null, revoked_at: null,
});

beforeEach(() => {
  me = "sam";
  perms = new Set();
  mem = memorySupabase({ mcp_clients: [{ client_id: "c1", name: "Claude Code" }], mcp_tokens: [row("t1", "sam", SAM), row("t2", "ali", ALI)] });
});

const get = async (query = "") => GET(new Request(`https://lms.test/api/mcp/connections${query}`));
const end = async (familyId?: string) => DELETE(new Request(`https://lms.test/api/mcp/connections${familyId ? `?familyId=${familyId}` : ""}`, { method: "DELETE" }));
const families = async (res: Response) => ((await res.json()) as { connections: { familyId: string; clientName: string }[] }).connections.map((c) => `${c.familyId} ${c.clientName}`);
const revoked = (id: string) => mem.tables.mcp_tokens.find((r) => r.id === id)!.revoked_at;

describe("Claude connections", () => {
  it("GET lists only the caller's connections", async () => {
    expect(await families(await get())).toEqual([`${SAM} Claude Code`]);
    me = null;
    expect((await get()).status).toBe(401);
    expect((await end(SAM)).status).toBe(401);
  });

  it("GET ?userId= needs admin.users.edit", async () => {
    expect((await get("?userId=ali")).status).toBe(403);
    expect(await families(await get("?userId=sam"))).toEqual([`${SAM} Claude Code`]);
    perms = new Set(["admin.users.edit"]);
    expect(await families(await get("?userId=ali"))).toEqual([`${ALI} Claude Code`]);
  });

  it("DELETE revokes the caller's family; another person's family is 404 for non-admins", async () => {
    expect((await end(ALI)).status).toBe(404);
    expect(revoked("t2")).toBeNull();
    for (const bad of [undefined, "nope", "00000000-0000-4000-8000-00000000dead"]) expect((await end(bad)).status, String(bad)).toBe(404);
    expect((await end(SAM)).status).toBe(200);
    expect(revoked("t1")).toBeTruthy();
    expect(await families(await get())).toEqual([]);
  });

  it("admin with admin.users.edit can revoke anyone's family", async () => {
    perms = new Set(["admin.users.edit"]);
    expect((await end(ALI)).status).toBe(200);
    expect(revoked("t2")).toBeTruthy();
    expect(revoked("t1")).toBeNull();
  });
});
