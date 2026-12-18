import type { SupabaseClient } from "@supabase/supabase-js";
import { archiveDocroot } from "@/lib/template-engine/directadmin";
import { unzipSync } from "fflate";
import { unzipToMap, zipFromMap } from "@/lib/template-engine/zip";
import {
  deployZipToWebsite,
  ensureSsl,
  ensureWebsite,
  findWebsite,
  getWebsite,
  hostingerConfigured,
  isStaticWebsite,
  listDomains,
  websiteTypeLabel,
} from "@/lib/hostinger/client";
import { cloudflareConfigured, findZone } from "@/lib/cloudflare/client";
import { botChallengeOf } from "@/lib/domains/botCheck";
import {
  deployZipToVps,
  ensureVpsSite,
  ensureVpsSsl,
  findVpsSite,
  isStaticVpsSite,
  vpsConfigured,
  vpsServerIp,
  vpsSiteTypeLabel,
  type VpsSite,
} from "@/lib/vps/client";
import { pointDomainAtVps } from "@/lib/vps/dns";
import { liveHostingTarget, pointsAtVps, vpsSiteFor, type LiveHosting } from "@/lib/vps/route";
import { isProtectedDomain } from "./protected";
import { snapshotSite } from "./snapshots";

/**
 * The hosting half of "transfer a staging site to the client's real domain",
 * shared by the deployments board (studio_deployments) and the v2 generation
 * route (template_generations) — each route only repoints its own rows.
 *
 * Which hosting (lib/vps/route.ts): a domain already served by the VPS or by
 * Hostinger stays where it is; a domain hosted nowhere yet goes to
 * LIVE_HOSTING_TARGET (the VPS when configured). `hosting: "vps"` (Domains →
 * On the VPS) puts it on the VPS whatever those say. On the VPS the steps are the
 * same, plus the domain's DNS (Cloudflare or Hostinger) is pointed at the VPS;
 * the deploy is complete when it returns, and `settled` says the DNS was
 * pointed too (otherwise the staging copy is kept).
 *
 *   1. the target must be ours: already a website on the hosting, or an active
 *      domain registered on the Hostinger account (for the VPS: or a zone on
 *      our Cloudflare account, or a domain whose own DNS already points at the
 *      VPS — its owner sent it here);
 *   2. a WordPress/Node site is refused — the archive deploy would erase it;
 *   3. the website is created if needed and its async setup awaited
 *      (still running → `pending`, nothing changed, safe to retry);
 *   4. the staging subdomain's CURRENT files are read (manual edits included);
 *   5. a target that already had a site is snapshotted first (restorable from
 *      the board's file history);
 *   6. the files are deployed over the Hostinger API and the deploy awaited —
 *      `settled: false` tells the caller to keep the staging copy;
 *   7. a free SSL certificate is requested when none is active.
 */

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The operator's pick as a bare apex hostname, or why it can't be a target. */
export function normalizeTargetDomain(
  raw: unknown,
  daDomain: string,
): { ok: true; domain: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, error: "Pick a domain to transfer to" };
  const domain = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "")
    .replace(/^www\./, "");
  if (!HOSTNAME.test(domain)) return { ok: false, error: `"${raw.trim()}" is not a domain name` };
  const da = daDomain.toLowerCase();
  if (da && (domain === da || domain.endsWith(`.${da}`))) {
    return { ok: false, error: `${domain} is a staging address — pick the client's own domain` };
  }
  if (isProtectedDomain(domain)) {
    return { ok: false, error: `${domain} is a protected company domain — sites can't be transferred onto it` };
  }
  return { ok: true, domain };
}

export type TransferStep = "target" | "hosting" | "read" | "deploy";

export type PushResult =
  | {
      ok: true;
      /** where the site now lives */
      hosting: LiveHosting;
      /** the site's folder on that server (the deployment row's docroot) */
      docroot: string;
      /** The website was created by this transfer (it had no site before). */
      created: boolean;
      /** Hostinger finished unpacking the files within the wait; on the VPS: the DNS was pointed at it. */
      settled: boolean;
      /** Storage path of the snapshot of what the domain served before. */
      snapshot: string | null;
      /** Set when the domain had a site but the snapshot could not be taken. */
      snapshotError: string | null;
      ssl: string | null;
      /** VPS only: what happened to the domain's DNS (null on Hostinger). */
      dns: string | null;
    }
  | { ok: false; status: 409 | 422 | 502; step: TransferStep; error: string; pending?: boolean };

type PushInput = {
  admin: SupabaseClient;
  sub: string;
  domain: string;
  nowIso: string;
  /** "vps": onto the VPS, whatever LIVE_HOSTING_TARGET says or Hostinger hosts (Domains → On the VPS) */
  hosting?: LiveHosting;
};

