// Which hosting serves a client's live domain — the VPS or Hostinger — and
// where a NEW live site goes.
//
//   - Staging sites ({sub}.DA_DOMAIN) stay on DirectAdmin; nothing here is
//     asked about them.
//   - A custom domain that is a site on the VPS is served from the VPS — except
//     while a site is being moved: a domain hosted on BOTH is served by whichever
//     server its DNS points at, so the LMS never edits the copy nobody sees.
//   - Everything else stays exactly as it was: Hostinger.
//   - New live sites go to LIVE_HOSTING_TARGET ("vps" | "hostinger"); unset, the
//     VPS when it is configured.
import { lookupA } from "@/lib/domains/dns";
import { findWebsite, hostingerConfigured } from "@/lib/hostinger/client";
import { findVpsSite, vpsConfigured, vpsServerIp, type VpsSite } from "./client";

export type LiveHosting = "vps" | "hostinger";

export function liveHostingTarget(): LiveHosting {
  const pinned = (process.env.LIVE_HOSTING_TARGET ?? "").trim().toLowerCase();
  if (pinned === "hostinger") return "hostinger";
  if (pinned === "vps") return vpsConfigured() ? "vps" : "hostinger";
  return vpsConfigured() ? "vps" : "hostinger";
}

/** Does the domain's public A record point at the VPS? false when it can't be looked up. */
export async function pointsAtVps(domain: string): Promise<boolean> {
  const ips = await lookupA(domain);
  return Boolean(ips?.includes(vpsServerIp()));
}

/** Lookup names for a host: a lead's link may say www, the site is the apex. */
function candidatesOf(host: string): string[] {
  const h = host.toLowerCase().replace(/\.$/, "");
  const apex = h.replace(/^www\./, "");
  return apex === h ? [h] : [h, apex];
}

/**
 * The VPS site serving `host`, if the VPS serves it: `null` = not the VPS's
 * (use Hostinger, as before), "error" = the VPS couldn't be asked and the
 * domain points at it, so no other host may be used instead.
 */
export async function vpsSiteFor(host: string): Promise<{ domain: string; site: VpsSite } | null | "error"> {
  if (!vpsConfigured()) return null;
  for (const candidate of candidatesOf(host)) {
    const site = await findVpsSite(candidate);
    if (site === "error") return (await pointsAtVps(candidate)) ? "error" : null;
    if (!site) continue;
    // on both hosts (a move in progress): the copy the DNS points at is the live one
    if (hostingerConfigured()) {
      const onHostinger = await findWebsite(candidate);
      if (onHostinger && onHostinger !== "error" && !(await pointsAtVps(candidate))) return null;
    }
    return { domain: candidate, site };
  }
  return null;
}
