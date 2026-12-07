// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { runStep, type PipelineDeps, type VpsDeps } from "@/lib/domains/pipeline";
import type { ClientDomainRow } from "@/lib/domains/types";
import type { VpsSite } from "@/lib/vps/client";

/**
 * The domain pipeline with the CloudPanel VPS configured: a new domain's
 * hosting is made on the VPS, its DNS (either registrar) is pointed at the VPS
 * and Let's Encrypt issues its certificate there. A domain Hostinger already
 * hosts keeps every step on Hostinger, exactly as before (domainsPipeline.test.ts
 * covers those steps with no VPS at all).
 */

function row(over: Partial<ClientDomainRow> = {}): ClientDomainRow {
  return {
    id: "d1",
    domain: "acme.com",
    registrar: "cloudflare",
    origin: "purchased",
    lead_id: "lead-1",
    status: "setting_up",
    step: null,
    steps: {},
    last_error: null,
    next_run_at: null,
    claim_id: null,
    claimed_at: null,
    attempts: 0,
    cf_zone_id: "z1",
    hosting_username: null,
    hostinger_order_id: null,
    hostinger_subscription_id: null,
    registration_cost_cents: 1046,
    renewal_cost_cents: 1046,
    currency: "USD",
    auto_renew: true,
    expires_at: null,
    purchased_by: "user-1",
    purchased_at: null,
    created_by: "user-1",
    created_at: "2026-12-08T00:00:00Z",
    updated_at: "2026-12-08T00:00:00Z",
    registrar_status: "active", registered_at: null, next_billing_at: null, synced_at: null, details: {}, health_state: null, health: {}, health_checked_at: null,
    ...over,
  };
}

const SITE: VpsSite = {
  domain: "acme.com",
  type: "static",
  application: "Static",
  user: "acme",
  root: "/home/acme/htdocs/acme.com",
  ssl: { type: "self-signed", expires_at: null },
};

function vpsDeps(over: Partial<VpsDeps> = {}): VpsDeps {
  return {
    find: vi.fn(async () => null),
    isTarget: () => true,
    onHostinger: vi.fn(async () => false),
    ensureSite: vi.fn(async () => ({ ok: true as const, site: SITE, created: true })),
    ensureSsl: vi.fn(async () => ({ status: "active" as const })),
    pointDns: vi.fn(async () => ({ ok: true as const, via: "cloudflare" as const, changes: 2 })),
    ip: () => "162.35.104.34",
    ...over,
  };
}

function deps(vps: VpsDeps): PipelineDeps {
  const hostinger = {
    getWebsite: vi.fn(async () => null),
    ensureWebsite: vi.fn(async () => ({ ok: false as const, message: "must not be called" })),
    verifyDomainOwnership: vi.fn(async () => ({ accessible: true, txt: null })),
    ensureSsl: vi.fn(async () => "active"),
    isStaticWebsite: () => true,
    websiteTypeLabel: () => "static",
    getHostingerPortfolioDomain: vi.fn(async () => null),
    completeHostingerDomainSetup: vi.fn(async () => ({ ok: true })),
    enableHostingerAutoRenew: vi.fn(async () => ({ ok: true })),
  } as unknown as PipelineDeps["hostinger"];
  return {
    admin: {} as PipelineDeps["admin"],
    cf: {
      getRegistrationStatus: vi.fn(async () => null),
      getRegistration: vi.fn(async () => null),
      setAutoRenew: vi.fn(async () => ({ ok: true })),
      findZone: vi.fn(async () => null),
      createZone: vi.fn(async () => ({ ok: false as const, message: "no" })),
      listDnsRecords: vi.fn(async () => []),
      createDnsRecord: vi.fn(async () => ({ ok: true })),
      updateDnsRecord: vi.fn(async () => ({ ok: true })),
      deleteDnsRecord: vi.fn(async () => ({ ok: true })),
    },
    hostinger,
    goLive: vi.fn() as unknown as PipelineDeps["goLive"],
    findStaging: vi.fn() as unknown as PipelineDeps["findStaging"],
    siteOnDomain: vi.fn(async () => false),
    recordLive: vi.fn() as unknown as PipelineDeps["recordLive"],
    probeVhost: vi.fn(async () => true),
    resolvesTo: vi.fn(async () => ["1.2.3.4"]),
    vps,
  };
}

