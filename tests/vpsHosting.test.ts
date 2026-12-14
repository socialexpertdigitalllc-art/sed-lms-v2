// @vitest-environment node
import { createHash } from "node:crypto";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { unzipSync } from "fflate";
import { unzipToMap, zipFromMap } from "@/lib/template-engine/zip";

/**
 * Live custom domains on the CloudPanel VPS, next to Hostinger:
 *   - which hosting serves a domain (lib/vps/route.ts), including a domain on
 *     both hosts while it moves (its DNS decides);
 *   - the AI Developer's / board's whole-site zips (liveFiles.ts);
 *   - SED CMS single files (sedcms/files.ts), the same atomic write as Hostinger;
 *   - go-live (transfer.ts): new domains go to the VPS and their DNS is pointed there;
 *   - Hostinger DNS pointing.
 * The VPS agent, public DNS, Hostinger and Cloudflare are faked in memory
 * behind a stubbed fetch, in the request shapes the clients use.
 */

const da = vi.hoisted(() => ({ archiveDocroot: vi.fn(async (): Promise<Uint8Array | null> => null) }));
vi.mock("@/lib/template-engine/directadmin", async (importOriginal) => ({ ...(await importOriginal<object>()), ...da }));
const snaps = vi.hoisted(() => ({ snapshotSite: vi.fn(async () => ({ ok: true as const, path: "snapshots/before.zip" })) }));
vi.mock("@/lib/site-studio/deploy/snapshots", () => snaps);

import { findVpsSite, readVpsFile, vpsConfigured } from "@/lib/vps/client";
import { liveHostingTarget, vpsSiteFor } from "@/lib/vps/route";
import { pointDomainAtVps, pointHostingerZone } from "@/lib/vps/dns";
import { fetchLiveSiteZip, overrideLiveSite } from "@/lib/site-studio/deploy/liveFiles";
import { siteFilesFor } from "@/lib/sedcms/files";
import { pushStagingToDomain } from "@/lib/site-studio/deploy/transfer";

const VPS_IP = "162.35.104.34";
const HOSTINGER_IP = "76.13.203.71";
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

// ---------------------------------------------------------------------------
// the fake world

interface FakeVpsSite {
  type: string;
  application: string;
  files: Map<string, Uint8Array>;
  dirs: Set<string>;
  tmp: Map<string, Uint8Array>;
}

interface World {
  vps: Map<string, FakeVpsSite>;
  vpsDown: boolean;
  hostinger: Map<string, { website_type: string }>;
  hostingerPortfolio: { domain: string; status: string }[];
  dns: Map<string, string[]>;
  cfZones: Map<string, { id: string; records: { id: string; type: string; name: string; content: string; proxied?: boolean }[] }>;
  hgZones: Map<string, { name: string; type: string; ttl: number; records: { content: string }[] }[]>;
  calls: string[];
}

let world: World;

function vpsSite(files: Record<string, string> = {}, type = "static", application = "Static"): FakeVpsSite {
  const map = new Map(Object.entries(files).map(([k, v]) => [k, enc(v)]));
  const dirs = new Set<string>();
  for (const p of map.keys()) {
    const parts = p.split("/");
    for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
  }
  return { type, application, files: map, dirs, tmp: new Map() };
}

const view = (domain: string, s: FakeVpsSite) => ({
  domain,
  type: s.type,
  application: s.application,
  user: domain.split(".")[0],
  root: `/home/${domain.split(".")[0]}/htdocs/${domain}`,
  ssl: { type: "self-signed", expires_at: null },
});

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function bodyBytes(init?: RequestInit): Uint8Array {
  const b = init?.body;
  if (!b) return new Uint8Array();
  if (typeof b === "string") return enc(b);
  return new Uint8Array(b as ArrayBuffer);
}

