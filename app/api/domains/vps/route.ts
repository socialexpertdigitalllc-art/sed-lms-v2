import { NextResponse } from "next/server";
import { requireDomains, domainsAuthError } from "@/lib/domains/guard";
import { isStaticVpsSite, listVpsSites, vpsConfigured, vpsServerIp, vpsSiteTypeLabel } from "@/lib/vps/client";
import { leadsByDomain, mapLimit, readVpsDns } from "@/lib/vps/linking";
import { isProtectedDomain } from "@/lib/site-studio/deploy/protected";

export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/domains/vps — Domains → On the VPS: every client site on the
 * CloudPanel VPS with its DNS (does it reach the VPS?), certificate and the
 * website (lead) it serves. Company sites (PROTECTED_DOMAINS, the staging
 * domain — the CloudPanel login and the agent itself) are left out.
 */
export async function GET() {
  const auth = await requireDomains("view");
  if ("error" in auth) return domainsAuthError(auth.error);
  const base = { ip: vpsServerIp(), canManage: auth.canManage };
  if (!vpsConfigured()) return NextResponse.json({ ...base, configured: false, sites: [] });

  const all = await listVpsSites();
  if (!all) return NextResponse.json({ error: "The VPS could not be reached — try again in a minute." }, { status: 502 });
  const sites = all.filter((s) => !isProtectedDomain(s.domain)).sort((a, b) => a.domain.localeCompare(b.domain));

  const [dns, leads] = await Promise.all([
    mapLimit(sites, 8, (s) => readVpsDns(s.domain, { ipv6: false })),
    leadsByDomain(auth.admin, sites.map((s) => s.domain)),
  ]);

  return NextResponse.json({
    ...base,
    configured: true,
    sites: sites.map((s, i) => ({
      domain: s.domain,
      label: vpsSiteTypeLabel(s),
      isStatic: isStaticVpsSite(s),
      ssl: s.ssl,
      dns: dns[i],
      leads: leads.get(s.domain.toLowerCase()) ?? [],
    })),
  });
}