describe("hosting step", () => {
  it("a new domain is made a static site on the VPS — Hostinger isn't set up", async () => {
    const v = vpsDeps();
    const d = deps(v);
    expect(await runStep(row(), "hosting", d)).toMatchObject({ kind: "done", detail: "Hosting created on the VPS" });
    expect(v.ensureSite).toHaveBeenCalledWith("acme.com");
    expect(d.hostinger.ensureWebsite).not.toHaveBeenCalled();
  });

  it("a domain already on the VPS is ready; a WordPress one there is never overwritten", async () => {
    expect(await runStep(row(), "hosting", deps(vpsDeps({ find: vi.fn(async () => SITE) })))).toMatchObject({ kind: "done", detail: "Hosting ready on the VPS" });
    const wp = { ...SITE, type: "php", application: "WordPress" };
    expect(await runStep(row(), "hosting", deps(vpsDeps({ find: vi.fn(async () => wp) })))).toMatchObject({
      kind: "fail",
      detail: expect.stringContaining("WordPress"),
    });
  });

  it("a domain Hostinger already hosts stays on Hostinger", async () => {
    const v = vpsDeps({ onHostinger: vi.fn(async () => true) });
    const d = deps(v);
    vi.mocked(d.hostinger.ensureWebsite).mockResolvedValue({
      ok: true,
      created: false,
      website: { domain: "acme.com", username: "u447231526", root_directory: "/x", vhost_type: "addon", order_id: 1, is_enabled: true },
    });
    expect(await runStep(row({ registrar: "hostinger" }), "hosting", d)).toMatchObject({ kind: "done", detail: "Hosting ready on Hostinger" });
    expect(v.ensureSite).not.toHaveBeenCalled();
  });

  it("the VPS or Hostinger unreachable is a wait, never a wrong guess", async () => {
    expect(await runStep(row(), "hosting", deps(vpsDeps({ find: vi.fn(async () => "error" as const) })))).toMatchObject({ kind: "wait" });
    expect(await runStep(row(), "hosting", deps(vpsDeps({ onHostinger: vi.fn(async () => null) })))).toMatchObject({ kind: "wait" });
  });
});

describe("dns step", () => {
  it("points a VPS site's DNS at the VPS for either registrar", async () => {
    for (const registrar of ["cloudflare", "hostinger"] as const) {
      const v = vpsDeps({ find: vi.fn(async () => SITE) });
      const d = deps(v);
      expect(await runStep(row({ registrar }), "dns", d)).toMatchObject({ kind: "done", detail: expect.stringContaining("the VPS (162.35.104.34)") });
      expect(v.pointDns).toHaveBeenCalledWith("acme.com");
      expect(d.cf.listDnsRecords).not.toHaveBeenCalled();
    }
  });

  it("DNS SED doesn't manage fails with what to do by hand", async () => {
    const v = vpsDeps({
      find: vi.fn(async () => SITE),
      pointDns: vi.fn(async () => ({ ok: false as const, manual: true, message: "point its A record at 162.35.104.34 by hand" })),
    });
    expect(await runStep(row(), "dns", deps(v))).toMatchObject({ kind: "fail", detail: expect.stringContaining("by hand") });
  });
});

describe("ssl step", () => {
  it("waits for DNS, retries a failure slowly, and is done once Let's Encrypt issued it", async () => {
    const at = (status: "active" | "waiting_for_dns" | "failed") =>
      runStep(row(), "ssl", deps(vpsDeps({ find: vi.fn(async () => SITE), ensureSsl: vi.fn(async () => ({ status, message: "challenge failed" })) })));
    expect(await at("waiting_for_dns")).toMatchObject({ kind: "wait", retryInMs: 60_000 });
    expect(await at("failed")).toMatchObject({ kind: "wait", retryInMs: 600_000, detail: expect.stringContaining("challenge failed") });
    expect(await at("active")).toMatchObject({ kind: "done" });
  });
});
