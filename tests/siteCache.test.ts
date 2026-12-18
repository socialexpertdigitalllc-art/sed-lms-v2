// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * Clearing Cloudflare's copy of one website. 2026-12-09: AI Developer changes
 * "never showed" on staging (witz-roofing.dmviral.com) — the HTML was new but
 * Cloudflare kept serving the 7-day-cached style.css/script.js; a shuffle to a
 * new address (an empty cache) was the only thing that showed the change.
 */

const cf = vi.hoisted(() => ({
  configured: true,
  zones: new Map<string, { id: string; name: string; status: string }>(),
  findZoneError: false,
  hostsOk: true,
  urlsOk: true,
  allOk: true,
  findZone: vi.fn(),
  purgeCacheByHosts: vi.fn(),
  purgeCacheByUrls: vi.fn(),
  purgeZoneCache: vi.fn(),
}));

vi.mock("@/lib/cloudflare/client", () => ({
  cloudflareConfigured: () => cf.configured,
  findZone: cf.findZone,
  purgeCacheByHosts: cf.purgeCacheByHosts,
  purgeCacheByUrls: cf.purgeCacheByUrls,
  purgeZoneCache: cf.purgeZoneCache,
}));

import { clearSiteCache, forgetZoneLookups, zoneForHost } from "@/lib/cloudflare/siteCache";

beforeEach(() => {
  forgetZoneLookups();
  cf.configured = true;
  cf.findZoneError = false;
  cf.hostsOk = cf.urlsOk = cf.allOk = true;
  cf.zones = new Map([
    ["dmviral.com", { id: "zone-staging", name: "dmviral.com", status: "active" }],
    ["client.com", { id: "zone-client", name: "client.com", status: "active" }],
  ]);
  cf.findZone.mockReset().mockImplementation(async (name: string) => (cf.findZoneError ? "error" : (cf.zones.get(name) ?? null)));
  cf.purgeCacheByHosts.mockReset().mockImplementation(async () => (cf.hostsOk ? { ok: true } : { ok: false, message: "rate limited (1015)" }));
  cf.purgeCacheByUrls.mockReset().mockImplementation(async () => (cf.urlsOk ? { ok: true } : { ok: false, message: "no" }));
  cf.purgeZoneCache.mockReset().mockImplementation(async () => (cf.allOk ? { ok: true } : { ok: false, message: "Authentication error (10000)" }));
});

describe("zoneForHost", () => {
  it("finds a staging site's zone through its parent domain, and remembers it", async () => {
    expect(await zoneForHost("witz-roofing.dmviral.com")).toEqual({ id: "zone-staging", name: "dmviral.com" });
    expect(cf.findZone.mock.calls.map((c) => c[0])).toEqual(["witz-roofing.dmviral.com", "dmviral.com"]);
    cf.findZone.mockClear();
    expect(await zoneForHost("witz-roofing.dmviral.com")).toEqual({ id: "zone-staging", name: "dmviral.com" });
    expect(await zoneForHost("other.dmviral.com")).toEqual({ id: "zone-staging", name: "dmviral.com" });
    expect(cf.findZone.mock.calls.map((c) => c[0])).toEqual(["other.dmviral.com"]); // the parent is remembered
  });

  it("null when no zone on the account serves it; error when Cloudflare can't be asked", async () => {
    expect(await zoneForHost("elsewhere.net")).toBeNull();
    forgetZoneLookups();
    cf.findZoneError = true;
    expect(await zoneForHost("witz-roofing.dmviral.com")).toBe("error");
  });
});

describe("clearSiteCache", () => {
  it("a staging site: clears every cached file of that one host name", async () => {
    const r = await clearSiteCache("https://witz-roofing.dmviral.com/");
    expect(r).toMatchObject({ ok: true, cleared: true });
    expect(cf.purgeCacheByHosts).toHaveBeenCalledWith("zone-staging", ["witz-roofing.dmviral.com"], expect.anything());
    expect(cf.purgeZoneCache).not.toHaveBeenCalled();
  });

  it("a client domain: the apex and www together, whichever was asked for", async () => {
    await clearSiteCache("client.com");
    expect(cf.purgeCacheByHosts).toHaveBeenLastCalledWith("zone-client", ["client.com", "www.client.com"], expect.anything());
    await clearSiteCache("www.client.com");
    expect(cf.purgeCacheByHosts).toHaveBeenLastCalledWith("zone-client", ["www.client.com", "client.com"], expect.anything());
  });

  it("refused by host name (rate limits): the written files' URLs instead, index pages with their folders", async () => {
    cf.hostsOk = false;
    const r = await clearSiteCache("witz-roofing.dmviral.com", { paths: ["index.html", "css/style.css", "about/index.html"] });
    expect(r).toMatchObject({ ok: true, cleared: true });
    expect([...cf.purgeCacheByUrls.mock.calls[0][1]].sort()).toEqual(
      [
        "https://witz-roofing.dmviral.com/index.html",
        "https://witz-roofing.dmviral.com/",
        "https://witz-roofing.dmviral.com/css/style.css",
        "https://witz-roofing.dmviral.com/about/index.html",
        "https://witz-roofing.dmviral.com/about/",
      ].sort(),
    );
    expect(cf.purgeZoneCache).not.toHaveBeenCalled();
  });

  it("refused by host name with no file list (the button): the whole zone; refused every way: not ok", async () => {
    cf.hostsOk = false;
    expect(await clearSiteCache("witz-roofing.dmviral.com")).toMatchObject({ ok: true, cleared: true });
    expect(cf.purgeZoneCache).toHaveBeenCalledWith("zone-staging", expect.anything());
    cf.urlsOk = cf.allOk = false;
    expect(await clearSiteCache("witz-roofing.dmviral.com", { paths: ["index.html"] })).toMatchObject({
      ok: false,
      cleared: false,
      message: expect.stringContaining("Authentication error"),
    });
  });

  it("nothing to clear: Cloudflare not set up, or the site isn't on it", async () => {
    cf.configured = false;
    expect(await clearSiteCache("witz-roofing.dmviral.com")).toMatchObject({ ok: true, cleared: false });
    cf.configured = true;
    expect(await clearSiteCache("elsewhere.net")).toMatchObject({ ok: true, cleared: false, message: expect.stringContaining("isn't on SED's Cloudflare") });
    expect(cf.purgeCacheByHosts).not.toHaveBeenCalled();
  });

  it("Cloudflare unreachable or a thrown error is a not-ok answer, never a throw", async () => {
    cf.findZoneError = true;
    expect(await clearSiteCache("witz-roofing.dmviral.com")).toMatchObject({ ok: false, cleared: false });
    forgetZoneLookups();
    cf.findZoneError = false;
    cf.purgeCacheByHosts.mockRejectedValueOnce(new Error("boom"));
    expect(await clearSiteCache("witz-roofing.dmviral.com")).toMatchObject({ ok: false, message: expect.stringContaining("boom") });
  });
});
