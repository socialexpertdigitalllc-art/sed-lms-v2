// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * POST /api/domains/vps/link — Domains → On the VPS. What it lets through:
 * domains.manage only; DNS SED doesn't run must already send the domain and
 * its www to the VPS; one website per domain; "publish" copies the lead's
 * staging site onto the VPS (go-live, forced to the VPS), "record" links a
 * site already on the domain's VPS site without copying anything.
 */

const LEAD = "11111111-2222-3333-4444-555555555555";
const OTHER = "99999999-2222-3333-4444-555555555555";

const state = vi.hoisted(() => ({
  canManage: true,
  inserts: [] as { table: string; row: Record<string, unknown> }[],
  lead: { id: "", business_name: "Built To Build Remodeling" } as { id: string; business_name: string } | null,
}));

const linking = vi.hoisted(() => ({
  dnsHostOf: vi.fn(async () => ({ managedBy: null as "cloudflare" | "hostinger" | null, nameservers: ["ns01.squarespacedns.com"], provider: "Squarespace" })),
  readVpsDns: vi.fn(async () => ({ records: [], remove: [], ready: true })),
  leadsByDomain: vi.fn(async () => new Map<string, { id: string; business_name: string }[]>()),
}));
const vps = vi.hoisted(() => ({
  vpsConfigured: vi.fn(() => true),
  findVpsSite: vi.fn(async (): Promise<unknown> => null),
  ensureVpsSsl: vi.fn(async () => ({ status: "active" as const })),
}));
const golive = vi.hoisted(() => ({
  findOrTrackStaging: vi.fn(async (): Promise<{ id: string; url: string } | null> => ({ id: "dep1", url: "https://built-to-build-remodeling.dmviral.com" })),
  goLiveOnDomain: vi.fn(async () => ({
    ok: true as const,
    url: "https://builttobuildremodeling.com",
    provisioning: false,
    subdomainDeleted: true,
    settled: true,
    hostingCreated: true,
    snapshot: null,
    snapshotError: null,
    ssl: "active",
    hosting: "vps" as const,
    dns: "already points at the VPS",
  })),
  recordSiteOnDomain: vi.fn(async () => {}),
}));
const point = vi.hoisted(() => ({ pointDomainAtVps: vi.fn(async (): Promise<unknown> => ({ ok: true, via: "cloudflare", changes: 2 })) }));

vi.mock("@/lib/domains/guard", () => ({
  requireDomains: vi.fn(async () => {
    if (!state.canManage) return { error: 403 };
    const admin = {
      from: (table: string) => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: state.lead }) }) }),
        insert: async (row: Record<string, unknown>) => {
          state.inserts.push({ table, row });
          return { error: null };
        },
      }),
    };
    return { userId: "u1", admin, canManage: true, canPurchase: false, perms: new Set() };
  }),
  domainsAuthError: (s: number) => Response.json({ error: "no" }, { status: s }),
}));
vi.mock("@/lib/vps/linking", async (orig) => ({ ...(await orig<object>()), ...linking }));
vi.mock("@/lib/vps/client", async (orig) => ({ ...(await orig<object>()), ...vps }));
vi.mock("@/lib/vps/dns", () => point);
vi.mock("@/lib/site-studio/deploy/golive", () => golive);
vi.mock("@/lib/template-engine/directadmin", async (orig) => ({ ...(await orig<object>()), daConfigured: () => true }));

import { POST } from "@/app/api/domains/vps/link/route";

const post = (body: unknown) =>
  POST(new Request("http://x/api/domains/vps/link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));
const staticSite = { domain: "builttobuildremodeling.com", type: "static", application: "Static", user: "b", root: "/home/b/htdocs/x", ssl: { type: "none", expires_at: null } };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DA_DOMAIN = "dmviral.com";
  state.canManage = true;
  state.inserts = [];
  state.lead = { id: LEAD, business_name: "Built To Build Remodeling" };
  linking.dnsHostOf.mockResolvedValue({ managedBy: null, nameservers: ["ns01.squarespacedns.com"], provider: "Squarespace" });
  linking.readVpsDns.mockResolvedValue({ records: [], remove: [], ready: true });
  linking.leadsByDomain.mockResolvedValue(new Map());
  vps.findVpsSite.mockResolvedValue(null);
});

