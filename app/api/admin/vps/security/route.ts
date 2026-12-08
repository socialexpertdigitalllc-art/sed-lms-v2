import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/receipts/guard";
import { getVpsSecurity } from "@/lib/vps/monitor";

export const runtime = "nodejs";

/** GET /api/admin/vps/security — fail2ban, SSH logins and failures, firewall rules, sshd settings. */
export async function GET() {
  const auth = await requirePermission("admin.vps.view");
  if ("response" in auth) return auth.response;
  const r = await getVpsSecurity();
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 502 });
  return NextResponse.json(r.data);
}
