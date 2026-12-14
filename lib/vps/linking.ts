// Domains → On the VPS: the client domains hosted on the CloudPanel VPS, the
// website (lead) each one serves, and what a domain still needs before a
// website can be put on it.
//
// A domain's DNS is either SED's (a zone on the Cloudflare account, or
// Hostinger DNS) — linking writes the records itself, as go-live always has —
// or the client's own (Squarespace, GoDaddy…), where a person adds the two
// records by hand:
//   A      @    -> the VPS's IP
//   CNAME  www  -> the domain
// and any AAAA (IPv6) record goes, or some visitors — and Let's Encrypt — would
// reach another server. MX and TXT (email) are never touched.
import type { SupabaseClient } from "@supabase/supabase-js";
import { cloudflareConfigured, findZone } from "@/lib/cloudflare/client";
import { findHostingerZone, hostingerConfigured } from "@/lib/hostinger/client";
import { lookupA, lookupAAAA, lookupNS } from "@/lib/domains/dns";
import { siteHostFrom } from "@/lib/site-studio/deploy/liveFiles";
import { subFromWebsiteLink } from "@/lib/template-engine/directadmin";
import { vpsServerIp } from "./client";

// ---------------------------------------------------------------------------
// the records

export interface VpsRecordCheck {
  type: "A" | "CNAME";
  /** as DNS hosts ask for it: "@" is the domain itself */
  host: "@" | "www";
  value: string;
  /** the name already resolves to the VPS, and only to it */
  ok: boolean;
  /** what the name resolves to now (A records, through any CNAME); null = the lookup failed */
  current: string[] | null;
}

export interface VpsDnsCheck {
  records: VpsRecordCheck[];
  /** IPv6 records to delete: they send some visitors (and Let's Encrypt) to another server */
  remove: { type: "AAAA"; host: "@" | "www"; value: string }[];
  /** the domain and its www reach the VPS and nothing else: a website can go on it */
  ready: boolean;
}

/** The records a domain needs for the VPS, each with whether it's in place. Pure. */
export function vpsDnsCheck(
  domain: string,
  ip: string,
  found: { apex: string[] | null; www: string[] | null; apex6?: string[] | null; www6?: string[] | null },
): VpsDnsCheck {
  const only = (ips: string[] | null) => Boolean(ips && ips.length > 0 && ips.every((x) => x === ip));
  const records: VpsRecordCheck[] = [
    { type: "A", host: "@", value: ip, ok: only(found.apex), current: found.apex },
    { type: "CNAME", host: "www", value: domain, ok: only(found.www), current: found.www },
  ];
  // www's AAAA answer follows its CNAME to the apex: list only what is www's own
  const apex6 = found.apex6 ?? [];
  const remove: VpsDnsCheck["remove"] = [
    ...apex6.map((value) => ({ type: "AAAA" as const, host: "@" as const, value })),
    ...(found.www6 ?? []).filter((v) => !apex6.includes(v)).map((value) => ({ type: "AAAA" as const, host: "www" as const, value })),
  ];
  return { records, remove, ready: records.every((r) => r.ok) && remove.length === 0 };
}

/** The domain's public DNS against the VPS. `ipv6: false` skips the AAAA lookups (the list view). */
export async function readVpsDns(domain: string, opts: { ipv6?: boolean } = {}): Promise<VpsDnsCheck> {
  const d = domain.toLowerCase();
  const ipv6 = opts.ipv6 ?? true;
  const [apex, www, apex6, www6] = await Promise.all([
    lookupA(d),
    lookupA(`www.${d}`),
    ipv6 ? lookupAAAA(d) : Promise.resolve(null),
    ipv6 ? lookupAAAA(`www.${d}`) : Promise.resolve(null),
  ]);
  return vpsDnsCheck(d, vpsServerIp(), { apex, www, apex6, www6 });
}

/** One line per record still to fix, for an error message. */
export function missingRecords(check: VpsDnsCheck): string[] {
  return [
    ...check.records.filter((r) => !r.ok).map((r) => `${r.type} ${r.host} → ${r.value}${r.current?.length ? ` (now ${r.current.join(", ")})` : ""}`),
    ...check.remove.map((r) => `delete AAAA ${r.host} ${r.value}`),
  ];
}

// ---------------------------------------------------------------------------
// who runs the domain's DNS

export interface DnsHost {
  /** SED runs it: linking writes the records. null = someone else does — they're added by hand. */
  managedBy: "cloudflare" | "hostinger" | null;
  nameservers: string[] | null;
  /** "Squarespace", "GoDaddy"… from the nameservers; null = not recognised */
  provider: string | null;
}

const PROVIDERS: [RegExp, string][] = [
  [/(^|\.)squarespacedns\.com$/, "Squarespace"],
  [/(^|\.)domaincontrol\.com$/, "GoDaddy"],
  [/(^|\.)registrar-servers\.com$/, "Namecheap"],
  [/(^|\.)googledomains\.com$/, "Google Domains"],
  [/(^|\.)wixdns\.net$/, "Wix"],
  [/(^|\.)awsdns-[0-9]+\./, "Amazon Route 53"],
  [/(^|\.)name\.com$/, "Name.com"],
  [/(^|\.)ui-dns\.(com|org|de|biz)$/, "IONOS"],
  [/(^|\.)bluehost\.com$/, "Bluehost"],
  [/(^|\.)hostgator\.com$/, "HostGator"],
  [/(^|\.)dns-parking\.com$/, "Hostinger"],
  [/(^|\.)ns\.cloudflare\.com$/, "Cloudflare"],
];

