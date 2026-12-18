// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ActionContext } from "@/lib/assistant/actions/types";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/**
 * SED AI's action framework when Claude (the MCP account) uses it for someone:
 * the person is who the lead, the tags and the mailbox belong to, and SED AI's
 * own switches don't apply. Everything here is inert for SED AI itself.
 */

const posted: { body: Record<string, unknown> }[] = [];
const capture = (status: number, body: unknown) =>
  vi.fn(async (req: Request) => {
    posted.push({ body: await req.json().catch(() => ({})) });
    return Response.json(body, { status });
  });
vi.mock("@/app/api/leads/route", () => ({ POST: capture(201, { id: "00000000-0000-4000-8000-0000000000aa" }) }));
vi.mock("@/app/api/leads/bulk/route", () => ({ POST: capture(200, { ok: true, updated: 1 }) }));
vi.mock("@/lib/email-verify", () => ({
  getDomainDns: vi.fn(async (domain: string) => ({ domain, status: "ok", hasMx: true, nullMx: false, hasAddr: true, checkedAt: "" })),
  parseEmail: (e: string) => ({ domain: e.split("@")[1] ?? "" }),
  suggestEmail: () => null,
}));

const run = await import("@/lib/assistant/actions/run");
const { clearActionSettingsCache } = await import("@/lib/assistant/actions/store");
const { getActionDef } = await import("@/lib/assistant/actions/registry");
const { askerOf } = await import("@/lib/assistant/actions/helpers");
const { resolveRef } = await import("@/lib/assistant/actions/refs");

const LEAD = "00000000-0000-4000-8000-000000000001";
const PERMS = ["leads.create", "leads.assign", "leads.view", "leads.view_all", "leads.edit", "leads.tags.manage", "leads.delete", "contracts.send", "leads.status_change"];
let mem: MemoryDb;

/** SED AI: the person themselves. */
const sam = (over: Partial<ActionContext> = {}): ActionContext => ({
  userId: "sam", displayName: "Sam", perms: new Set(PERMS), db: mem.client, admin: mem.client, timezone: "America/Los_Angeles", now: new Date(), isAdmin: false, ...over,
});
/** The MCP: Claude's account, working for Sam. */
const claude = (over: Partial<ActionContext> = {}): ActionContext => sam({ userId: "claude", displayName: "Claude (MCP)", isAdmin: true, ownerId: "sam", onBehalfOf: "sam", ...over });

const complete = {
  business_name: "Jumbo's Pizza", category: "Pizza Restaurant", business_phone: "252-401-2775", business_email: "owner@jumbos.com", site_type: "Custom Website",
  platform: "Google", business_profile_link: "https://maps.app.goo.gl/abc", has_service_areas: "no", services: "Pizza, Catering", client_experience: 12,
  specify_pages: ["Home"], color_scheme: "#1e40af, #ffffff", follow_up_time: new Date(Date.now() + 2 * 86_400_000).toISOString(), price_quoted: "$500",
  comments: "Wants a site.", rating: 8, fresh_or_followup: "Fresh",
};
const base = { conversationId: null, turnId: null, callId: null, source: "mcp" as const };
const prepare = (ctx: ActionContext, key: string, fields: Record<string, unknown>, ignoreActionSettings?: boolean) =>
  run.prepareAction({ ...base, key, fields, ctx, ...(ignoreActionSettings ? { ignoreActionSettings } : {}) });
async function proposed(ctx: ActionContext, key: string, fields: Record<string, unknown>, ignore?: boolean) {
  const out = await prepare(ctx, key, fields, ignore);
  if (out.kind !== "proposed") throw new Error(`expected a proposal, got ${JSON.stringify(out)}`);
  return mem.tables.assistant_actions.find((a) => a.id === out.card.id)!;
}

beforeEach(() => {
  posted.length = 0;
  clearActionSettingsCache();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("ok", { status: 200 })));
  mem = memorySupabase(
    {
      leads: [{ id: LEAD, business_name: "Old Town Plumbing", business_phone: "(512) 555-0100", business_email: "info@oldtown.com", agent_id: "ali", status: "Ready", deleted_at: null, price_quoted: 400 }],
      profiles: [
        { id: "sam", display_name: "Sam Khan", email: "sam@x.com", is_active: true },
        { id: "claude", display_name: "Claude (MCP)", email: "c@x.com", is_active: true, is_system: true },
      ],
      departments: [{ id: "d-closing", slug: "closing" }],
      department_members: [],
      lead_tags: [{ id: "tag-vip", name: "VIP", owner_id: "sam" }],
      lead_tag_links: [],
      assistant_action_settings: [],
      company_mailboxes: [
        { id: "box-claude", user_id: "claude", email_address: "claude@sed.test", address: "claude@sed.test", status: "verified", created_at: "2026-01-01T00:00:00Z" },
        { id: "box-sam", user_id: "sam", email_address: "sam@sed.test", address: "sam@sed.test", status: "verified", created_at: "2026-02-01T00:00:00Z" },
      ],
      activity_log: [],
    },
    {
      assistant_actions: () => ({
        status: "proposed", approver_id: null, approval_note: null, decided_at: null, reported_at: null, result: null, error: null, undo_until: null, executed_at: null, on_behalf_of: null,
      }),
    },
  );
});