describe("POST /api/domains/vps/link", () => {
  it("needs domains.manage, a real client domain and a lead", async () => {
    state.canManage = false;
    expect((await post({ domain: "builttobuildremodeling.com", leadId: LEAD })).status).toBe(403);
    state.canManage = true;
    expect((await post({ domain: "client.dmviral.com", leadId: LEAD })).status).toBe(422);
    expect((await post({ domain: "builttobuildremodeling.com", leadId: "nope" })).status).toBe(422);
    state.lead = null;
    expect((await post({ domain: "builttobuildremodeling.com", leadId: LEAD })).status).toBe(404);
    expect(golive.goLiveOnDomain).not.toHaveBeenCalled();
  });

  it("DNS at Squarespace not pointed yet: refused with the records to add — nothing copied", async () => {
    linking.readVpsDns.mockResolvedValue({
      records: [
        { type: "A", host: "@", value: "162.35.104.34", ok: false, current: [] },
        { type: "CNAME", host: "www", value: "builttobuildremodeling.com", ok: false, current: [] },
      ],
      remove: [],
      ready: false,
    } as never);
    const res = await post({ domain: "https://www.BuiltToBuildRemodeling.com/", leadId: LEAD });
    expect(res.status).toBe(422);
    const j = await res.json();
    expect(j.error).toContain("at Squarespace");
    expect(j.error).toContain("A @ → 162.35.104.34");
    expect(j.error).toContain("CNAME www → builttobuildremodeling.com");
    expect(golive.findOrTrackStaging).not.toHaveBeenCalled();
    expect(golive.goLiveOnDomain).not.toHaveBeenCalled();
  });

  it("a domain that is already another lead's website is refused", async () => {
    linking.leadsByDomain.mockResolvedValue(new Map([["builttobuildremodeling.com", [{ id: OTHER, business_name: "Someone Else" }]]]));
    const res = await post({ domain: "builttobuildremodeling.com", leadId: LEAD });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("Someone Else");
  });

  it("publish: the lead's staging site goes live on the domain, on the VPS", async () => {
    const res = await post({ domain: "builttobuildremodeling.com", leadId: LEAD });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ mode: "publish", url: "https://builttobuildremodeling.com", hosting: "vps", subdomainDeleted: true });
    expect(golive.goLiveOnDomain).toHaveBeenCalledWith(
      expect.objectContaining({ deploymentId: "dep1", domain: "builttobuildremodeling.com", leadId: LEAD, actorId: "u1", hosting: "vps" }),
    );
    expect(state.inserts).toEqual([
      expect.objectContaining({ table: "activity_log", row: expect.objectContaining({ action: "domain.vps_linked", entity_id: LEAD }) }),
    ]);
  });

  it("publish with no staging site: points at linking what's already on the domain instead", async () => {
    golive.findOrTrackStaging.mockResolvedValueOnce(null);
    const res = await post({ domain: "builttobuildremodeling.com", leadId: LEAD });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("already on the domain");
    expect(golive.goLiveOnDomain).not.toHaveBeenCalled();
  });

  it("a go-live failure is passed on with its status", async () => {
    golive.goLiveOnDomain.mockResolvedValueOnce({ ok: false, status: 502, error: "Could not write the site" } as never);
    const res = await post({ domain: "builttobuildremodeling.com", leadId: LEAD });
    expect(res.status).toBe(502);
    expect((await res.json()).error).toBe("Could not write the site");
    expect(state.inserts).toEqual([]);
  });

  it("record: only a domain already on the VPS; nothing copied, the link is recorded and SSL asked for", async () => {
    expect((await post({ domain: "builttobuildremodeling.com", leadId: LEAD, mode: "record" })).status).toBe(422);
    expect(golive.recordSiteOnDomain).not.toHaveBeenCalled();

    vps.findVpsSite.mockResolvedValue(staticSite);
    const res = await post({ domain: "builttobuildremodeling.com", leadId: LEAD, mode: "record" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ mode: "record", url: "https://builttobuildremodeling.com", ssl: "active" });
    expect(golive.recordSiteOnDomain).toHaveBeenCalledWith(
      expect.objectContaining({ leadId: LEAD, domain: "builttobuildremodeling.com", how: "marked_by_hand" }),
    );
    expect(vps.ensureVpsSsl).toHaveBeenCalledWith("builttobuildremodeling.com", 30);
    expect(golive.goLiveOnDomain).not.toHaveBeenCalled();
  });

  it("record on DNS SED runs: pointed at the VPS first — and not recorded if that fails", async () => {
    linking.dnsHostOf.mockResolvedValue({ managedBy: "cloudflare", nameservers: ["ada.ns.cloudflare.com"], provider: "Cloudflare" });
    vps.findVpsSite.mockResolvedValue(staticSite);
    point.pointDomainAtVps.mockResolvedValueOnce({ ok: false, message: "the Cloudflare DNS zone could not be read" });
    const failed = await post({ domain: "builttobuildremodeling.com", leadId: LEAD, mode: "record" });
    expect(failed.status).toBe(502);
    expect(golive.recordSiteOnDomain).not.toHaveBeenCalled();

    const ok = await post({ domain: "builttobuildremodeling.com", leadId: LEAD, mode: "record" });
    expect(ok.status).toBe(200);
    expect(linking.readVpsDns).not.toHaveBeenCalled(); // our DNS is written, not waited for
    expect(golive.recordSiteOnDomain).toHaveBeenCalledOnce();
  });
});