/** A DNS host's name from its nameservers. Pure. */
export function dnsProviderOf(nameservers: string[] | null): string | null {
  for (const [re, name] of PROVIDERS) if (nameservers?.some((n) => re.test(n))) return name;
  return null;
}

/**
 * Who runs the domain's DNS. SED's only when its nameservers are Cloudflare's
 * and the zone is on our account, or Hostinger's and Hostinger has its zone —
 * a zone on our side the world doesn't ask is not the DNS. With no answer for
 * the nameservers, the zone alone decides (as go-live does).
 */
export async function dnsHostOf(domain: string): Promise<DnsHost> {
  const d = domain.toLowerCase();
  const nameservers = await lookupNS(d);
  const provider = dnsProviderOf(nameservers);
  const known = nameservers !== null && nameservers.length > 0;
  let managedBy: DnsHost["managedBy"] = null;
  if (cloudflareConfigured() && (!known || provider === "Cloudflare")) {
    const zone = await findZone(d);
    if (zone && zone !== "error") managedBy = "cloudflare";
  }
  if (!managedBy && hostingerConfigured() && (!known || provider === "Hostinger")) {
    if (await findHostingerZone(d)) managedBy = "hostinger";
  }
  return { managedBy, nameservers, provider };
}

// ---------------------------------------------------------------------------
// the websites (leads) on the domains

export type LinkedLead = { id: string; business_name: string };

const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/** The bare domain a website link is on ("https://www.x.com/about" → "x.com"), or null. */
export function apexOfLink(link: string | null | undefined): string | null {
  const host = siteHostFrom(link ?? "");
  return host ? host.replace(/^www\./, "") : null;
}

/** The leads whose website link is on each of these domains (www, a path, http… all count). */
export async function leadsByDomain(admin: SupabaseClient, domains: string[]): Promise<Map<string, LinkedLead[]>> {
  const wanted = [...new Set(domains.map((d) => d.toLowerCase()).filter((d) => HOST.test(d)))];
  const out = new Map<string, LinkedLead[]>();
  for (let i = 0; i < wanted.length; i += 25) {
    const chunk = wanted.slice(i, i + 25);
    const { data } = await admin
      .from("leads")
      .select("id, business_name, website_link")
      .or(chunk.map((d) => `website_link.ilike.*${d}*`).join(","));
    for (const row of (data ?? []) as { id: string; business_name: string | null; website_link: string | null }[]) {
      const apex = apexOfLink(row.website_link);
      if (!apex || !chunk.includes(apex)) continue;
      const list = out.get(apex) ?? [];
      list.push({ id: row.id, business_name: row.business_name ?? "Lead" });
      out.set(apex, list);
    }
  }
  return out;
}

export type LeadForLink = {
  id: string;
  business_name: string;
  status: string | null;
  website_link: string | null;
  /** the staging site (a DA_DOMAIN subdomain) a link would copy; null = none to copy */
  staging: string | null;
};

/** Leads to pick from by business name (the most recently changed first without a search). */
export async function searchLeadsForLink(admin: SupabaseClient, query: string): Promise<LeadForLink[]> {
  const q = query.trim().slice(0, 80);
  let req = admin.from("leads").select("id, business_name, status, website_link").order("updated_at", { ascending: false }).limit(25);
  if (q) req = req.ilike("business_name", `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const { data } = await req;
  const leads = (data ?? []) as { id: string; business_name: string | null; status: string | null; website_link: string | null }[];
  if (!leads.length) return [];

  const daDomain = process.env.DA_DOMAIN ?? "";
  // links are often typed without the scheme ("ggtile.dmviral.com")
  const isStaging = (url: string | null | undefined) => {
    const host = siteHostFrom(url ?? "");
    return Boolean(host && subFromWebsiteLink(`https://${host}`, daDomain));
  };
  // a lead's live staging site may be tracked on the board while its link already moved on
  const { data: deployments } = await admin
    .from("studio_deployments")
    .select("lead_id, url")
    .in(
      "lead_id",
      leads.map((l) => l.id),
    )
    .eq("status", "live");
  const tracked = new Map<string, string>();
  for (const d of (deployments ?? []) as { lead_id: string | null; url: string }[]) {
    if (d.lead_id && isStaging(d.url) && !tracked.has(d.lead_id)) tracked.set(d.lead_id, d.url);
  }
  return leads.map((l) => ({
    id: l.id,
    business_name: l.business_name ?? "Lead",
    status: l.status,
    website_link: l.website_link,
    staging: tracked.get(l.id) ?? (isStaging(l.website_link) ? l.website_link : null),
  }));
}

/** Run `fn` over the items with at most `limit` at a time, results in order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
