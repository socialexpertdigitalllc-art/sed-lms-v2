// lib/cloudflare/siteCache.ts — drop Cloudflare's cached copy of one website.
//
// Cloudflare fronts the staging domain (*.dmviral.com, proxied) and caches
// CSS, JS, images and fonts for as long as the origin allows — 7 days on the
// staging server. A redeploy changes the HTML (never cached) but the page kept
// the OLD styles and scripts: an AI Developer change "never showed" until the
// site was shuffled to a new address. Every staging write now clears the
// site's cache (lib/template-engine/directadmin.ts uploadZipAndExtract, SED
// CMS publishing), and the dashboard has a Clear cache button for anything
// else. Browsers re-check staging files on every load (a Cloudflare response
// header rule sets "Cache-Control: no-cache" on *.dmviral.com), so a cleared
// edge cache is all a change needs.
import { cloudflareConfigured, findZone, purgeCacheByHosts, purgeCacheByUrls, purgeZoneCache } from "@/lib/cloudflare/client";

export interface SiteCacheResult {
  /** false = Cloudflare couldn't be asked or refused every way of clearing. */
  ok: boolean;
  /** true = Cloudflare's copy of the site was dropped. */
  cleared: boolean;
  message: string;
}

interface ZoneRef {
  id: string;
  name: string;
}

/** Zone lookups by name (a miss is remembered too): zones don't move often. */
const ZONE_TTL_MS = 10 * 60_000;
const zoneCache = new Map<string, { zone: ZoneRef | null; at: number }>();

/** Forget remembered zone lookups (tests). */
export function forgetZoneLookups(): void {
  zoneCache.clear();
}

/** The Cloudflare zone on SED's account that serves `host`: its own name,
 *  then each parent down to two labels. null = not on SED's Cloudflare;
 *  "error" = Cloudflare couldn't be asked. */
export async function zoneForHost(host: string): Promise<ZoneRef | null | "error"> {
  const labels = host.split(".");
  for (let i = 0; i <= labels.length - 2; i++) {
    const name = labels.slice(i).join(".");
    const hit = zoneCache.get(name);
    if (hit && Date.now() - hit.at < ZONE_TTL_MS) {
      if (hit.zone) return hit.zone;
      continue;
    }
    const z = await findZone(name);
    if (z === "error") return "error";
    const zone = z ? { id: z.id, name: z.name.toLowerCase() } : null;
    zoneCache.set(name, { zone, at: Date.now() });
    if (zone) return zone;
  }
  return null;
}

/** The names a visitor reaches the site under: a domain and its www twin. */
function siteHosts(host: string, zone: string): string[] {
  if (host === zone) return [host, `www.${host}`];
  if (host === `www.${zone}`) return [host, zone];
  return [host];
}

/** Each written file's URL on every name, plus the folder URL of an index page. */
function fileUrls(hosts: string[], paths: string[]): string[] {
  const urls: string[] = [];
  for (const h of hosts) {
    for (const raw of paths) {
      const p = raw.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!p || p.endsWith("/")) continue;
      urls.push(`https://${h}/${p}`);
      const name = p.slice(p.lastIndexOf("/") + 1);
      if (name === "index.html" || name === "index.htm") urls.push(`https://${h}/${p.slice(0, p.length - name.length)}`);
    }
  }
  return urls;
}

/**
 * Clear Cloudflare's cached copy of a website so its current files show at
 * once. By host name first (every file, every query string); when Cloudflare
 * refuses that (rate limits), by the URLs of `paths` (the files just written),
 * and last by the whole zone — on the staging zone that is every preview,
 * which only costs a refill. Never throws.
 */
export async function clearSiteCache(
  rawHost: string,
  opts: { paths?: string[]; signal?: AbortSignal } = {},
): Promise<SiteCacheResult> {
  const host = rawHost.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:].*$/, "").replace(/\.$/, "");
  if (!host.includes(".")) return { ok: false, cleared: false, message: "That is not a website address." };
  if (!cloudflareConfigured()) return { ok: true, cleared: false, message: "Cloudflare isn't set up in the LMS, so there is no cache to clear." };
  try {
    const zone = await zoneForHost(host);
    if (zone === "error") return { ok: false, cleared: false, message: "Cloudflare couldn't be reached — try again in a minute." };
    if (!zone) return { ok: true, cleared: false, message: `${host} isn't on SED's Cloudflare, so Cloudflare holds no copy of it.` };

    const hosts = siteHosts(host, zone.name);
    const byHost = await purgeCacheByHosts(zone.id, hosts, opts);
    if (byHost.ok) return { ok: true, cleared: true, message: `Cleared Cloudflare's cache of ${hosts.join(" and ")}.` };

    const urls = opts.paths?.length ? fileUrls(hosts, opts.paths) : [];
    if (urls.length) {
      const byUrl = await purgeCacheByUrls(zone.id, urls, opts);
      if (byUrl.ok) return { ok: true, cleared: true, message: `Cleared Cloudflare's cache of the ${opts.paths!.length} files just written.` };
    }
    const all = await purgeZoneCache(zone.id, opts);
    if (all.ok) return { ok: true, cleared: true, message: `Cleared Cloudflare's whole cache of ${zone.name}.` };
    return { ok: false, cleared: false, message: `Cloudflare refused to clear the cache: ${all.message ?? byHost.message ?? "unknown error"}` };
  } catch (e) {
    return { ok: false, cleared: false, message: `Cloudflare's cache couldn't be cleared: ${e instanceof Error ? e.message : "unknown error"}` };
  }
}
