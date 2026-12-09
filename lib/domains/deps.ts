// lib/domains/deps.ts — the real dependencies of the domain pipeline.
import { request } from "node:http";
import { request as httpsRequest } from "node:https";
import type { SupabaseClient } from "@supabase/supabase-js";
import * as cf from "@/lib/cloudflare/client";
import * as hostinger from "@/lib/hostinger/client";
import { findOrTrackStaging, goLiveOnDomain, recordSiteOnDomain } from "@/lib/site-studio/deploy/golive";
import * as vps from "@/lib/vps/client";
import { pointDomainAtVps } from "@/lib/vps/dns";
import { liveHostingTarget } from "@/lib/vps/route";
import { lookupA } from "./dns";
import type { PipelineDeps, VpsDeps } from "./pipeline";

/**
 * Does the hosting server at `ip` serve `domain`? Hostinger answers a hosted
 * domain with 200/301/302 and an unknown one with 403 (verified 2026-10-02:
 * independentac.com -> 301, an unknown host -> 403). null = no answer.
 */
export function probeVhost(ip: string, domain: string): Promise<boolean | null> {
  return new Promise((resolve) => {
    const req = request(
      { host: ip, port: 80, path: "/", method: "GET", headers: { Host: domain, "User-Agent": "sed-lms-domain-check" }, timeout: 10000 },
      (res) => {
        res.resume();
        const s = res.statusCode ?? 0;
        resolve(s >= 200 && s < 400);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/**
 * The HTTP status of the domain's homepage as served by the server at `ip`
 * itself — over HTTPS to that IP with the domain's name, so neither public DNS
 * (still spreading, or cached "no such domain" by this server's resolver) nor a
 * certificate that is still being issued gets in the way. Proves the site's
 * files are where the web server looks (a mis-placed upload answers 403).
 * null = no answer.
 */
export function probeHomepage(ip: string, domain: string): Promise<number | null> {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        host: ip,
        port: 443,
        servername: domain,
        path: "/",
        method: "GET",
        headers: { Host: domain, "User-Agent": "sed-lms-domain-check" },
        timeout: 10000,
        // our own server, often still on its placeholder certificate; nothing secret is sent
        rejectUnauthorized: false,
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** Public A records via Cloudflare's DNS-over-HTTPS resolver. */
export const resolvesTo = lookupA;

/** Does the domain's website (on the VPS, else Hostinger) already hold a site?
 *  A homepage in its folder means someone put one there. null = the hosting
 *  couldn't be read. */
export async function siteOnDomain(domain: string): Promise<boolean | null> {
  if (vps.vpsConfigured()) {
    const site = await vps.findVpsSite(domain);
    if (site === "error") return null;
    if (site) return vps.vpsSiteHasIndex(domain);
  }
  const w = await hostinger.findWebsite(domain);
  if (w === "error") return null;
  if (!w) return false;
  const files = await hostinger.listWebsiteFiles(w);
  return files ? hostinger.hasIndexPage(files) : null;
}

function realVpsDeps(): VpsDeps | undefined {
  if (!vps.vpsConfigured()) return undefined;
  return {
    find: vps.findVpsSite,
    isTarget: () => liveHostingTarget() === "vps",
    onHostinger: async (domain) => {
      if (!hostinger.hostingerConfigured()) return false;
      const w = await hostinger.findWebsite(domain);
      return w === "error" ? null : w !== null;
    },
    ensureSite: vps.ensureVpsSite,
    ensureSsl: vps.ensureVpsSsl,
    pointDns: pointDomainAtVps,
    ip: vps.vpsServerIp,
    homepage: (domain) => probeHomepage(vps.vpsServerIp(), domain),
  };
}

export function realPipelineDeps(admin: SupabaseClient): PipelineDeps {
  return {
    vps: realVpsDeps(),
    admin,
    cf: {
      getRegistrationStatus: cf.getRegistrationStatus,
      getRegistration: cf.getRegistration,
      setAutoRenew: cf.setAutoRenew,
      findZone: cf.findZone,
      createZone: cf.createZone,
      listDnsRecords: cf.listDnsRecords,
      createDnsRecord: cf.createDnsRecord,
      updateDnsRecord: cf.updateDnsRecord,
      deleteDnsRecord: cf.deleteDnsRecord,
    },
    hostinger: {
      getWebsite: hostinger.getWebsite,
      ensureWebsite: hostinger.ensureWebsite,
      verifyDomainOwnership: hostinger.verifyDomainOwnership,
      ensureSsl: hostinger.ensureSsl,
      isStaticWebsite: hostinger.isStaticWebsite,
      websiteTypeLabel: hostinger.websiteTypeLabel,
      getHostingerPortfolioDomain: hostinger.getHostingerPortfolioDomain,
      completeHostingerDomainSetup: hostinger.completeHostingerDomainSetup,
      enableHostingerAutoRenew: hostinger.enableHostingerAutoRenew,
    },
    goLive: goLiveOnDomain,
    findStaging: findOrTrackStaging,
    siteOnDomain,
    recordLive: recordSiteOnDomain,
    probeVhost,
    resolvesTo,
    sandbox: cf.registrarSandbox(),
  };
}
