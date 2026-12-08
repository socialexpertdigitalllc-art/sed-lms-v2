import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/receipts/guard";
import { createAdminClient } from "@/lib/supabase/admin";
import { listVpsSites, vpsConfigured, vpsServerIp } from "@/lib/vps/client";
import { getVpsServices, getVpsSiteStats, getVpsSystem } from "@/lib/vps/monitor";

export const runtime = "nodejs";

/**
 * GET /api/admin/vps/overview — everything the VPS Monitor's main tabs show,
 * fetched from the agent in parallel (the page polls this every 30 s): the
 * system snapshot, services, sites with their traffic, and recent alerts.
 * A part the agent couldn't answer comes back null with its error.
 */
export async function GET() {
  const auth = await requirePermission("admin.vps.view");
  if ("response" in auth) return auth.response;
  if (!vpsConfigured()) return NextResponse.json({ configured: false });

  const [system, services, sites, stats] = await Promise.all([getVpsSystem(), getVpsServices(), listVpsSites(), getVpsSiteStats()]);
  const statsByDomain = new Map(stats.ok ? stats.data.map((s) => [s.domain, s]) : []);
  const { data: alerts } = await createAdminClient()
    .from("vps_alerts")
    .select("id, key, severity, title, body, first_seen, last_seen, notified_at, resolved_at")
    .order("first_seen", { ascending: false })
    .limit(50);

  return NextResponse.json({
    configured: true,
    serverIp: vpsServerIp(),
    fetchedAt: new Date().toISOString(),
    system: system.ok ? system.data : null,
    systemError: system.ok ? null : system.error,
    services: services.ok ? services.data : null,
    servicesError: services.ok ? null : services.error,
    sites: sites
      ? sites.map((s) => ({ ...s, disk_bytes: statsByDomain.get(s.domain)?.disk_bytes ?? null, traffic: statsByDomain.get(s.domain)?.traffic ?? null }))
      : null,
    sitesError: sites ? (stats.ok ? null : `traffic unavailable: ${stats.error}`) : "the VPS's site list could not be read",
    alerts: alerts ?? [],
  });
}
