// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "fs";
import path from "path";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/**
 * "View HitList Leads": once a lead is on the HitList, only people with
 * hitlist.view_leads see it. The database's read policy covers every read made
 * with the person's own session; these are the service-role paths that re-check
 * by hand, plus the migration itself.
 */

const state = vi.hoisted(() => ({
  user: { id: "sales-1" } as { id: string } | null,
  perms: new Set<string>(),
  permsByUser: {} as Record<string, Set<string>>,
  db: null as unknown as { client: unknown },
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.db.client }));
vi.mock("@/lib/permissions/resolver", () => ({
  getUserPermissions: async (id: string) => state.permsByUser[id] ?? state.perms,
}));

import {
  allHitlistLeadIds,
  hiddenLeadIds,
  hitlistedAmong,
  isLeadHidden,
  usersWhoMaySeeLead,
} from "@/lib/hitlist/visibility";
import { allowedTicketScope, canActOnTicket, ticketInScope } from "@/lib/tickets/scope";
import { allowedFormScope, endpointInScope, leadInScope } from "@/lib/forms/access";
import { findCollisions } from "@/lib/leads/duplicate";
import { toHiddenStats } from "@/hooks/useHiddenHitlistStats";
import { POST as checkDuplicate } from "@/app/api/leads/check-duplicate/route";
import { GET as listNotifications } from "@/app/api/notifications/route";

const HIT = "11111111-1111-1111-1111-111111111111"; // on the HitList
const OWN = "22222222-2222-2222-2222-222222222222"; // a normal lead
const SALES = ["leads.view", "leads.create", "tickets.view"];
const SEES = [...SALES, "hitlist.view_leads"];

let db: MemoryDb;
// The tests' admin client (typed loosely: the helpers take the real client type).
const admin = () => db.client as never;

beforeEach(() => {
  state.user = { id: "sales-1" };
  state.perms = new Set(SALES);
  state.permsByUser = {};
  db = memorySupabase({
    leads: [
      { id: HIT, business_name: "Hidden Roofing", business_phone: "(252) 401-2775", business_email: "a@hidden.com", agent_id: "sales-1", deleted_at: null },
      { id: OWN, business_name: "Open Plumbing", business_phone: "(919) 555-0101", business_email: "b@open.com", agent_id: "sales-1", deleted_at: null },
    ],
    lead_hitlist: [{ lead_id: HIT, priority: 5 }],
    profiles: [{ id: "sales-1", display_name: "Sam Sales" }],
    notifications: [],
  });
  state.db = db;
});

describe("the helpers", () => {
  it("someone without the permission: every HitList lead is hidden", async () => {
    expect([...(await hiddenLeadIds(admin(), new Set(SALES)))]).toEqual([HIT]);
    expect(await isLeadHidden(admin(), new Set(SALES), HIT)).toBe(true);
    expect(await isLeadHidden(admin(), new Set(SALES), OWN)).toBe(false);
  });

  it("with View HitList Leads: nothing is hidden (and the HitList isn't even read)", async () => {
    expect((await hiddenLeadIds(admin(), new Set(SEES))).size).toBe(0);
    expect(await isLeadHidden(admin(), new Set(SEES), HIT)).toBe(false);
  });

  it("knows which of a list are on the HitList", async () => {
    expect([...(await allHitlistLeadIds(admin()))]).toEqual([HIT]);
    expect([...(await hitlistedAmong(admin(), [OWN, HIT, OWN]))]).toEqual([HIT]);
  });

  it("a notification about a HitList lead reaches only people who may see it", async () => {
    state.permsByUser = { closer: new Set(SEES), agent: new Set(SALES) };
    expect(await usersWhoMaySeeLead(admin(), HIT, ["agent", "closer"])).toEqual(["closer"]);
    expect(await usersWhoMaySeeLead(admin(), OWN, ["agent", "closer"])).toEqual(["agent", "closer"]);
  });
});

describe("tickets", () => {
  const onHit = { created_by: "sales-1", lead_id: HIT, assigned_to: "sales-1" };
  const onOwn = { created_by: "sales-1", lead_id: OWN, assigned_to: null };

  it("a ticket on a hidden lead is out of scope — even one they made or are assigned", async () => {
    const scope = await allowedTicketScope(admin(), "sales-1", new Set(SALES));
    expect(ticketInScope(onHit, "sales-1", scope)).toBe(false);
    expect(canActOnTicket(onHit, "sales-1", scope)).toBe(false);
    expect(ticketInScope(onOwn, "sales-1", scope)).toBe(true);
  });

  it("…also for someone who sees every ticket", async () => {
    const scope = await allowedTicketScope(admin(), "tech-1", new Set(["tickets.view_all"]));
    expect(ticketInScope(onHit, "tech-1", scope)).toBe(false);
    expect(ticketInScope(onOwn, "tech-1", scope)).toBe(true);
  });

  it("with View HitList Leads nothing changes", async () => {
    const scope = await allowedTicketScope(admin(), "sales-1", new Set(SEES));
    expect(scope).not.toHaveProperty("hidden");
    expect(ticketInScope(onHit, "sales-1", scope)).toBe(true);
  });
});

describe("forms", () => {
  it("endpoints and submissions on a hidden lead are out of scope", async () => {
    const scope = await allowedFormScope(admin(), "sales-1", new Set(["forms.view", "leads.view_all"]));
    expect(endpointInScope({ lead_id: HIT }, scope)).toBe(false);
    expect(endpointInScope({ lead_id: OWN }, scope)).toBe(true);
    expect(leadInScope(HIT, scope)).toBe(false);
  });
});

