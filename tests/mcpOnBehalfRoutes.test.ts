// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/**
 * When Claude works for someone, what it creates carries THEIR name: their
 * lead, their call, their contract. The activity log keeps saying who really
 * did it (the Claude account). Outside that, nothing changes.
 */

const SESSION = "00000000-0000-4000-8000-00000000000c"; // whoever is signed in (Claude, in an MCP call)
const PERSON = "00000000-0000-4000-8000-00000000000a"; // who Claude works for
const LEAD = "00000000-0000-4000-8000-0000000000aa";
const MAILBOX = "00000000-0000-4000-8000-0000000000bb";

const state = vi.hoisted(() => ({
  db: null as unknown as MemoryDb,
  perms: new Set<string>(),
  notified: [] as { actorId?: string | null }[],
  enqueuedBy: [] as string[],
}));

vi.mock("@/lib/supabase/server", async (original) => ({
  ...(await original<typeof import("@/lib/supabase/server")>()),
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "00000000-0000-4000-8000-00000000000c" } } }) },
    from: (t: string) => state.db.client.from(t),
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => state.db.client }));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => state.perms }));
vi.mock("@/lib/notifications/notify", () => ({ notify: async (_key: string, ctx: { actorId?: string }) => void state.notified.push(ctx) }));
vi.mock("@/lib/tickets/notify", () => ({ notifyTicket: async (n: { actorId?: string }) => void state.notified.push(n) }));
vi.mock("@/lib/receipts/notify", () => ({ notifyReceiptNeeded: async () => {} }));
vi.mock("@/lib/domains/leadCheck", () => ({ kickLeadDomainChecks: () => {} }));
vi.mock("@/lib/ai-tools/queue", () => ({ enqueueLeadIfReady: async (_lead: unknown, by: string) => void state.enqueuedBy.push(by) }));

import { actingSession } from "@/lib/supabase/server";
import { POST as createLead } from "@/app/api/leads/route";
import { PATCH as updateLead } from "@/app/api/leads/[id]/route";
import { POST as logFollowUp } from "@/app/api/leads/[id]/follow-ups/route";
import { POST as createTicket } from "@/app/api/leads/[id]/tickets/route";
import { PATCH as ticketAction } from "@/app/api/tickets/[id]/route";
import { POST as createPreLead } from "@/app/api/pre-leads/route";
import { POST as createContract } from "@/app/api/contracts/route";

