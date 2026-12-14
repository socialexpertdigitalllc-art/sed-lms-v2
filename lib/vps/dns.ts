// Point a client domain at the VPS: the apex A record at the VPS's IP and www
// as a CNAME to the apex, nothing proxied (Let's Encrypt validates the VPS
// directly). Any other A/AAAA/CNAME at the apex or www is removed — it would
// send some visitors (or Let's Encrypt over IPv6) to the old server. MX, TXT
// and every other name are left alone.
//
// A domain whose DNS someone else runs (the client's Squarespace, GoDaddy…)
// can't be written: it is fine once its records already send it here — a
// person added them by hand (Domains → On the VPS lists which).
import {
  cloudflareConfigured,
  createDnsRecord,
  deleteDnsRecord,
  findZone,
  listDnsRecords,
  updateDnsRecord,
} from "@/lib/cloudflare/client";
import { lookupA, planDns, planIsEmpty } from "@/lib/domains/dns";
import { deleteHostingerZoneRecords, findHostingerZone, hostingerConfigured, putHostingerZone, type HostingerZoneRecord } from "@/lib/hostinger/client";
import { vpsServerIp } from "./client";

export const VPS_RECORD_COMMENT = "SED LMS: points the client site at the VPS";

export type PointResult =
  /** "external": DNS SED doesn't run, already pointing at the VPS (nothing written) */
  | { ok: true; via: "cloudflare" | "hostinger" | "external"; changes: number }
  | { ok: false; message: string; /** no DNS of ours: someone must point it by hand */ manual?: boolean };

export async function pointDomainAtVps(domain: string): Promise<PointResult> {
  const d = domain.toLowerCase();
  const ip = vpsServerIp();

  if (cloudflareConfigured()) {
    const zone = await findZone(d);
    if (zone === "error") return { ok: false, message: "Cloudflare could not be read" };
    if (zone) {
      const records = await listDnsRecords(zone.id);
      if (!records) return { ok: false, message: "the Cloudflare DNS zone could not be read" };
      const plan = planDns(d, ip, records, VPS_RECORD_COMMENT);
      if (planIsEmpty(plan)) return { ok: true, via: "cloudflare", changes: 0 };
      // removals first: a CNAME can't be created while A/AAAA records share its name
      for (const r of plan.remove) {
        const res = await deleteDnsRecord(zone.id, r.id);
        if (!res.ok) return { ok: false, message: `could not remove ${r.what}: ${res.message ?? "failed"}` };
      }
      for (const u of plan.update) {
        const res = await updateDnsRecord(zone.id, u.id, u.rec);
        if (!res.ok) return { ok: false, message: `could not update ${u.from}: ${res.message ?? "failed"}` };
      }
      for (const c of plan.create) {
        const res = await createDnsRecord(zone.id, c);
        if (!res.ok) return { ok: false, message: `could not create ${c.type} ${c.name}: ${res.message ?? "failed"}` };
      }
      return { ok: true, via: "cloudflare", changes: plan.create.length + plan.update.length + plan.remove.length };
    }
  }

  if (hostingerConfigured()) {
    const zone = await findHostingerZone(d);
    if (zone) return pointHostingerZone(d, ip, zone);
  }
  // nothing of ours to write: done if the records added by hand already send it here
  if ((await lookupA(d))?.includes(ip)) return { ok: true, via: "external", changes: 0 };
  return { ok: false, manual: true, message: `${d}'s DNS is not managed by SED (Cloudflare or Hostinger) — point its A record at ${ip} by hand` };
}

/** Hostinger DNS (a domain registered there with its nameservers): same recipe. */
export async function pointHostingerZone(domain: string, ip: string, zone: HostingerZoneRecord[]): Promise<PointResult> {
  const at = (name: string, type: string) => zone.find((r) => r.name === name && r.type === type);
  const remove = (
    [
      ["@", "AAAA"],
      ["@", "CNAME"],
      ["www", "A"],
      ["www", "AAAA"],
    ] as const
  )
    .filter(([name, type]) => at(name, type))
    .map(([name, type]) => ({ name, type }));
  const apexA = at("@", "A");
  const www = at("www", "CNAME");
  const sets: { name: string; type: string; ttl: number; records: { content: string }[] }[] = [];
  if (!apexA || apexA.records.length !== 1 || apexA.records[0].content !== ip) {
    sets.push({ name: "@", type: "A", ttl: 300, records: [{ content: ip }] });
  }
  if (!www || www.records.length !== 1 || www.records[0].content.replace(/\.$/, "").toLowerCase() !== domain) {
    sets.push({ name: "www", type: "CNAME", ttl: 300, records: [{ content: domain }] });
  }
  if (remove.length) {
    const r = await deleteHostingerZoneRecords(domain, remove);
    if (!r.ok) return { ok: false, message: `could not remove the old records: ${r.message}` };
  }
  if (sets.length) {
    const r = await putHostingerZone(domain, sets);
    if (!r.ok) return { ok: false, message: `could not write the records: ${r.message}` };
  }
  return { ok: true, via: "hostinger", changes: remove.length + sets.length };
}