export async function pushStagingToDomain(input: PushInput): Promise<PushResult> {
  const { domain } = input;
  if (input.hosting === "vps") {
    if (!vpsConfigured()) return { ok: false, status: 422, step: "target", error: "The VPS is not configured (VPS_AGENT_URL / VPS_AGENT_TOKEN)." };
    const existing = await findVpsSite(domain);
    if (existing === "error") return { ok: false, status: 502, step: "target", error: "The VPS could not be reached — try again." };
    return pushToVps(input, existing);
  }
  const onVps = await vpsSiteFor(domain);
  if (onVps === "error") {
    return { ok: false, status: 502, step: "target", error: `${domain} is hosted on the VPS, which could not be reached — try again.` };
  }
  if (onVps) return pushToVps(input, onVps.site);
  if (liveHostingTarget() === "vps") {
    // a domain Hostinger already hosts stays there; only a new one goes to the VPS
    const onHostinger = hostingerConfigured() ? await findWebsite(domain) : null;
    if (onHostinger === "error") {
      return { ok: false, status: 502, step: "target", error: "Could not reach Hostinger to check the domain — try again." };
    }
    if (!onHostinger) return pushToVps(input, null);
  }
  return pushToHostinger(input);
}

async function pushToHostinger(input: PushInput): Promise<PushResult> {
  const { admin, sub, domain, nowIso } = input;

  // 1–2. the target is ours and can take static files
  const existing = await getWebsite(domain);
  if (existing && !isStaticWebsite(existing)) {
    return {
      ok: false,
      status: 409,
      step: "target",
      error: `${domain} already hosts a ${websiteTypeLabel(existing.website_type)} site — transferring would erase it.`,
    };
  }
  if (!existing) {
    const owned = await listDomains();
    if (owned === null) {
      return { ok: false, status: 502, step: "target", error: "Could not reach Hostinger to check the domain — try again." };
    }
    const reg = owned.find((d) => d.domain.toLowerCase() === domain);
    if (!reg) {
      return {
        ok: false,
        status: 422,
        step: "target",
        error: `${domain} is neither registered on the Hostinger account nor hosted there — add it in Hostinger first.`,
      };
    }
    if ((reg.status ?? "").toLowerCase() !== "active") {
      return { ok: false, status: 422, step: "target", error: `${domain} is ${reg.status} on Hostinger, not active.` };
    }
  }

  // 3. hosting ready (created + setup finished)
  const site = await ensureWebsite(domain);
  if (!site.ok) {
    return {
      ok: false,
      status: site.pending ? 409 : 502,
      step: "hosting",
      error: site.pending ? site.message : `Could not set up hosting for ${domain}: ${site.message}`,
      pending: site.pending,
    };
  }
  if (!isStaticWebsite(site.website)) {
    return {
      ok: false,
      status: 409,
      step: "target",
      error: `${domain} hosts a ${websiteTypeLabel(site.website.website_type)} site — transferring would erase it.`,
    };
  }

  // 4. the staging site's current files
  const zip = await stagingFilesZip(sub);
  if (!zip.ok) return { ok: false, status: 502, step: "read", error: zip.error };

  // 5. keep what the domain served before (restorable from the file history)
  let snapshot: string | null = null;
  let snapshotError: string | null = null;
  if (!site.created) {
    const snap = await snapshotSite(admin, `https://${domain}`, nowIso);
    if (snap.ok) snapshot = snap.path;
    else snapshotError = snap.message;
  }

  // 6. deploy + wait for Hostinger to unpack it
  const deployed = await deployZipToWebsite(site.website, zip.zip);
  if (!deployed.ok) {
    return {
      ok: false,
      status: deployed.pending ? 409 : 502,
      step: "deploy",
      error: `Could not write the site to ${domain}: ${deployed.message}`,
      pending: deployed.pending,
    };
  }

  // 7. HTTPS (background on Hostinger; never fails the transfer)
  const ssl = await ensureSsl(site.website).catch(() => null);

  return {
    ok: true,
    hosting: "hostinger",
    docroot: site.website.root_directory,
    created: site.created,
    settled: deployed.settled,
    snapshot,
    snapshotError,
    ssl,
    dns: null,
  };
}

/** Is a domain the VPS doesn't host yet ours to put a site on? Ours to register
 *  or run DNS for — or the client's own DNS (Squarespace, GoDaddy…) already
 *  sends it to the VPS: whoever runs that DNS chose this server. */
async function ownedForVps(domain: string): Promise<{ ok: true } | { ok: false; status: 422 | 502; error: string }> {
  let unreadable = false;
  if (hostingerConfigured()) {
    const owned = await listDomains();
    if (owned === null) unreadable = true;
    else {
      const reg = owned.find((d) => d.domain.toLowerCase() === domain);
      if (reg && (reg.status ?? "").toLowerCase() === "active") return { ok: true };
    }
  }
  if (cloudflareConfigured()) {
    const zone = await findZone(domain);
    if (zone === "error") unreadable = true;
    else if (zone) return { ok: true };
  }
  if (await pointsAtVps(domain)) return { ok: true };
  if (unreadable) return { ok: false, status: 502, error: "Could not check who owns the domain (Hostinger/Cloudflare) — try again." };
  return {
    ok: false,
    status: 422,
    error: `${domain} is not registered on the Hostinger account, not a zone on the Cloudflare account, and its DNS doesn't point at the VPS — point its A record at ${vpsServerIp()} first (Domains → On the VPS lists the records).`,
  };
}

