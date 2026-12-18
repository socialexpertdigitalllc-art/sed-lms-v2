// SED VPS agent client — the live-domain hosting on the CloudPanel VPS (the
// twin of lib/hostinger/client.ts for sites that moved off Hostinger).
//
// The agent (ops/vps-agent/sed_agent.py) runs on the VPS behind nginx at
// VPS_AGENT_URL (https://vpsapi.dmviral.com), which only lets the LMS server
// and the office in; every call carries "Authorization: Bearer VPS_AGENT_TOKEN".
// It only touches sites CloudPanel knows, keeps paths inside a site's web root
// and backs a site up before replacing or deleting it.
//
//   GET    /v1/sites                      -> every site
//   POST   /v1/sites {domain}             -> create a static site (idempotent)
//   GET    /v1/sites/{d}                  -> one site (404 = not hosted here)
//   DELETE /v1/sites/{d}                  -> remove a static site (backed up first)
//   GET    /v1/sites/{d}/archive          -> the web root as a zip
//   PUT    /v1/sites/{d}/archive          -> replace the web root with a zip
//   GET    /v1/sites/{d}/dir?path=        -> one folder's entries
//   GET    /v1/sites/{d}/stat?path=&sha256=1
//   GET|PUT|DELETE /v1/sites/{d}/file?path=
//   POST   /v1/sites/{d}/mkdir?path=      -> make a folder and its parents
//   POST   /v1/sites/{d}/move {from,to}   -> rename over (one call)
//   GET|POST /v1/sites/{d}/ssl            -> certificate status / issue Let's Encrypt
// Paths are relative to the web root; "~tmp/<name>" is the site's private temp
// folder outside it. Non-throwing, with timeouts, like the Hostinger client.

const TIMEOUT_MS = 30000;
/** a whole site's zip both ways, and SSL issuance (Let's Encrypt can take a minute) */
const LONG_TIMEOUT_MS = 300000;

export function vpsConfigured(): boolean {
  return Boolean(process.env.VPS_AGENT_URL && process.env.VPS_AGENT_TOKEN);
}

/** The VPS's public IPv4 — where a live domain's A record points. */
export const DEFAULT_VPS_SERVER_IP = "162.35.104.34";

export function vpsServerIp(): string {
  return (process.env.VPS_SERVER_IP ?? "").trim() || DEFAULT_VPS_SERVER_IP;
}

export interface VpsSite {
  domain: string;
  /** CloudPanel's site type */
  type: "static" | "php" | "nodejs" | "python" | "reverse-proxy" | string;
  /** "Static", "WordPress", … */
  application: string | null;
  user: string;
  /** absolute web root on the VPS */
  root: string;
  ssl: { type: "letsencrypt" | "self-signed" | "none"; expires_at: string | null };
}

/** Only a plain static site is a folder of website files the LMS may replace. */
export function isStaticVpsSite(site: { type: string }): boolean {
  return site.type === "static";
}

export function vpsSiteTypeLabel(site: { type: string; application?: string | null }): string {
  if (site.type === "static") return "static";
  if (site.application && site.application !== "Static") return site.application;
  return site.type === "nodejs" ? "Node.js" : site.type === "php" ? "PHP" : site.type;
}

/** The board's / picker's siteType for a VPS site (null = plain static files, like Hostinger's "other"). */
export function vpsSiteType(site: { type: string; application?: string | null }): string | null {
  if (site.type === "static") return null;
  if ((site.application ?? "").toLowerCase() === "wordpress") return "wordpress";
  return site.type;
}

export interface AgentResult {
  ok: boolean;
  status: number;
  /** parsed JSON body, or null for a binary / unparseable answer */
  json: Record<string, unknown> | null;
  bytes: Uint8Array | null;
}

type Method = "GET" | "POST" | "PUT" | "DELETE";

async function callOnce(
  path: string,
  init: { method: Method; json?: unknown; body?: Uint8Array; binary?: boolean; timeoutMs?: number; signal?: AbortSignal },
): Promise<AgentResult> {
  const base = (process.env.VPS_AGENT_URL ?? "").replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? TIMEOUT_MS);
  const onAbort = () => controller.abort();
  init.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const headers: Record<string, string> = { Authorization: `Bearer ${process.env.VPS_AGENT_TOKEN ?? ""}` };
    let body: BodyInit | undefined;
    if (init.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.body) {
      headers["Content-Type"] = "application/octet-stream";
      body = init.body as unknown as BodyInit;
    }
    const res = await fetch(`${base}${path}`, { method: init.method, headers, body, signal: controller.signal });
    const buf = new Uint8Array(await res.arrayBuffer());
    if (init.binary && res.ok) return { ok: true, status: res.status, json: null, bytes: buf };
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(buf));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      // nginx's own error page (403 from the allowlist, 502 when the agent is down)
    }
    return { ok: res.ok, status: res.status, json, bytes: null };
  } catch (e) {
    return { ok: false, status: 0, json: { error: e instanceof Error ? e.message : "network error" }, bytes: null };
  } finally {
    clearTimeout(timer);
    init.signal?.removeEventListener("abort", onAbort);
  }
}