function vpsAgent(url: URL, method: string, init?: RequestInit): Response {
  if (world.vpsDown) throw new TypeError("fetch failed");
  const m = url.pathname.match(/^\/v1\/sites(?:\/([^/]+)(?:\/([a-z]+))?)?$/);
  if (!m) return json(404, { ok: false, error: "no such endpoint" });
  const [, rawDomain, action] = m;
  if (!rawDomain) {
    if (method === "GET") return json(200, { ok: true, sites: [...world.vps].map(([d, s]) => view(d, s)) });
    const { domain } = JSON.parse(dec(bodyBytes(init))) as { domain: string };
    const created = !world.vps.has(domain);
    if (created) world.vps.set(domain, vpsSite());
    return json(created ? 201 : 200, { ok: true, created, site: view(domain, world.vps.get(domain)!) });
  }
  const domain = decodeURIComponent(rawDomain);
  const s = world.vps.get(domain);
  if (!s) return json(404, { ok: false, error: `${domain} is not hosted on this server` });
  const path = url.searchParams.get("path") ?? "";
  const isTmp = path.startsWith("~tmp/");
  const store = isTmp ? s.tmp : s.files;
  const key = isTmp ? path.slice(5) : path;
  world.calls.push(`${method} ${action ?? "site"} ${path}`);
  switch (`${method} ${action ?? ""}`) {
    case "GET ":
      return json(200, { ok: true, site: view(domain, s) });
    case "DELETE ":
      world.vps.delete(domain);
      return json(200, { ok: true, deleted: domain });
    case "GET archive":
      return new Response(zipFromMap(Object.fromEntries(s.files)) as unknown as BodyInit, { status: 200 });
    case "PUT archive": {
      // entry names as sent (the pre-1.2 agent didn't unwrap a top folder): the LMS must send the web root's own layout
      const files = Object.fromEntries(Object.entries(unzipSync(bodyBytes(init))).filter(([k]) => !k.endsWith("/")));
      world.vps.set(domain, { ...vpsSite(), files: new Map(Object.entries(files)), type: s.type, application: s.application });
      return json(200, { ok: true, files: Object.keys(files).length, backup: null });
    }
    case "POST ssl": {
      const here = world.dns.get(domain)?.includes(VPS_IP);
      return json(200, { ok: true, status: here ? "active" : "waiting_for_dns" });
    }
    case "GET dir": {
      const prefix = path ? `${path}/` : "";
      const entries = new Map<string, { name: string; kind: string; size: number | null }>();
      for (const d of s.dirs) if (d.startsWith(prefix) && !d.slice(prefix.length).includes("/")) entries.set(d, { name: d.slice(prefix.length), kind: "dir", size: null });
      for (const [p, b] of s.files) if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) entries.set(p, { name: p.slice(prefix.length), kind: "file", size: b.length });
      return json(200, { ok: true, entries: [...entries.values()] });
    }
    case "GET stat": {
      const b = store.get(key);
      if (!b) return json(404, { ok: false, error: "not found" });
      return json(200, { ok: true, kind: "file", size: b.length, sha256: createHash("sha256").update(b).digest("hex") });
    }
    case "GET file": {
      const b = store.get(key);
      if (!b) return json(404, { ok: false, error: "not found" });
      if (b.length > Number(url.searchParams.get("max") ?? Infinity)) return json(413, { ok: false, error: "too large" });
      return new Response(b as unknown as BodyInit, { status: 200 });
    }
    case "PUT file": {
      const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
      if (!isTmp && parent && !s.dirs.has(parent)) return json(409, { ok: false, error: "the folder does not exist (mkdir first)" });
      store.set(key, bodyBytes(init));
      return json(200, { ok: true });
    }
    case "DELETE file":
      store.delete(key);
      return json(200, { ok: true });
    case "POST mkdir": {
      const parts = path.split("/");
      for (let i = 1; i <= parts.length; i++) s.dirs.add(parts.slice(0, i).join("/"));
      return json(200, { ok: true });
    }
    case "POST move": {
      const { from, to } = JSON.parse(dec(bodyBytes(init))) as { from: string; to: string };
      const src = from.startsWith("~tmp/") ? s.tmp : s.files;
      const name = from.startsWith("~tmp/") ? from.slice(5) : from;
      const b = src.get(name);
      if (!b) return json(409, { ok: false, error: "the source is not a plain file" });
      src.delete(name);
      s.files.set(to, b);
      return json(200, { ok: true });
    }
  }
  return json(405, { ok: false, error: "method not allowed" });
}