const req = (body: unknown, method = "POST") => new Request("http://x", { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const asClaude = <T,>(fn: () => Promise<T>) => actingSession.run({ accessToken: "t", userId: SESSION, onBehalfOf: PERSON }, fn);

const tomorrow = () => new Date(Date.now() + 86_400_000).toISOString();
const newLead = (closedBy: string) => ({
  business_name: "Jumbo's Pizza",
  business_phone: "(252) 401-2775",
  business_email: "owner@jumbos.com",
  status: "Closed",
  site_type: "Custom Website",
  platform: "Google",
  business_profile_link: "https://maps.google.com/x",
  category: "Restaurant",
  has_service_areas: false,
  service_areas: [],
  services: ["Pizza"],
  client_experience: 3,
  num_webpages: 1,
  specify_pages: ["Home"],
  color_scheme: "Red, White",
  follow_up_time: tomorrow(),
  price_quoted: 500,
  comments: "Nice client",
  rating: 7,
  fresh_or_followup: "Fresh",
  closed_by: closedBy,
});

let db: MemoryDb;
beforeEach(() => {
  db = memorySupabase({
    profiles: [
      { id: SESSION, display_name: "Claude (MCP)" },
      { id: PERSON, display_name: "Aqib" },
    ],
    departments: [{ id: "d-closing", slug: "closing" }, { id: "d-admin", slug: "admin" }],
    department_members: [{ department_id: "d-admin", user_id: SESSION }],
    leads: [
      {
        id: LEAD, business_name: "Board & Beam", business_phone: "(252) 401-0000", business_email: "b@b.com", status: "Ready",
        agent_id: SESSION, closed_by: null, price_quoted: 500, yearly_price: "None", deleted_at: null, first_touch_at: "2026-01-01T00:00:00Z",
      },
    ],
    company_mailboxes: [{ id: MAILBOX, status: "verified" }],
    lead_tickets: [],
    lead_follow_ups: [],
    lead_status_events: [],
    activity_log: [],
  });
  state.db = db;
  state.notified = [];
  state.enqueuedBy = [];
  state.perms = new Set([
    "leads.create", "leads.set_status", "leads.cat_set.closed", "leads.cat_set.long_term", "leads.followup", "leads.edit", "leads.status_change", "leads.view", "leads.view_all",
    "tickets.create", "tickets.resolve", "tickets.assign", "pre_leads.create", "contracts.send",
  ]);
});

/** Every handler, plain and inside Claude's session: who it should credit. */
const both = [
  { how: "plain", run: <T,>(fn: () => Promise<T>) => fn(), credited: SESSION, name: "Claude (MCP)" },
  { how: "for a person", run: asClaude, credited: PERSON, name: "Aqib" },
];

describe.each(both)("$how", ({ run, credited, name }) => {
  it("lead POST stamps created_by, the agent and closed_by Self as them", async () => {
    const res = await run(() => createLead(req(newLead(credited))));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    const lead = db.tables.leads.find((l) => l.business_name === "Jumbo's Pizza");
    expect(lead).toMatchObject({ created_by: credited, agent_id: credited, closed_by: credited });
    expect(state.notified).toEqual([expect.objectContaining({ actorId: credited })]);
    expect(state.enqueuedBy).toEqual([credited]);
    expect(db.tables.lead_status_events).toEqual([expect.objectContaining({ to_status: "Closed", changed_by: credited })]);
  });

  it("activity_log.user_id stays the session user", async () => {
    await run(() => createLead(req(newLead(credited))));
    expect(db.tables.activity_log).toEqual([expect.objectContaining({ action: "lead.created", user_id: SESSION })]);
  });

  it("lead PATCH takes closed_by Self, and credits the status change to them", async () => {
    const res = await run(() => updateLead(req({ status: "Long Term", closed_by: credited }, "PATCH"), params(LEAD)));
    expect(res.status).toBe(200);
    expect(db.tables.leads[0]).toMatchObject({ status: "Long Term", closed_by: credited });
    expect(db.tables.lead_status_events).toEqual([expect.objectContaining({ changed_by: credited })]);
    expect(db.tables.activity_log[0]).toMatchObject({ user_id: SESSION });
  });

  it("follow-up POST records the call under them", async () => {
    const res = await run(() => logFollowUp(req({ fu_status: "No Pickup", next_follow_up_time: tomorrow() }), params(LEAD)));
    expect(res.status).toBe(201);
    expect(db.tables.lead_follow_ups).toEqual([expect.objectContaining({ lead_id: LEAD, user_id: credited })]);
    expect(db.tables.activity_log[0]).toMatchObject({ user_id: SESSION });
  });

  it("pre-lead POST makes them the agent", async () => {
    const res = await run(() => createPreLead(req({ business_name: "New Biz", phone_number: "(252) 401-9999", lead_category: "Strong Lead", status: "Next follow up" })));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(db.tables.pre_leads).toEqual([expect.objectContaining({ agent_id: credited, last_updated_by: credited })]);
  });

  it("ticket POST stamps created_by as them", async () => {
    const form = new FormData();
    form.set("payload", JSON.stringify({ category: "Changes", signature: "Agent", items: ["Make the logo bigger"] }));
    const res = await run(() => createTicket(new Request("http://x", { method: "POST", body: form }), params(LEAD)));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(db.tables.lead_tickets).toEqual([expect.objectContaining({ created_by: credited })]);
    expect(state.notified).toEqual([expect.objectContaining({ actorId: credited })]);
  });

  it("resolving a ticket is credited to them", async () => {
    db.tables.lead_tickets.push({ id: "t-1", lead_id: LEAD, status: "In Progress", category: "Changes", assigned_to: SESSION, created_by: SESSION });
    state.perms.add("tickets.view_all");
    const res = await run(() => ticketAction(req({ action: "resolve", resolution_note: "Done" }, "PATCH"), params("t-1")));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect(db.tables.lead_tickets[0]).toMatchObject({ status: "Resolved", resolved_by: credited });
  });

  it("contract POST uses their display name as agent_name, and created_by", async () => {
    await run(() => createContract(req({ lead_id: LEAD, mailbox_id: MAILBOX, template_key: "standard" }))).catch(() => null);
    expect(db.tables.contracts).toEqual([expect.objectContaining({ created_by: credited, agent_name: name })]);
  });
});