/** Reads retry once on a network error; writes never retry (one may have been applied). */
async function call(path: string, init: Parameters<typeof callOnce>[1]): Promise<AgentResult> {
  const first = await callOnce(path, init);
  if (first.status !== 0 || init.method !== "GET" || init.signal?.aborted) return first;
  return callOnce(path, init);
}

/** The raw agent call, for the VPS Monitor (lib/vps/monitor.ts). */
export const vpsAgentCall = call;

/** The agent's error text, or a plain reason when it gave none. */
export function vpsAgentMessage(r: AgentResult): string {
  return messageOf(r);
}

function messageOf(r: AgentResult): string {
  const e = r.json?.error;
  if (typeof e === "string" && e) return e;
  if (r.status === 0) return "the VPS could not be reached";
  if (r.status === 403) return "the VPS refused this server (IP not allowed)";
  if (r.status === 401) return "the VPS refused the LMS's token";
  return `the VPS answered HTTP ${r.status}`;
}

const enc = encodeURIComponent;
const sitePath = (domain: string) => `/v1/sites/${enc(domain.toLowerCase())}`;
const q = (path: string) => `path=${enc(path)}`;

function asSite(v: unknown): VpsSite | null {
  if (!v || typeof v !== "object") return null;
  const s = v as Partial<VpsSite>;
  return typeof s.domain === "string" && typeof s.type === "string" && typeof s.root === "string" ? (s as VpsSite) : null;
}

// ---------------------------------------------------------------------------
// sites

/** Every site on the VPS, or null when it can't be read. */
export async function listVpsSites(): Promise<VpsSite[] | null> {
  const r = await call("/v1/sites", { method: "GET" });
  if (!r.ok || !Array.isArray(r.json?.sites)) return null;
  return (r.json.sites as unknown[]).map(asSite).filter((s): s is VpsSite => s !== null);
}

/** The site for a domain, null when the VPS doesn't host it, "error" when that can't be known. */
export async function findVpsSite(domain: string): Promise<VpsSite | null | "error"> {
  const r = await call(sitePath(domain), { method: "GET" });
  if (r.status === 404) return null;
  // 403 + {"error"} from the agent = a protected domain: not a client site
  if (r.status === 403 && r.json?.error) return null;
  if (!r.ok) return "error";
  return asSite(r.json?.site) ?? "error";
}

export type EnsureVpsSiteResult = { ok: true; site: VpsSite; created: boolean } | { ok: false; message: string };

/** Make sure the domain is a site on the VPS (a new one is a static site). Ready at once — no async setup. */
export async function ensureVpsSite(domain: string): Promise<EnsureVpsSiteResult> {
  const r = await call("/v1/sites", { method: "POST", json: { domain: domain.toLowerCase() }, timeoutMs: 120000 });
  const site = asSite(r.json?.site);
  if (!r.ok || !site) return { ok: false, message: messageOf(r) };
  return { ok: true, site, created: r.json?.created === true };
}

export async function deleteVpsSite(domain: string): Promise<{ ok: boolean; message?: string }> {
  const r = await call(sitePath(domain), { method: "DELETE", timeoutMs: LONG_TIMEOUT_MS });
  return r.ok ? { ok: true } : { ok: false, message: messageOf(r) };
}

// ---------------------------------------------------------------------------
// whole-site zips

export async function downloadVpsZip(domain: string): Promise<{ ok: true; zip: Uint8Array } | { ok: false; message: string }> {
  const r = await call(`${sitePath(domain)}/archive`, { method: "GET", binary: true, timeoutMs: LONG_TIMEOUT_MS });
  if (!r.ok || !r.bytes) return { ok: false, message: messageOf(r) };
  return { ok: true, zip: r.bytes };
}

/** Replace the site's web root with the zip. Done when this returns (no async unpacking). */
export async function deployZipToVps(
  domain: string,
  zip: Uint8Array,
): Promise<{ ok: true; files: number; backup: string | null } | { ok: false; message: string }> {
  const r = await call(`${sitePath(domain)}/archive`, { method: "PUT", body: zip, timeoutMs: LONG_TIMEOUT_MS });
  if (!r.ok) return { ok: false, message: messageOf(r) };
  return { ok: true, files: Number(r.json?.files ?? 0), backup: typeof r.json?.backup === "string" ? r.json.backup : null };
}

// ---------------------------------------------------------------------------
// SSL

export type VpsSslStatus = "active" | "waiting_for_dns" | "failed";

export interface VpsSslResult {
  status: VpsSslStatus;
  message?: string;
  /** after a refused issuance: seconds until the VPS tries again (it backs off for Let's Encrypt's limits) */
  retryInS?: number;
}