/** The staging subdomain's files as a zip with index.html at its ROOT.
 *  DirectAdmin's archive nests everything under the docroot folder
 *  ("public_html/…"); deployed as-is the domain would serve an empty docroot
 *  with the site one folder down (a 403). Such an archive is re-packed through
 *  unzipToMap (strips the shared root, guards zip-slip — as shuffle.ts does);
 *  any other archive goes on exactly as read (the receiving end validates it). */
async function stagingFilesZip(sub: string): Promise<{ ok: true; zip: Uint8Array } | { ok: false; error: string }> {
  const raw = await archiveDocroot(sub);
  if (!raw) return { ok: false, error: "Could not read the current subdomain files to transfer." };
  let names: string[];
  try {
    names = Object.keys(unzipSync(raw, { filter: (f) => !f.name.endsWith("/") }));
  } catch {
    return { ok: true, zip: raw };
  }
  if (!names.length) return { ok: false, error: "The subdomain has no files to transfer." };
  const top = (n: string) => n.replace(/\\/g, "/").replace(/^(\.\/)+/, "").split("/");
  const first = top(names[0])[0];
  const wrapped = names.every((n) => {
    const parts = top(n);
    return parts.length >= 2 && parts[0] === first;
  });
  if (!wrapped) return { ok: true, zip: raw };
  try {
    return { ok: true, zip: zipFromMap(unzipToMap(raw)) };
  } catch (e) {
    return { ok: false, error: `Could not repack the subdomain files: ${e instanceof Error ? e.message : "bad archive"}` };
  }
}

async function pushToVps(input: PushInput, existing: VpsSite | null): Promise<PushResult> {
  const { admin, sub, domain, nowIso } = input;

  // 1–2. the target is ours and can take static files
  if (existing && !isStaticVpsSite(existing)) {
    return {
      ok: false,
      status: 409,
      step: "target",
      error: `${domain} already hosts a ${vpsSiteTypeLabel(existing)} site on the VPS — transferring would erase it.`,
    };
  }
  if (!existing) {
    const owned = await ownedForVps(domain);
    if (!owned.ok) return { ok: false, status: owned.status, step: "target", error: owned.error };
  }

  // 3. hosting ready (a static CloudPanel site; no async setup)
  const site = await ensureVpsSite(domain);
  if (!site.ok) return { ok: false, status: 502, step: "hosting", error: `Could not set up hosting for ${domain} on the VPS: ${site.message}` };
  if (!isStaticVpsSite(site.site)) {
    return { ok: false, status: 409, step: "target", error: `${domain} hosts a ${vpsSiteTypeLabel(site.site)} site — transferring would erase it.` };
  }

  // 4. the staging site's current files
  const zip = await stagingFilesZip(sub);
  if (!zip.ok) return { ok: false, status: 502, step: "read", error: zip.error };

  // 5. keep what the domain served before (restorable from the file history)
  let snapshot: string | null = null;
  let snapshotError: string | null = null;
  if (!site.created) {
    const snap = await snapshotSite(admin, `https://${domain}`, nowIso);
    if (snap.ok) snapshot = snap.path;
    else snapshotError = snap.message;
  }

  // 6. deploy (complete when it returns; the old files are backed up on the VPS)
  const deployed = await deployZipToVps(domain, zip.zip);
  if (!deployed.ok) return { ok: false, status: 502, step: "deploy", error: `Could not write the site to ${domain}: ${deployed.message}` };

  // 7. DNS at the VPS, then HTTPS — neither fails the transfer: the VPS keeps
  //    retrying the certificate every 20 minutes once the DNS points at it
  const pointed = await pointDomainAtVps(domain).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
  const dns = pointed.ok
    ? pointed.changes > 0
      ? `pointed at the VPS on ${pointed.via === "cloudflare" ? "Cloudflare" : "Hostinger DNS"} (${pointed.changes} change${pointed.changes === 1 ? "" : "s"})`
      : "already points at the VPS"
    : `not changed — ${pointed.message}. Point ${domain} (A record) at ${vpsServerIp()}.`;
  if (!pointed.ok) console.warn(`[transfer] ${domain}: DNS ${dns}`);
  const ssl = (await ensureVpsSsl(domain).catch(() => null))?.status ?? null;

  // `settled` lets the caller delete the staging copy: only once the domain is
  // pointed at the site — with the DNS left to a person, staging stays the fallback
  return { ok: true, hosting: "vps", docroot: site.site.root, created: site.created, settled: pointed.ok, snapshot, snapshotError, ssl, dns };
}

/** Quick reachability probe — DNS/certificate provisioning is async, so a
 *  miss only means "not yet". */
export async function probeSite(domain: string): Promise<boolean> {
  for (const scheme of ["https", "http"] as const) {
    try {
      const res = await fetch(`${scheme}://${domain}/`, { signal: AbortSignal.timeout(4000) });
      if (res.ok || res.status === 301 || res.status === 308) return true;
      // a host's bot check in front of the site: the domain is being served
      if (await botChallengeOf(res)) return true;
    } catch {
      // provisioning
    }
  }
  return false;
}
