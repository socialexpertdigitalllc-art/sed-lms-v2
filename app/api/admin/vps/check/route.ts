import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { notify } from "@/lib/notifications/notify";
import { listVpsSites, vpsConfigured } from "@/lib/vps/client";
import { getVpsServices, getVpsSystem } from "@/lib/vps/monitor";
import { evaluateVps, processVpsCheck, supabaseAlertStore, type VpsNotifier } from "@/lib/vps/alerts";

export const runtime = "nodejs";
export const maxDuration = 120;

/**
 * POST /api/admin/vps/check — the VPS Monitor's alert sweep, called every
 * 5 minutes by the instrumentation poller (prod only). Same x-wge-secret
 * contract as the other processors, and like them it is in
 * lib/supabase/middleware.ts's public list. Problems and recoveries go out as
 * the "vps_alert" notification (admins by default; Admin → Notifications).
 */
export async function POST(req: Request) {
  const expected = process.env.WGE_PROCESSOR_SECRET;
  if (!expected) return NextResponse.json({ error: "WGE_PROCESSOR_SECRET is not configured" }, { status: 503 });
  if (req.headers.get("x-wge-secret") !== expected) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!vpsConfigured()) return NextResponse.json({ skipped: "VPS agent not configured" });

  const [system, services, sites] = await Promise.all([getVpsSystem(), getVpsServices(), listVpsSites()]);
  const reachable = system.ok || services.ok;
  const conditions = evaluateVps({
    reachable,
    error: system.ok ? undefined : system.error,
    system: system.ok ? system.data : null,
    services: services.ok ? services.data : null,
    sites,
  });

  const send: VpsNotifier = (n) =>
    notify("vps_alert", {}, { title: n.title, body: n.body, dedupKey: n.dedupKey, targetUrl: "/admin/vps" });
  const summary = await processVpsCheck(supabaseAlertStore(createAdminClient()), send, conditions, reachable);
  return NextResponse.json({ reachable, ...summary });
}