/** Issue a Let's Encrypt certificate if the site has none and its DNS points here.
 *  `waitS` (max 60): watch that long for DNS that was only just pointed before
 *  answering "waiting_for_dns" — the VPS checks from the root nameservers down,
 *  so a fresh record counts within seconds. null = the VPS couldn't be asked.
 *  The VPS also retries every 2 minutes by itself (agent 1.2.0). */
export async function ensureVpsSsl(domain: string, waitS = 0): Promise<VpsSslResult | null> {
  const wait = Math.min(Math.max(Math.round(waitS), 0), 60);
  const r = await call(`${sitePath(domain)}/ssl${wait ? `?wait=${wait}` : ""}`, { method: "POST", timeoutMs: LONG_TIMEOUT_MS });
  const s = r.json?.status;
  if (!r.ok || (s !== "active" && s !== "waiting_for_dns" && s !== "failed")) return null;
  const retry = Number(r.json?.retry_in);
  return {
    status: s,
    message: typeof r.json?.message === "string" ? r.json.message : undefined,
    retryInS: Number.isFinite(retry) && retry > 0 ? retry : undefined,
  };
}

// ---------------------------------------------------------------------------
// single files (SED CMS)

export interface VpsEntry {
  name: string;
  kind: "file" | "dir" | "other";
  size: number | null;
}

export async function listVpsDir(domain: string, relDir: string, opts: { signal?: AbortSignal } = {}): Promise<VpsEntry[] | null> {
  const r = await call(`${sitePath(domain)}/dir?${q(relDir)}`, { method: "GET", signal: opts.signal });
  if (!r.ok || !Array.isArray(r.json?.entries)) return null;
  return (r.json.entries as { name?: unknown; kind?: unknown; size?: unknown }[]).map((e) => ({
    name: typeof e.name === "string" ? e.name : "",
    kind: e.kind === "file" || e.kind === "dir" ? e.kind : "other",
    size: typeof e.size === "number" ? e.size : null,
  }));
}

export type VpsRead = { ok: true; bytes: Uint8Array | null } | { ok: false; tooLarge: boolean; message: string };

export async function readVpsFile(domain: string, relPath: string, maxBytes: number, opts: { signal?: AbortSignal } = {}): Promise<VpsRead> {
  const r = await call(`${sitePath(domain)}/file?${q(relPath)}&max=${Math.max(0, Math.floor(maxBytes))}`, {
    method: "GET",
    binary: true,
    signal: opts.signal,
  });
  if (r.ok && r.bytes) return { ok: true, bytes: r.bytes };
  if (r.status === 404) return { ok: true, bytes: null };
  return { ok: false, tooLarge: r.status === 413, message: messageOf(r) };
}

export async function statVpsFile(
  domain: string,
  path: string,
  opts: { signal?: AbortSignal } = {},
): Promise<{ ok: true; exists: boolean; isFile: boolean; size: number | null; sha256: string | null } | { ok: false; message: string }> {
  const r = await call(`${sitePath(domain)}/stat?${q(path)}&sha256=1`, { method: "GET", signal: opts.signal });
  if (r.status === 404) return { ok: true, exists: false, isFile: false, size: null, sha256: null };
  if (!r.ok || !r.json) return { ok: false, message: messageOf(r) };
  return {
    ok: true,
    exists: true,
    isFile: r.json.kind === "file",
    size: typeof r.json.size === "number" ? r.json.size : null,
    sha256: typeof r.json.sha256 === "string" ? r.json.sha256 : null,
  };
}

type Done = { ok: true } | { ok: false; message: string };
const done = (r: AgentResult): Done => (r.ok ? { ok: true } : { ok: false, message: messageOf(r) });

export async function writeVpsFile(domain: string, path: string, bytes: Uint8Array): Promise<Done> {
  return done(await call(`${sitePath(domain)}/file?${q(path)}`, { method: "PUT", body: bytes, timeoutMs: 120000 }));
}

export async function removeVpsFile(domain: string, path: string): Promise<Done> {
  return done(await call(`${sitePath(domain)}/file?${q(path)}`, { method: "DELETE" }));
}

/** A folder of the web root and any missing parents, in one call. */
export async function makeVpsFolder(domain: string, relDir: string): Promise<Done> {
  return done(await call(`${sitePath(domain)}/mkdir?${q(relDir)}`, { method: "POST" }));
}

/** ONE rename: `from` replaces `to`. */
export async function moveVpsFile(domain: string, from: string, to: string): Promise<Done> {
  return done(await call(`${sitePath(domain)}/move`, { method: "POST", json: { from, to } }));
}

/** Is there a homepage at the top of the site's folder? null = the VPS couldn't be read. */
export async function vpsSiteHasIndex(domain: string): Promise<boolean | null> {
  const entries = await listVpsDir(domain, "");
  if (!entries) return null;
  return entries.some((e) => e.kind === "file" && /^index\.(html?|php)$/i.test(e.name));
}