function hostingerApi(url: URL, method: string, init?: RequestInit): Response {
  const p = url.pathname;
  if (p === "/api/hosting/v1/websites") {
    const want = url.searchParams.get("domain");
    const data = [...world.hostinger]
      .filter(([d]) => !want || d.includes(want))
      .map(([d, w]) => ({ domain: d, username: "u447231526", root_directory: `/home/u447231526/domains/${d}/public_html`, vhost_type: "addon", order_id: 1, is_enabled: true, website_type: w.website_type }));
    return json(200, { data, meta: { current_page: 1, per_page: 100, total: data.length } });
  }
  if (p === "/api/domains/v1/portfolio") return json(200, world.hostingerPortfolio.map((d, i) => ({ id: i + 1, type: "domain", expires_at: null, ...d })));
  const zone = p.match(/^\/api\/dns\/v1\/zones\/([^/]+)$/);
  if (zone) {
    const d = decodeURIComponent(zone[1]);
    const records = world.hgZones.get(d);
    if (!records) {
      // as the real API: an empty zone for ANY domain not on the account, and writing one fails
      if (method === "GET") return json(200, []);
      world.calls.push(`hostinger-dns ${method} (not on the account)`);
      return json(422, { message: "[DNS:4009] Domain not found." });
    }
    const body = init?.body ? JSON.parse(dec(bodyBytes(init))) : {};
    world.calls.push(`hostinger-dns ${method} ${JSON.stringify(body)}`);
    if (method === "GET") return json(200, records);
    if (method === "DELETE") {
      const filters = body.filters as { name: string; type: string }[];
      world.hgZones.set(d, records.filter((r) => !filters.some((f) => f.name === r.name && f.type === r.type)));
      return json(200, { message: "ok" });
    }
    if (method === "PUT") {
      const sets = body.zone as { name: string; type: string; ttl: number; records: { content: string }[] }[];
      world.hgZones.set(d, [...records.filter((r) => !sets.some((s) => s.name === r.name && s.type === r.type)), ...sets]);
      return json(200, { message: "ok" });
    }
  }
  return json(404, { message: `unexpected Hostinger call ${method} ${p}` });
}

function cloudflareApi(url: URL, method: string, init?: RequestInit): Response {
  const p = url.pathname.replace(/^\/client\/v4/, "");
  if (p === "/zones" && method === "GET") {
    const z = world.cfZones.get(url.searchParams.get("name") ?? "");
    return json(200, { success: true, result: z ? [{ id: z.id, name: url.searchParams.get("name"), status: "active" }] : [] });
  }
  const m = p.match(/^\/zones\/([^/]+)\/dns_records(?:\/([^/]+))?$/);
  const zone = m ? [...world.cfZones.values()].find((z) => z.id === m[1]) : undefined;
  if (!m || !zone) return json(404, { success: false, errors: [{ code: 1, message: "no zone" }] });
  const body = init?.body ? JSON.parse(dec(bodyBytes(init))) : {};
  world.calls.push(`cloudflare ${method} ${m[2] ?? ""} ${body.type ?? ""} ${body.name ?? ""} ${body.content ?? ""}`.trim());
  if (method === "GET") return json(200, { success: true, result: zone.records, result_info: { total_pages: 1 } });
  if (method === "POST") {
    zone.records.push({ id: `r${zone.records.length + 10}`, ...body });
    return json(200, { success: true, result: {} });
  }
  if (method === "PUT") {
    zone.records = zone.records.map((r) => (r.id === m[2] ? { id: r.id, ...body } : r));
    return json(200, { success: true, result: {} });
  }
  if (method === "DELETE") {
    zone.records = zone.records.filter((r) => r.id !== m[2]);
    return json(200, { success: true, result: {} });
  }
  return json(405, { success: false, errors: [] });
}

const KEYS = [
  "VPS_AGENT_URL",
  "VPS_AGENT_TOKEN",
  "VPS_SERVER_IP",
  "LIVE_HOSTING_TARGET",
  "HOSTINGER_API_TOKEN",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "DA_DOMAIN",
  "PROTECTED_DOMAINS",
] as const;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    VPS_AGENT_URL: "https://vpsapi.test",
    VPS_AGENT_TOKEN: "agent-token",
    VPS_SERVER_IP: VPS_IP,
    HOSTINGER_API_TOKEN: "hg-token",
    CLOUDFLARE_API_TOKEN: "cf-token",
    CLOUDFLARE_ACCOUNT_ID: "acct",
    DA_DOMAIN: "dmviral.com",
    PROTECTED_DOMAINS: "sedlms.com",
  });
  delete process.env.LIVE_HOSTING_TARGET;
  world = { vps: new Map(), vpsDown: false, hostinger: new Map(), hostingerPortfolio: [], dns: new Map(), cfZones: new Map(), hgZones: new Map(), calls: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.origin === "https://vpsapi.test") {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer agent-token");
        return vpsAgent(url, method, init);
      }
      if (url.hostname === "cloudflare-dns.com") {
        const ips = world.dns.get(url.searchParams.get("name") ?? "") ?? [];
        return json(200, { Answer: ips.map((data) => ({ type: 1, data })) });
      }
      if (url.hostname === "developers.hostinger.com") return hostingerApi(url, method, init);
      if (url.hostname === "api.cloudflare.com") return cloudflareApi(url, method, init);
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }),
  );
  da.archiveDocroot.mockReset();
  snaps.snapshotSite.mockClear();
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------

