import { NextResponse } from "next/server";
import { requireDomains, domainsAuthError } from "@/lib/domains/guard";
import { findVpsSite, isStaticVpsSite, vpsConfigured, vpsServerIp, vpsSiteTypeLabel } from "@/lib/vps/client";
import { dnsHostOf, leadsByDomain, readVpsDns } from "@/lib/vps/linking";
import { normalizeTargetDomain } from "@/lib/site-studio/deploy/transfer";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * POST /api/domains/vps/check  body { domain }
 *
 * Before a domain is linked to a website on the VPS: is it on the VPS already,
 * who runs its DNS, which of the records it needs are in place (and which
 * IPv6 records must go), and which website it serves now. `canLink`: SED runs
 * the DNS (linking writes the records), or the records added by hand already
 * send the domain and its www to the VPS.
 */
export async function POST(req: Request) {
  const auth = await requireDomains("manage");
  if ("error" in auth) return domainsAuthError(auth.error);
  if (!vpsConfigured()) return NextResponse.json({ error: "The VPS is not configured on this server." }, { status: 422 });

  const body = (await req.json().catch(() => ({}))) as { domain?: unknown };
  const target = normalizeTargetDomain(body.domain, process.env.DA_DOMAIN ?? "");
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: 422 });
  const domain = target.domain;

  const [site, dns, host, leads] = await Promise.all([
    findVpsSite(domain),
    readVpsDns(domain),
    dnsHostOf(domain),
    leadsByDomain(auth.admin, [domain]),
  ]);

  return NextResponse.json({
    domain,
    ip: vpsServerIp(),
    vpsUnreachable: site === "error",
    site:
      site && site !== "error"
        ? { label: vpsSiteTypeLabel(site), isStatic: isStaticVpsSite(site), ssl: site.ssl }
        : null,
    dns,
    host,
    leads: leads.get(domain) ?? [],
    canLink: host.managedBy !== null || dns.ready,
  });
}