describe("duplicates", () => {
  it("a hidden lead still counts as a duplicate, but nothing about it is told", () => {
    const rows = [{ id: HIT, business_name: "Hidden Roofing", phone: "2524012775", owner: "sales-1", ownerName: "Sam Sales", hidden: true }];
    expect(findCollisions({ business_name: "hidden roofing", phone: "(252) 401-2775" }, rows, "sales-1")).toEqual([
      { field: "business_name", ownerDisplayName: null, isOwn: false, hidden: true },
      { field: "phone", ownerDisplayName: null, isOwn: false, hidden: true },
    ]);
  });

  const check = (body: Record<string, string>) =>
    checkDuplicate(new Request("http://x/api/leads/check-duplicate", { method: "POST", body: JSON.stringify(body) }));

  it("the duplicate check blocks a copy of a hidden lead without naming its owner", async () => {
    const res = await check({ phone: "(252) 401-2775" });
    expect((await res.json()).collisions).toEqual([{ field: "phone", ownerDisplayName: null, isOwn: false, hidden: true }]);
  });

  it("…and tells someone who can see HitList leads as before", async () => {
    state.perms = new Set(SEES);
    const res = await check({ phone: "(252) 401-2775" });
    expect((await res.json()).collisions).toEqual([{ field: "phone", ownerDisplayName: "Sam Sales", isOwn: true }]);
  });
});

describe("the bell", () => {
  beforeEach(() => {
    const now = new Date(Date.now() - 60_000).toISOString();
    db.tables.notifications = [
      { id: "n1", user_id: "sales-1", lead_id: HIT, title: "Follow-up due soon", body: "Hidden Roofing", deliver_after: now, created_at: now, read_at: null, bell: "general" },
      { id: "n2", user_id: "sales-1", lead_id: OWN, title: "Follow-up due soon", body: "Open Plumbing", deliver_after: now, created_at: now, read_at: null, bell: "general" },
      { id: "n3", user_id: "sales-1", lead_id: null, title: "Welcome", body: "", deliver_after: now, created_at: now, read_at: null, bell: "general" },
    ];
  });
  // The bell reads with the person's own session; the test's server client is the memory db.
  async function bell() {
    const server = await import("@/lib/supabase/server");
    vi.spyOn(server, "createClient").mockResolvedValue({
      ...(db.client as object),
      auth: { getUser: async () => ({ data: { user: state.user } }) },
    } as never);
    const res = await listNotifications(new Request("http://x/api/notifications"));
    return ((await res.json()).notifications as { id: string }[]).map((n) => n.id).sort();
  }

  it("hides notifications about a lead that has gone onto the HitList", async () => {
    expect(await bell()).toEqual(["n2", "n3"]);
  });

  it("shows them to someone with View HitList Leads", async () => {
    state.perms = new Set(SEES);
    expect(await bell()).toEqual(["n1", "n2", "n3"]);
  });
});

describe("the Dashboard's stand-in rows", () => {
  it("turn the database's anonymous rows into leads, follow-ups and tickets", () => {
    const s = toHiddenStats({
      leads: [{ id: "hidden-abc", status: "Closed", agent_id: "sales-1", price_quoted: 900 } as never],
      follow_ups: [{ id: "hidden-f", created_at: "2026-11-01T00:00:00Z", fu_status: "Picked Up", lead_id: "hidden-abc" }],
      tickets: [{ status: "Open", due_date: null, created_at: "2026-11-01T00:00:00Z", resolved_at: null, lead_id: "hidden-abc" }],
    });
    expect(s.leads[0]).toMatchObject({ id: "hidden-abc", status: "Closed", business_name: "", tag_ids: [] });
    expect(s.followUps).toHaveLength(1);
    expect(s.tickets).toHaveLength(1);
    expect(toHiddenStats(null)).toEqual({ leads: [], followUps: [], tickets: [] });
  });
});

describe("migration 0105", () => {
  const sql = readFileSync(path.resolve(__dirname, "../supabase/migrations/0105_hitlist_lead_visibility.sql"), "utf8");

  it("adds the permission and gives it to Admin, Closing and Tech — not Sales", () => {
    expect(sql).toMatch(/'hitlist\.view_leads',\s*'View HitList Leads'/);
    expect(sql).toMatch(/d\.slug in \('admin', 'closing', 'tech'\)/);
    expect(sql).not.toMatch(/'sales'/);
  });

  it("the leads read policy keeps the 0094 rule and hides HitList leads without the permission", () => {
    const policy = sql.slice(sql.indexOf('create policy "read leads scoped"'));
    expect(policy).toContain("'leads.view_all' in (select public.my_permission_keys())");
    expect(policy).toContain("('leads.cat_view.' || lower(replace(status, ' ', '_'))) in (select public.my_permission_keys())");
    expect(policy).toContain("and id not in (select public.my_hidden_lead_ids())");
    expect(sql).toMatch(/where 'hitlist\.view_leads' not in \(select public\.my_permission_keys\(\)\)/);
  });

  it("the Dashboard's anonymous rows carry nothing that identifies a lead", () => {
    const fn = sql.slice(sql.indexOf("create or replace function public.my_hidden_hitlist_stats"), sql.indexOf("comment on function public.my_hidden_hitlist_stats"));
    for (const col of ["business_name", "business_email", "owner_name", "address", "website_link", "notes"]) {
      expect(fn).not.toContain(`'${col}'`);
    }
    expect(fn).toContain("'id', 'hidden-' || md5(h.id::text)");
    expect(fn).toContain("|| '0000000'"); // the phone is cut to its area code
  });

  it("putting a lead on (or off) the HitList ticks every open leads screen", () => {
    expect(sql).toMatch(/after insert or delete on public\.lead_hitlist\s+for each statement/);
    expect(sql).toContain("jsonb_build_object('table', 'leads', 'op', 'HITLIST')");
  });
});