describe("which hosting serves a custom domain", () => {
  it("without the VPS configured, nothing asks it and everything stays on Hostinger", async () => {
    delete process.env.VPS_AGENT_URL;
    expect(vpsConfigured()).toBe(false);
    expect(await vpsSiteFor("client.com")).toBeNull();
    expect(liveHostingTarget()).toBe("hostinger");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("a site only on the VPS is the VPS's, under its apex for a www link", async () => {
    world.vps.set("client.com", vpsSite({ "index.html": "hi" }));
    expect(await vpsSiteFor("www.client.com")).toMatchObject({ domain: "client.com", site: { type: "static" } });
  });

  it("on both hosts (a move in progress), the one its DNS points at is live", async () => {
    world.vps.set("client.com", vpsSite({ "index.html": "new" }));
    world.hostinger.set("client.com", { website_type: "other" });
    world.dns.set("client.com", [HOSTINGER_IP]);
    expect(await vpsSiteFor("client.com")).toBeNull();
    world.dns.set("client.com", [VPS_IP]);
    expect(await vpsSiteFor("client.com")).toMatchObject({ domain: "client.com" });
  });

  it("the VPS down: an error for a domain pointing at it, Hostinger as before for any other", async () => {
    world.vpsDown = true;
    world.dns.set("onvps.com", [VPS_IP]);
    world.dns.set("onhostinger.com", [HOSTINGER_IP]);
    expect(await vpsSiteFor("onvps.com")).toBe("error");
    expect(await vpsSiteFor("onhostinger.com")).toBeNull();
  });

  it("new live sites go to the VPS unless LIVE_HOSTING_TARGET pins Hostinger", () => {
    expect(liveHostingTarget()).toBe("vps");
    process.env.LIVE_HOSTING_TARGET = "hostinger";
    expect(liveHostingTarget()).toBe("hostinger");
    process.env.LIVE_HOSTING_TARGET = "vps";
    delete process.env.VPS_AGENT_TOKEN;
    expect(liveHostingTarget()).toBe("hostinger");
  });

  it("the client reads 404 as not-there, a failure as 'error', and a missing file as null", async () => {
    world.vps.set("client.com", vpsSite({ "a.txt": "abc" }));
    expect(await findVpsSite("nope.com")).toBeNull();
    expect(await readVpsFile("client.com", "missing.txt", 100)).toEqual({ ok: true, bytes: null });
    expect(await readVpsFile("client.com", "a.txt", 2)).toMatchObject({ ok: false, tooLarge: true });
    world.vpsDown = true;
    expect(await findVpsSite("client.com")).toBe("error");
  });
});

describe("AI Developer / board zips on a VPS site", () => {
  it("downloads the live files from the VPS", async () => {
    world.vps.set("client.com", vpsSite({ "index.html": "<h1>live</h1>", "css/a.css": "x" }));
    const r = await fetchLiveSiteZip("https://www.client.com/about");
    expect(r).toMatchObject({ ok: true, host: "client.com", source: "custom", hosting: "vps" });
    if (r.ok) expect(Object.keys(unzipToMap(r.zip)).sort()).toEqual(["css/a.css", "index.html"]);
  });

  it("writes an approved change to the VPS, complete when it returns", async () => {
    world.vps.set("client.com", vpsSite({ "index.html": "old", "old.html": "gone" }));
    const zip = zipFromMap({ "index.html": enc("new") });
    expect(await overrideLiveSite("client.com", zip, 1)).toMatchObject({ ok: true, host: "client.com", settled: true, hosting: "vps" });
    expect(dec(world.vps.get("client.com")!.files.get("index.html")!)).toBe("new");
    expect(world.vps.get("client.com")!.files.has("old.html")).toBe(false);
  });

  it("refuses a WordPress site on the VPS (CloudPanel manages it)", async () => {
    world.vps.set("wp.com", vpsSite({}, "php", "WordPress"));
    expect(await fetchLiveSiteZip("wp.com")).toMatchObject({ ok: false, status: 422, error: expect.stringContaining("CloudPanel") });
    expect(await overrideLiveSite("wp.com", zipFromMap({ "index.html": enc("x") }), 1)).toMatchObject({ ok: false, status: 422 });
  });

  it("a VPS site whose server is down is a 502 — never written to Hostinger instead", async () => {
    world.vpsDown = true;
    world.dns.set("client.com", [VPS_IP]);
    world.hostinger.set("client.com", { website_type: "other" });
    expect(await overrideLiveSite("client.com", zipFromMap({ "index.html": enc("x") }), 1)).toMatchObject({ ok: false, status: 502 });
  });

  it("a Hostinger site is still handled by Hostinger", async () => {
    world.hostinger.set("old.com", { website_type: "wordpress" });
    expect(await fetchLiveSiteZip("old.com")).toMatchObject({ ok: false, status: 422, error: expect.stringContaining("hPanel") });
  });
});

describe("SED CMS single files on a VPS site", () => {
  it("lists, reads, and writes through a temp file outside the web root moved over in one call", async () => {
    world.vps.set("client.com", vpsSite({ "index.html": "<p>home</p>", "assets/site.css": "a{}" }));
    const r = await siteFilesFor("www.client.com");
    expect(r).toMatchObject({ ok: true, kind: "custom", key: "custom:client.com" });
    if (!r.ok) return;
    expect((await r.files.list(3, 100)).files).toEqual([
      { path: "assets/site.css", size: 3 },
      { path: "index.html", size: 11 },
    ]);
    expect(dec((await r.files.read("index.html", 1000))!)).toBe("<p>home</p>");
    expect(await r.files.read("nope.html", 1000)).toBeNull();

    await r.files.write("cms-media/logo.txt", enc("logo"));
    const site = world.vps.get("client.com")!;
    expect(dec(site.files.get("cms-media/logo.txt")!)).toBe("logo");
    expect(site.tmp.size).toBe(0);
    const writes = world.calls.filter((c) => /^(POST|PUT|DELETE) |^GET stat/.test(c));
    expect(writes[0]).toBe("POST mkdir cms-media");
    expect(writes[1]).toMatch(/^PUT file ~tmp\/sedcms-[0-9a-f]{16}\.tmp$/);
    expect(writes[2]).toMatch(/^GET stat ~tmp\//);
    expect(writes[3]).toMatch(/^POST move/);
  });

  it("a WordPress site on the VPS is not editable by the CMS", async () => {
    world.vps.set("wp.com", vpsSite({}, "php", "WordPress"));
    expect(await siteFilesFor("wp.com")).toMatchObject({ ok: false, status: 422, code: "NOT_STATIC" });
  });
});

describe("go-live: staging site onto a client domain", () => {
  const STAGING = zipFromMap({ "index.html": enc("<h1>client site</h1>") });

  it("a new domain goes to the VPS: site created, files deployed, Cloudflare DNS pointed at the VPS", async () => {
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.cfZones.set("newclient.com", {
      id: "z1",
      records: [
        { id: "r1", type: "A", name: "newclient.com", content: "2.57.91.91" },
        { id: "r2", type: "AAAA", name: "newclient.com", content: "2a02::1" },
        { id: "r3", type: "MX", name: "newclient.com", content: "mx.mail.com" },
      ],
    });
    const r = await pushStagingToDomain({ admin: {} as never, sub: "newclient", domain: "newclient.com", nowIso: "2026-12-08T00:00:00Z" });
    expect(r).toMatchObject({ ok: true, hosting: "vps", created: true, settled: true, docroot: "/home/newclient/htdocs/newclient.com", snapshot: null });
    expect(dec(world.vps.get("newclient.com")!.files.get("index.html")!)).toBe("<h1>client site</h1>");
    const recs = world.cfZones.get("newclient.com")!.records;
    expect(recs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "A", name: "newclient.com", content: VPS_IP, proxied: false }),
        expect.objectContaining({ type: "CNAME", name: "www.newclient.com", content: "newclient.com" }),
        expect.objectContaining({ type: "MX", content: "mx.mail.com" }),
      ]),
    );
    expect(recs.some((x) => x.type === "AAAA")).toBe(false);
    if (r.ok) expect(r.dns).toContain("Cloudflare");
    expect(snaps.snapshotSite).not.toHaveBeenCalled();
  });

  // 2026-12-09, reliableadjustersllc.com + ahomeformellc.com: DirectAdmin's
  // archive nests the site under "public_html/", deployed as-is it landed one
  // folder down and the domain answered 403
  it("DirectAdmin's public_html/ wrapper is unpacked: the homepage lands in the web root", async () => {
    da.archiveDocroot.mockResolvedValue(
      zipFromMap({ "public_html/index.html": enc("<h1>client site</h1>"), "public_html/media/logo.png": enc("png") }),
    );
    world.cfZones.set("wrapped.com", { id: "z9", records: [] });
    const r = await pushStagingToDomain({ admin: {} as never, sub: "wrapped", domain: "wrapped.com", nowIso: "2026-12-09T00:00:00Z" });
    expect(r).toMatchObject({ ok: true, hosting: "vps" });
    const files = world.vps.get("wrapped.com")!.files;
    expect(dec(files.get("index.html")!)).toBe("<h1>client site</h1>");
    expect(files.has("media/logo.png")).toBe(true);
    expect([...files.keys()].some((k) => k.startsWith("public_html"))).toBe(false);
  });

  it("a domain already on the VPS is snapshotted, then replaced in place", async () => {
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.vps.set("client.com", vpsSite({ "index.html": "old" }));
    world.cfZones.set("client.com", { id: "z2", records: [{ id: "a", type: "A", name: "client.com", content: VPS_IP }, { id: "w", type: "CNAME", name: "www.client.com", content: "client.com" }] });
    world.dns.set("client.com", [VPS_IP]);
    const r = await pushStagingToDomain({ admin: {} as never, sub: "client", domain: "client.com", nowIso: "2026-12-08T00:00:00Z" });
    expect(r).toMatchObject({ ok: true, hosting: "vps", created: false, snapshot: "snapshots/before.zip", ssl: "active", dns: "already points at the VPS" });
    expect(snaps.snapshotSite).toHaveBeenCalledOnce();
  });

  it("DNS SED doesn't manage: the site is deployed but not settled, so the staging copy is kept", async () => {
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.hostingerPortfolio.push({ domain: "elsewhere.com", status: "active" });
    const r = await pushStagingToDomain({ admin: {} as never, sub: "x", domain: "elsewhere.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: true, hosting: "vps", settled: false, dns: expect.stringContaining(`at ${VPS_IP}`) });
  });

  it("a domain Hostinger already hosts stays on Hostinger", async () => {
    world.hostinger.set("legacy.com", { website_type: "wordpress" });
    const r = await pushStagingToDomain({ admin: {} as never, sub: "legacy", domain: "legacy.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("WordPress") });
    expect(world.vps.has("legacy.com")).toBe(false);
  });

  it("LIVE_HOSTING_TARGET=hostinger keeps new sites on Hostinger", async () => {
    process.env.LIVE_HOSTING_TARGET = "hostinger";
    const r = await pushStagingToDomain({ admin: {} as never, sub: "x", domain: "stranger.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: false, status: 422, error: expect.stringContaining("Hostinger") });
    expect(world.vps.size).toBe(0);
  });

  it("a domain that is neither registered on Hostinger nor a zone on Cloudflare is refused", async () => {
    const r = await pushStagingToDomain({ admin: {} as never, sub: "x", domain: "stranger.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: false, status: 422, step: "target" });
    expect(world.vps.size).toBe(0);
  });

  // 2026-12-14, builttobuildremodeling.com: DNS at Squarespace, records added by hand
  it("a domain on the client's own DNS that already points at the VPS goes live there — nothing written, settled", async () => {
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.dns.set("ownsquarespace.com", [VPS_IP]);
    const r = await pushStagingToDomain({ admin: {} as never, sub: "own", domain: "ownsquarespace.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: true, hosting: "vps", created: true, settled: true, dns: "already points at the VPS", ssl: "active" });
    expect(dec(world.vps.get("ownsquarespace.com")!.files.get("index.html")!)).toBe("<h1>client site</h1>");
    expect(world.calls.some((c) => c.startsWith("cloudflare ") || c.startsWith("hostinger-dns "))).toBe(false);
  });

  it("a domain on someone else's DNS pointing at another server is still refused", async () => {
    world.dns.set("elsewhere-dns.com", ["203.0.113.9"]);
    const r = await pushStagingToDomain({ admin: {} as never, sub: "x", domain: "elsewhere-dns.com", nowIso: "x" });
    expect(r).toMatchObject({ ok: false, status: 422, step: "target", error: expect.stringContaining(VPS_IP) });
    expect(world.vps.size).toBe(0);
  });

  it('hosting: "vps" puts it on the VPS even when new sites are pinned to Hostinger', async () => {
    process.env.LIVE_HOSTING_TARGET = "hostinger";
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.dns.set("pinned.com", [VPS_IP]);
    const r = await pushStagingToDomain({ admin: {} as never, sub: "p", domain: "pinned.com", nowIso: "x", hosting: "vps" });
    expect(r).toMatchObject({ ok: true, hosting: "vps", created: true });
  });

  it('hosting: "vps" replaces a static VPS site in place, refuses a WordPress one, and never guesses when the VPS is down', async () => {
    da.archiveDocroot.mockResolvedValue(STAGING);
    world.vps.set("static.com", vpsSite({ "index.html": "old" }));
    world.vps.set("wp.com", vpsSite({ "index.php": "<?php" }, "php", "WordPress"));
    world.dns.set("static.com", [VPS_IP]);
    expect(await pushStagingToDomain({ admin: {} as never, sub: "s", domain: "static.com", nowIso: "x", hosting: "vps" })).toMatchObject({
      ok: true,
      created: false,
      snapshot: "snapshots/before.zip",
    });
    expect(await pushStagingToDomain({ admin: {} as never, sub: "w", domain: "wp.com", nowIso: "x", hosting: "vps" })).toMatchObject({
      ok: false,
      status: 409,
    });
    world.vpsDown = true;
    expect(await pushStagingToDomain({ admin: {} as never, sub: "s", domain: "static.com", nowIso: "x", hosting: "vps" })).toMatchObject({
      ok: false,
      status: 502,
      step: "target",
    });
  });
});

describe("pointing DNS SED doesn't run", () => {
  it("is done when the records added by hand already send the domain to the VPS, and manual otherwise", async () => {
    world.dns.set("byhand.com", [VPS_IP]);
    expect(await pointDomainAtVps("byhand.com")).toEqual({ ok: true, via: "external", changes: 0 });
    world.dns.set("byhand.com", ["198.185.159.144"]);
    expect(await pointDomainAtVps("byhand.com")).toMatchObject({ ok: false, manual: true });
    // Hostinger's empty answer for a domain it doesn't have is no zone to write
    expect(world.calls.filter((c) => c.startsWith("hostinger-dns "))).toEqual([]);
  });
});

describe("pointing Hostinger DNS at the VPS", () => {
  it("sets the apex A, keeps a correct www CNAME, removes AAAA records, leaves mail alone", async () => {
    world.hgZones.set("hg.com", [
      { name: "@", type: "A", ttl: 14400, records: [{ content: HOSTINGER_IP }] },
      { name: "@", type: "AAAA", ttl: 14400, records: [{ content: "2a02:4780::1" }] },
      { name: "www", type: "CNAME", ttl: 300, records: [{ content: "hg.com" }] },
      { name: "@", type: "MX", ttl: 300, records: [{ content: "mx1.hostinger.com" }] },
    ]);
    const zone = world.hgZones.get("hg.com")!;
    expect(await pointHostingerZone("hg.com", VPS_IP, zone)).toEqual({ ok: true, via: "hostinger", changes: 2 });
    const after = world.hgZones.get("hg.com")!;
    expect(after.find((r) => r.name === "@" && r.type === "A")?.records).toEqual([{ content: VPS_IP }]);
    expect(after.some((r) => r.type === "AAAA")).toBe(false);
    expect(after.some((r) => r.type === "MX")).toBe(true);
    expect(after.find((r) => r.name === "www")?.records).toEqual([{ content: "hg.com" }]);
  });
});
