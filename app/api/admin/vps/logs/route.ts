import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/receipts/guard";
import { getVpsLogSources, getVpsLogs } from "@/lib/vps/monitor";

export const runtime = "nodejs";

/**
 * GET /api/admin/vps/logs                         -> the logs that can be read
 * GET /api/admin/vps/logs?source=&site=&lines=&q= -> the tail of one (secrets masked on the VPS)
 */
export async function GET(req: Request) {
  const auth = await requirePermission("admin.vps.view");
  if ("response" in auth) return auth.response;
  const sp = new URL(req.url).searchParams;
  const source = sp.get("source");
  if (!source) {
    const r = await getVpsLogSources();
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 502 });
    return NextResponse.json({ sources: r.data });
  }
  const lines = Math.max(10, Math.min(1000, Number(sp.get("lines")) || 200));
  const r = await getVpsLogs({ source, site: sp.get("site"), lines, q: sp.get("q") });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status >= 400 && r.status < 500 ? r.status : 502 });
  return NextResponse.json(r.data);
}
