import { NextResponse } from "next/server";
import { requireDomains, domainsAuthError } from "@/lib/domains/guard";
import { daConfigured } from "@/lib/template-engine/directadmin";
import { ensureVpsSsl, findVpsSite, isStaticVpsSite, vpsConfigured, vpsSiteTypeLabel } from "@/lib/vps/client";
import { pointDomainAtVps } from "@/lib/vps/dns";
import { dnsHostOf, leadsByDomain, missingRecords, readVpsDns } from "@/lib/vps/linking";
import { normalizeTargetDomain } from "@/lib/site-studio/deploy/transfer";
import { findOrTrackStaging, goLiveOnDomain, recordSiteOnDomain } from "@/lib/site-studio/deploy/golive";

export const runtime = "nodejs";
// creating the site, copying the files and the first SSL attempt
export const maxDuration = 600;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/domains/vps/link  body { domain, leadId, mode }
 *
 * Domains → On the VPS: make a domain the lead's website, on the VPS.
 *   mode "publish" (default) — the lead's staging site is copied onto the
 *     domain: the VPS site is created if needed, the files deployed, DNS we
 *     run is pointed, SSL issued, the lead's website link becomes the domain
 *     and the staging subdomain goes (goLiveOnDomain, as the board's Transfer).
 *   mode "record" — the website is already on the domain's VPS site (uploaded
 *     by hand): nothing is copied; the lead's link becomes the domain and SSL
 *     is issued if it has none.
 * DNS someone else runs (Squarespace, GoDaddy…) must already send the domain
 * and its www to the VPS — the records are added by hand first, so the lead's
 * link never goes to a domain that doesn't show the site.
 */
export async function POST(req: Request) {
  const auth = await requireDomains("manage");
  if ("error" in auth) return domainsAuthError(auth.error);
  if (!vpsConfigured()) return NextResponse.json({ error: "The VPS is not configured on this server." }, { status: 422 });

  const body = (await req.json().catch(() => ({}))) as { domain?: unknown; leadId?: unknown; mode?: unknown };
  const target = normalizeTargetDomain(body.domain, process.env.DA_DOMAIN ?? "");
  if (!target.ok) return NextResponse.json({ error: target.error }, { status: 422 });
  const domain = target.domain;
  if (typeof body.leadId !== "string" || !UUID.test(body.leadId)) return NextResponse.json({ error: "Pick the lead whose website this is" }, { status: 422 });
  const leadId = body.leadId;
  const mode = body.mode === "record" ? "record" : "publish";
  const { admin, userId } = auth;

  const { data: lead } = await admin.from("leads").select("id, business_name").eq("id", leadId).maybeSingle();
  if (!lead) return NextResponse.json({ error: "Lead not found" }, { status: 404 });
  const name = (lead as { business_name: string | null }).business_name ?? "This lead";

  // one website per domain
  const others = ((await leadsByDomain(admin, [domain])).get(domain) ?? []).filter((l) => l.id !== leadId);
  if (others.length) {
    return NextResponse.json({ error: `${domain} is already the website of ${others[0].business_name} — change that lead's website link first.` }, { status: 409 });
  }

  // DNS: ours (the link writes it) or already sending the domain and www here
  const host = await dnsHostOf(domain);
  if (!host.managedBy) {
    const dns = await readVpsDns(domain);
    if (!dns.ready) {
      const at = host.provider ? ` at ${host.provider}` : "";
      return NextResponse.json(
        { error: `Point ${domain}'s DNS at the VPS first${at}: ${missingRecords(dns).join("; ")}.`, dns },
        { status: 422 },
      );
    }
  }

  if (mode === "record") {
    const site = await findVpsSite(domain);
    if (site === "error") return NextResponse.json({ error: "The VPS could not be reached — try again." }, { status: 502 });
    if (!site) {
      return NextResponse.json({ error: `${domain} isn't on the VPS yet — choose "Copy the staging website" to create it.` }, { status: 422 });
    }
    if (host.managedBy) {
      // DNS we run: sent to the VPS before the lead's link moves to it
      const pointed = await pointDomainAtVps(domain).catch((e: unknown) => ({ ok: false as const, message: String(e) }));
      if (!pointed.ok) return NextResponse.json({ error: `Could not point ${domain}'s DNS at the VPS: ${pointed.message}` }, { status: 502 });
    }
    await recordSiteOnDomain({ admin, leadId, domain, actorId: userId, how: "marked_by_hand" });
    const ssl = site.ssl.type === "letsencrypt" ? "active" : ((await ensureVpsSsl(domain, 30).catch(() => null))?.status ?? null);
    await admin.from("activity_log").insert({
      user_id: userId,
      action: "domain.vps_linked",
      entity_type: "lead",
      entity_id: leadId,
      new_value: { domain, mode, site: vpsSiteTypeLabel(site), static: isStaticVpsSite(site), dns: host.managedBy ?? host.provider ?? "external", ssl },
    });
    return NextResponse.json({ mode, url: `https://${domain}`, ssl });
  }

  if (!daConfigured()) return NextResponse.json({ error: "DirectAdmin (the staging server) is not configured." }, { status: 422 });
  const staging = await findOrTrackStaging(admin, leadId, userId);
  if (!staging) {
    return NextResponse.json(
      {
        error: `${name} has no staging website to copy. If the website is already on ${domain}, choose "It's already on the domain".`,
      },
      { status: 422 },
    );
  }
  let result: Awaited<ReturnType<typeof goLiveOnDomain>>;
  try {
    result = await goLiveOnDomain({ admin, deploymentId: staging.id, domain, actorId: userId, leadId, hosting: "vps" });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error(`[vps-link] ${domain} for ${leadId} crashed: ${message}`);
    return NextResponse.json({ error: `Linking failed unexpectedly: ${message}` }, { status: 500 });
  }
  if (!result.ok) return NextResponse.json({ error: result.error, pending: result.pending ?? false }, { status: result.status });
  const { ok: _ok, ...payload } = result;
  void _ok;
  await admin.from("activity_log").insert({
    user_id: userId,
    action: "domain.vps_linked",
    entity_type: "lead",
    entity_id: leadId,
    new_value: { domain, mode, from: staging.url, dns: host.managedBy ?? host.provider ?? "external", ssl: result.ssl },
  });
  return NextResponse.json({ mode, ...payload });
}
