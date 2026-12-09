// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { runStep, SSL_DNS_WAIT_S, SSL_GRACE_MS, type PipelineDeps, type VpsDeps } from "@/lib/domains/pipeline";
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
    // an imported domain may already be on Hostinger: it must be asked
    expect(await runStep(row({ origin: "imported" }), "hosting", deps(vpsDeps({ onHostinger: vi.fn(async () => null) })))).toMatchObject({ kind: "wait" });
  });

  // a domain bought seconds ago on Cloudflare can't be on Hostinger: going
  // live on a call never waits on Hostinger's (slow, sometimes down) API
  it("a domain just bought on Cloudflare goes to the VPS without asking Hostinger", async () => {
    const v = vpsDeps({ onHostinger: vi.fn(async () => null) });
    expect(await runStep(row(), "hosting", deps(v))).toMatchObject({ kind: "done", detail: "Hosting created on the VPS" });
    expect(v.onHostinger).not.toHaveBeenCalled();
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
  const ago = (ms: number) => ({ dns: { state: "done" as const, at: new Date(Date.now() - ms).toISOString() } });
  const ssl = (result: Awaited<ReturnType<VpsDeps["ensureSsl"]>>, steps = ago(10_000)) => {
    const v = vpsDeps({ find: vi.fn(async () => SITE), ensureSsl: vi.fn(async () => result) });
    return { v, out: runStep(row({ steps }), "ssl", deps(v)) };
  };

  it("asks the VPS to watch for the fresh DNS, and is done once Let's Encrypt issued it", async () => {
    const { v, out } = ssl({ status: "active" });
    expect(await out).toMatchObject({ kind: "done", detail: expect.stringContaining("Let's Encrypt") });
    expect(v.ensureSsl).toHaveBeenCalledWith("acme.com", SSL_DNS_WAIT_S);
  });

  it("looks again within seconds while the DNS spreads; a refusal waits as long as the VPS backs off", async () => {
    expect(await ssl({ status: "waiting_for_dns" }).out).toMatchObject({ kind: "wait", retryInMs: 10_000 });
    expect(await ssl(null).out).toMatchObject({ kind: "wait", retryInMs: 15_000 });
    expect(await ssl({ status: "failed", message: "challenge failed", retryInS: 300 }).out).toMatchObject({
      kind: "wait",
      retryInMs: 300_000,
      detail: expect.stringContaining("challenge failed"),
    });
    expect(await ssl({ status: "failed" }).out).toMatchObject({ kind: "wait", retryInMs: 120_000 });
  });

  // 2026-12-09, reliableadjustersllc.com + ahomeformellc.com: the VPS's own
  // resolver cached "no such domain" and the site sat behind SSL for 12+ minutes
  it("HTTPS never holds the site back past the grace period — the VPS adds the certificate by itself", async () => {
    for (const result of [{ status: "waiting_for_dns" as const }, { status: "failed" as const, retryInS: 900 }, null]) {
      expect(await ssl(result, ago(SSL_GRACE_MS + 1000)).out).toMatchObject({ kind: "done", detail: expect.stringContaining("goes live now") });
    }
  });
});

describe("site step on the VPS", () => {
  function siteDeps(v: VpsDeps, websiteLink: string | null = null): PipelineDeps {
    const d = deps(v);
    d.admin = {
      from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { website_link: websiteLink }, error: null }) }) }) }),
    } as unknown as PipelineDeps["admin"];
    d.findStaging = vi.fn(async () => ({ id: "dep-1", url: "https://acme.dmviral.com" })) as unknown as PipelineDeps["findStaging"];
    d.goLive = vi.fn(async () => ({ ok: true, url: "https://acme.com", settled: true, hosting: "vps" })) as unknown as PipelineDeps["goLive"];
    return d;
  }

  it("is live once the homepage loads on the VPS", async () => {
    const v = vpsDeps({ find: vi.fn(async () => SITE), homepage: vi.fn(async () => 200) });
    expect(await runStep(row(), "site", siteDeps(v))).toMatchObject({ kind: "live", detail: expect.stringContaining("on the VPS") });
    expect(v.homepage).toHaveBeenCalledWith("acme.com");
  });

  // files that landed one folder down answered 403 while the board said "Live"
  it("files copied but the homepage doesn't load: looks again shortly instead of claiming live", async () => {
    for (const status of [403, 404, 502, null]) {
      const v = vpsDeps({ find: vi.fn(async () => SITE), homepage: vi.fn(async () => status) });
      expect(await runStep(row(), "site", siteDeps(v))).toMatchObject({ kind: "wait", retryInMs: 10_000 });
    }
  });

  it("the next look (the lead already links the domain) is live only once the homepage loads", async () => {
    const broken = vpsDeps({ find: vi.fn(async () => SITE), homepage: vi.fn(async () => 403) });
    const d1 = siteDeps(broken, "https://acme.com");
    expect(await runStep(row(), "site", d1)).toMatchObject({ kind: "wait", detail: expect.stringContaining("403") });
    expect(d1.goLive).not.toHaveBeenCalled();
    const fixed = vpsDeps({ find: vi.fn(async () => SITE), homepage: vi.fn(async () => 200) });
    expect(await runStep(row(), "site", siteDeps(fixed, "https://www.acme.com"))).toMatchObject({ kind: "live" });
  });
});
