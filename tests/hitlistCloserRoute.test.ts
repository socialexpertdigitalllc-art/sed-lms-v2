import { describe, it, expect, vi, beforeEach } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

const state = vi.hoisted(() => ({
  user: { id: "admin-1" } as { id: string } | null,
  perms: new Set<string>(["hitlist.view", "hitlist.manage"]),
  db: null as unknown as { client: unknown },
  notified: [] as { key: string; ctx: Record<string, unknown>; msg: Record<string, unknown> }[],
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.db.client }));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => state.perms }));
vi.mock("@/lib/notifications/notify", () => ({
  notify: async (key: string, ctx: Record<string, unknown>, msg: Record<string, unknown>) => void state.notified.push({ key, ctx, msg }),
}));

import { PUT } from "@/app/api/hitlist/[leadId]/closer/route";
import { POST } from "@/app/api/hitlist/assign/route";

const A = "11111111-1111-1111-1111-111111111111";
const B = "22222222-2222-2222-2222-222222222222";
const OFF = "33333333-3333-3333-3333-333333333333"; // not on the HitList
const put = (leadId: string, closer_id: unknown) =>
  PUT(new Request(`http://x/api/hitlist/${leadId}/closer`, { method: "PUT", body: JSON.stringify({ closer_id }) }), { params: Promise.resolve({ leadId }) });
const bulk = (lead_ids: unknown, closer_id: unknown) => POST(new Request("http://x/api/hitlist/assign", { method: "POST", body: JSON.stringify({ lead_ids, closer_id }) }));

let db: MemoryDb;
beforeEach(() => {
  state.user = { id: "admin-1" };
  state.perms = new Set(["hitlist.view", "hitlist.manage"]);
  state.notified = [];
  db = memorySupabase({
    leads: [
      { id: A, business_name: "Alpha Roofing" },
      { id: B, business_name: "Bravo Plumbing" },
      { id: OFF, business_name: "Off List" },
    ],
    lead_hitlist: [
      { lead_id: A, priority: 5, assigned_closer_id: null },
      { lead_id: B, priority: 3, assigned_closer_id: null },
    ],
    departments: [{ id: "d-closing", slug: "closing" }],
    // memorySupabase ignores embeds, so the row carries the joined profile itself.
    department_members: [
      { user_id: "closer-1", department_id: "d-closing", profiles: { id: "closer-1", display_name: "Cleo Closer", is_active: true } },
      { user_id: "closer-2", department_id: "d-closing", profiles: { id: "closer-2", display_name: "Dan Deals", is_active: true } },
    ],
    activity_log: [],
  });
  state.db = db;
});

const hit = (id: string) => db.tables.lead_hitlist.find((r) => r.lead_id === id)!;

describe("PUT /api/hitlist/[leadId]/closer — one click", () => {
  it("an admin assigns a HitList lead to a closer; it's logged and the closer is told", async () => {
    const res = await put(A, "closer-1");
    expect(res.status).toBe(200);
    expect(hit(A)).toMatchObject({ assigned_closer_id: "closer-1", assigned_by: "admin-1" });
    expect(db.tables.activity_log).toEqual([
      expect.objectContaining({ action: "lead.hitlist_closer", entity_id: A, old_value: { hitlist_closer: null }, new_value: { hitlist_closer: "closer-1", closer_name: "Cleo Closer" } }),
    ]);
    expect(state.notified).toHaveLength(1);
    expect(state.notified[0]).toMatchObject({ key: "hitlist_assigned", ctx: { leadId: A, hitlistCloser: { user_id: "closer-1" } }, msg: { title: "HitList lead assigned to you", targetUrl: `/leads/${A}` } });
    expect(String(state.notified[0].msg.body)).toContain("Alpha Roofing");
  });

  it("changes the closer, and unassigns without telling anyone", async () => {
    await put(A, "closer-1");
    await put(A, "closer-2");
    expect(hit(A).assigned_closer_id).toBe("closer-2");
    state.notified = [];
    await put(A, null);
    expect(hit(A).assigned_closer_id).toBeNull();
    expect(state.notified).toHaveLength(0);
  });

  it("refuses someone who isn't a closer, a lead off the HitList, and non-admins", async () => {
    expect((await put(A, "agent-9")).status).toBe(422);
    expect((await put(OFF, "closer-1")).status).toBe(409);
    state.perms = new Set(["hitlist.view"]);
    expect((await put(A, "closer-1")).status).toBe(403);
    expect(hit(A).assigned_closer_id).toBeNull();
    state.user = null;
    expect((await put(A, "closer-1")).status).toBe(401);
  });

  it("rejects a malformed closer", async () => {
    expect((await put(A, 42)).status).toBe(400);
    expect((await put(A, "")).status).toBe(400);
  });
});

describe("POST /api/hitlist/assign — bulk", () => {
  it("assigns every selected HitList lead to one closer, skips the rest, notifies once", async () => {
    const res = await bulk([A, B, OFF], "closer-2");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, assigned: 2, skipped: 1 });
    expect(hit(A).assigned_closer_id).toBe("closer-2");
    expect(hit(B).assigned_closer_id).toBe("closer-2");
    expect(db.tables.activity_log).toHaveLength(2);
    expect(state.notified).toHaveLength(1);
    expect(state.notified[0].msg).toMatchObject({ title: "2 HitList leads assigned to you", targetUrl: "/hitlist?closer=closer-2" });
  });

  it("leads already with that closer aren't touched again", async () => {
    await bulk([A, B], "closer-1");
    state.notified = [];
    const res = await bulk([A, B], "closer-1");
    expect(await res.json()).toEqual({ ok: true, assigned: 0, skipped: 0 });
    expect(state.notified).toHaveLength(0);
  });

  it("unassigns in bulk", async () => {
    await bulk([A, B], "closer-1");
    expect(await (await bulk([A, B], null)).json()).toMatchObject({ assigned: 2 });
    expect(hit(A).assigned_closer_id).toBeNull();
  });

  it("admins only, a list of leads, and at most 500", async () => {
    expect((await bulk([], "closer-1")).status).toBe(400);
    expect((await bulk(Array.from({ length: 501 }, (_, i) => `lead-${i}`), "closer-1")).status).toBe(400);
    state.perms = new Set(["hitlist.view"]);
    expect((await bulk([A], "closer-1")).status).toBe(403);
  });
});