describe("who an action is for", () => {
  it("askerOf is the person Claude works for, else the actor — never an approval's requester", () => {
    expect(askerOf(sam())).toBe("sam");
    expect(askerOf(claude())).toBe("sam");
    expect(askerOf(sam({ userId: "approver", ownerId: "requester" }))).toBe("approver");
  });

  it("prepareAction stores on_behalf_of, and leaves it empty for SED AI", async () => {
    expect(await proposed(claude(), "lead.create", complete)).toMatchObject({ user_id: "claude", on_behalf_of: "sam", source: "mcp" });
    expect((await proposed(sam(), "lead.create", complete)).on_behalf_of).toBeNull();
  });

  it("lead.create defaults agent and closed_by to the person", async () => {
    const row = await proposed(claude(), "lead.create", complete);
    expect(row.input).toMatchObject({ agent: "sam", closed_by: "sam" });
    await run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app" });
    expect(posted[0].body).toMatchObject({ agent_id: "sam", closed_by: "sam" });
    expect((await proposed(sam(), "lead.create", complete)).input).toMatchObject({ agent: "sam", closed_by: "sam" });
  });

  it("“me” is the person", async () => {
    expect(await resolveRef("user", "me", claude())).toMatchObject({ ok: true, hit: { id: "sam" } });
  });

  it("contract.draft defaults the mailbox to the person's own verified mailbox", async () => {
    const def = getActionDef("contract.draft")!;
    const forSam = await def.check!({ lead: LEAD }, claude());
    expect((forSam as { values: Record<string, unknown> }).values).toMatchObject({ mailbox: "sam@sed.test", __mailbox_id: "box-sam" });
  });

  it("a bulk tag uses the person's tags", async () => {
    const row = await proposed(claude(), "lead.bulk", { operation: "Add tags", tags: ["VIP"], leads: [LEAD] });
    const card = await run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app" });
    expect(card.status).toBe("done");
    expect(posted[0].body).toEqual({ ids: [LEAD], action: "tag", value: "tag-vip" });
  });
});

describe("undo", () => {
  async function createdLead(ctx: ActionContext, createdBy: string) {
    const row = await proposed(ctx, "lead.create", complete);
    await run.confirmAction({ id: row.id as string, ctx, origin: "https://app" });
    mem.tables.leads.push({ id: "00000000-0000-4000-8000-0000000000aa", business_name: "Jumbo's Pizza", created_by: createdBy, deleted_at: null });
    return row.id as string;
  }
  const lead = () => mem.tables.leads.find((l) => l.id === "00000000-0000-4000-8000-0000000000aa")!;

  it("takes back a lead Claude created for the person", async () => {
    const id = await createdLead(claude(), "sam");
    expect((await run.undoAction(id, claude())).status).toBe("undone");
    expect(lead().deleted_at).toBeTruthy();
  });

  it("still refuses a lead someone else created", async () => {
    const id = await createdLead(claude(), "ali");
    expect((await run.undoAction(id, claude())).error).toMatch(/creator/);
    expect(lead().deleted_at).toBeNull();
  });

  it("works as before for SED AI", async () => {
    const id = await createdLead(sam(), "sam");
    expect((await run.undoAction(id, sam())).status).toBe("undone");
  });
});

describe("ignoreActionSettings", () => {
  it("proposes an admin-disabled action; without it the outcome is disabled", async () => {
    mem.tables.assistant_action_settings.push({ action_key: "lead.create", enabled: false, require_approval: false, auto_run: true });
    expect((await prepare(sam(), "lead.create", complete)).kind).toBe("disabled");
    const row = await proposed(claude(), "lead.create", complete, true);
    await expect(run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app" })).rejects.toThrow(/switched off/);
    const card = await run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app", ignoreActionSettings: true });
    expect(card.status).toBe("done");
  });

  it("confirms a require_approval action without an approver", async () => {
    mem.tables.assistant_action_settings.push({ action_key: "lead.create", enabled: true, require_approval: true, auto_run: true });
    const row = await proposed(claude(), "lead.create", complete, true);
    expect((row.card as { approval: unknown }).approval).toBeNull();
    await expect(run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app" })).rejects.toThrow(/approv/);
    expect((await run.confirmAction({ id: row.id as string, ctx: claude(), origin: "https://app", ignoreActionSettings: true })).status).toBe("done");
  });

  it("never lifts the account's own limits", async () => {
    const ctx = claude({ perms: new Set() });
    const row = await proposed(ctx, "lead.create", { ...complete }, true);
    await expect(run.confirmAction({ id: row.id as string, ctx, origin: "https://app", ignoreActionSettings: true })).rejects.toThrow(/Create Lead/);
  });

  it("describeAction leaves out the approval note", async () => {
    mem.tables.assistant_action_settings.push({ action_key: "lead.create", enabled: true, require_approval: true, auto_run: true });
    expect(await run.describeAction("lead.create", claude())).toHaveProperty("needs_approval");
    expect(await run.describeAction("lead.create", claude(), { ignoreActionSettings: true })).not.toHaveProperty("needs_approval");
  });
});
