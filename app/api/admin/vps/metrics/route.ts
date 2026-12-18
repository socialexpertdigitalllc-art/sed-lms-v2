import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/receipts/guard";
import { getVpsMetrics, METRICS_RANGES, type MetricsRange } from "@/lib/vps/monitor";

export const runtime = "nodejs";

/** GET /api/admin/vps/metrics?range=1h|6h|24h|48h|7d — CPU, memory, load and disk history. */
export async function GET(req: Request) {
  const auth = await requirePermission("admin.vps.view");
  if ("response" in auth) return auth.response;
  const raw = new URL(req.url).searchParams.get("range") ?? "24h";
  if (!(METRICS_RANGES as string[]).includes(raw)) return NextResponse.json({ error: "Unknown range" }, { status: 400 });
  const r = await getVpsMetrics(raw as MetricsRange);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 502 });
  return NextResponse.json(r.data);
}
