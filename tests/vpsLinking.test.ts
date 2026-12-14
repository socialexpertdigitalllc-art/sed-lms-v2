// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  apexOfLink,
  dnsHostOf,
  dnsProviderOf,
  leadsByDomain,
  mapLimit,
  missingRecords,
  readVpsDns,
  vpsDnsCheck,
} from "@/lib/vps/linking";

/**
 * Domains → On the VPS (lib/vps/linking.ts): the records a domain needs for
 * the VPS, who runs its DNS, and which lead's website it is. Public DNS,
 * Cloudflare and Hostinger are faked behind a stubbed fetch.
 */

const IP = "162.35.104.34";
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

describe("the records a domain needs", () => {
  it("ready once the domain and its www reach the VPS and nothing else", () => {
    const c = vpsDnsCheck("client.com", IP, { apex: [IP], www: [IP], apex6: [], www6: [] });
    expect(c.ready).toBe(true);
    expect(c.records).toEqual([
      { type: "A", host: "@", value: IP, ok: true, current: [IP] },
      { type: "CNAME", host: "www", value: "client.com", ok: true, current: [IP] },
    ]);
    expect(missingRecords(c)).toEqual([]);
  });

  it("a second A record (round robin to the old server) or a missing www is not ready, and says what to fix", () => {
    const c = vpsDnsCheck("client.com", IP, { apex: [IP, "198.185.159.144"], www: [] });
    expect(c.ready).toBe(false);
    expect(c.records.map((r) => r.ok)).toEqual([false, false]);
    expect(missingRecords(c)).toEqual([`A @ → ${IP} (now ${IP}, 198.185.159.144)`, "CNAME www → client.com"]);
  });

  it("an IPv6 record must go; www's AAAA that only follows its CNAME to the apex isn't listed twice", () => {
    const c = vpsDnsCheck("client.com", IP, { apex: [IP], www: [IP], apex6: ["2a02::1"], www6: ["2a02::1", "2a02::2"] });
    expect(c.ready).toBe(false);
    expect(c.remove).toEqual([
      { type: "AAAA", host: "@", value: "2a02::1" },
      { type: "AAAA", host: "www", value: "2a02::2" },
    ]);
    expect(missingRecords(c)).toEqual(["delete AAAA @ 2a02::1", "delete AAAA www 2a02::2"]);
  });

  it("a failed lookup is never taken for 'in place'", () => {
    const c = vpsDnsCheck("client.com", IP, { apex: null, www: null });
    expect(c.ready).toBe(false);
    expect(c.records.every((r) => r.current === null && !r.ok)).toBe(true);
  });
});

describe("the DNS host's name", () => {
  it("is read off the nameservers — Squarespace's even next to its NS1 servers", () => {
    expect(dnsProviderOf(["dns1.p01.nsone.net", "ns01.squarespacedns.com"])).toBe("Squarespace");
    expect(dnsProviderOf(["ns53.domaincontrol.com"])).toBe("GoDaddy");
    expect(dnsProviderOf(["dns1.registrar-servers.com"])).toBe("Namecheap");
    expect(dnsProviderOf(["ada.ns.cloudflare.com"])).toBe("Cloudflare");
    expect(dnsProviderOf(["ns1.dns-parking.com"])).toBe("Hostinger");
    expect(dnsProviderOf(["ns1.unknown-host.net"])).toBeNull();
    expect(dnsProviderOf(null)).toBeNull();
  });
});

describe("public DNS and who runs it", () => {
  type Answer = { type: number; data: string };
  let dns: Record<string, Answer[]>;
  let cfZones: string[];
  let hgZones: string[];
  let calls: string[];
  const saved: Record<string, string | undefined> = {};
  const KEYS = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "HOSTINGER_API_TOKEN", "VPS_SERVER_IP"] as const;

  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    Object.assign(process.env, { CLOUDFLARE_API_TOKEN: "cf", CLOUDFLARE_ACCOUNT_ID: "acct", HOSTINGER_API_TOKEN: "hg", VPS_SERVER_IP: IP });
    dns = {};
    cfZones = [];
    hgZones = [];
    calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input));
        if (url.hostname === "cloudflare-dns.com") {
          const name = url.searchParams.get("name") ?? "";
          const type = { A: 1, NS: 2, AAAA: 28 }[url.searchParams.get("type") ?? "A"];
          // a real answer carries the CNAME too: only the asked type may be kept
          return json(200, { Answer: [{ type: 5, data: "cname.target." }, ...(dns[name] ?? []).filter((a) => a.type === type)] });
        }
        calls.push(`${url.hostname}${url.pathname}`);
        if (url.hostname === "api.cloudflare.com") {
          const name = url.searchParams.get("name") ?? "";
          return json(200, { success: true, result: cfZones.includes(name) ? [{ id: "z", name, status: "active" }] : [] });
        }
        if (url.hostname === "developers.hostinger.com") {
          const d = decodeURIComponent(url.pathname.split("/").pop() ?? "");
          // as the real API: 200 for ANY domain — its records, or an empty list for one not on the account
          return json(200, hgZones.includes(d) ? [{ name: "@", type: "A", ttl: 300, records: [{ content: "2.57.91.91" }] }] : []);
        }
        throw new Error(`unexpected fetch ${url}`);
      }),
    );
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    vi.unstubAllGlobals();
  });

  it("reads A and AAAA for the domain and its www against the VPS", async () => {
    dns["client.com"] = [{ type: 1, data: IP }, { type: 28, data: "2a02::1" }];
    dns["www.client.com"] = [{ type: 1, data: IP }];
    const c = await readVpsDns("Client.com");
    expect(c.records.map((r) => r.ok)).toEqual([true, true]);
    expect(c.remove).toEqual([{ type: "AAAA", host: "@", value: "2a02::1" }]);
    const listView = await readVpsDns("client.com", { ipv6: false });
    expect(listView.ready).toBe(true);
  });

  it("DNS at Squarespace is the client's: no zone of ours is even asked about", async () => {
    dns["builtclient.com"] = [{ type: 2, data: "ns01.squarespacedns.com." }, { type: 2, data: "dns1.p01.nsone.net." }];
    cfZones.push("builtclient.com"); // a stray zone on our account the world doesn't use
    expect(await dnsHostOf("builtclient.com")).toEqual({
      managedBy: null,
      nameservers: ["ns01.squarespacedns.com", "dns1.p01.nsone.net"],
      provider: "Squarespace",
    });
    expect(calls).toEqual([]);
  });

  it("Cloudflare nameservers and our zone: SED's; Hostinger's nameservers and its zone: SED's", async () => {
    dns["cf.com"] = [{ type: 2, data: "ada.ns.cloudflare.com." }];
    cfZones.push("cf.com");
    expect((await dnsHostOf("cf.com")).managedBy).toBe("cloudflare");
    dns["hg.com"] = [{ type: 2, data: "ns1.dns-parking.com." }];
    hgZones.push("hg.com");
    expect((await dnsHostOf("hg.com")).managedBy).toBe("hostinger");
    dns["theirs.com"] = [{ type: 2, data: "ada.ns.cloudflare.com." }]; // someone else's Cloudflare account
    expect((await dnsHostOf("theirs.com")).managedBy).toBeNull();
  });

  it("no answer for the nameservers: our zone alone decides, as go-live does", async () => {
    cfZones.push("quiet.com");
    expect(await dnsHostOf("quiet.com")).toMatchObject({ managedBy: "cloudflare", nameservers: [] });
    hgZones.push("quiethg.com");
    expect(await dnsHostOf("quiethg.com")).toMatchObject({ managedBy: "hostinger", nameservers: [] });
  });

  it("a misspelt domain that doesn't exist is nobody's — Hostinger's empty zone for it is not ours — so its records are asked for", async () => {
    // seen live: "buildtobuildremodeling.com" for builttobuildremodeling.com passed the check as Hostinger DNS
    expect(await dnsHostOf("typo-client.com")).toEqual({ managedBy: null, nameservers: [], provider: null });
    expect((await readVpsDns("typo-client.com")).ready).toBe(false);
  });
});

describe("the website on a domain", () => {
  it("a lead's website link counts with www, http, a path or no scheme — a longer name containing it doesn't", async () => {
    const rows = [
      { id: "1", business_name: "Built", website_link: "https://builtclient.com" },
      { id: "2", business_name: "Www", website_link: "http://www.other.com/about" },
      { id: "3", business_name: "Bare", website_link: "third.com" },
      { id: "4", business_name: "Not it", website_link: "https://notbuiltclient.com" },
      { id: "5", business_name: "Staging", website_link: "https://builtclient.dmviral.com" },
    ];
    const or = vi.fn(async () => ({ data: rows }));
    const admin = { from: () => ({ select: () => ({ or }) }) };
    const map = await leadsByDomain(admin as never, ["builtclient.com", "OTHER.com", "third.com", "bad domain,(x)"]);
    expect(or).toHaveBeenCalledWith("website_link.ilike.*builtclient.com*,website_link.ilike.*other.com*,website_link.ilike.*third.com*");
    expect(Object.fromEntries(map)).toEqual({
      "builtclient.com": [{ id: "1", business_name: "Built" }],
      "other.com": [{ id: "2", business_name: "Www" }],
      "third.com": [{ id: "3", business_name: "Bare" }],
    });
  });

  it("apexOfLink", () => {
    expect(apexOfLink("https://www.client.com/contact")).toBe("client.com");
    expect(apexOfLink("client.com")).toBe("client.com");
    expect(apexOfLink("")).toBeNull();
    expect(apexOfLink(null)).toBeNull();
  });
});

describe("mapLimit", () => {
  it("keeps the order and never runs more than the limit at once", async () => {
    let running = 0;
    let most = 0;
    const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
      running++;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, n));
      running--;
      return n * 10;
    });
    expect(out).toEqual([50, 10, 40, 20, 30]);
    expect(most).toBe(2);
    expect(await mapLimit([], 4, async () => 1)).toEqual([]);
  });
});
