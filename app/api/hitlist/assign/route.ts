import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { assignHitlistCloser, MAX_BULK_ASSIGN } from "@/lib/hitlist/closers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/hitlist/assign { lead_ids: string[], closer_id: string | null } —
 * assign many HitList leads to one closer at once (or unassign them).
 * HitList managers only (hitlist.manage). Leads not on the HitList are skipped.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { lead_ids?: unknown; closer_id?: unknown } | null;
  const leadIds = Array.isArray(body?.lead_ids) ? body!.lead_ids.filter((x): x is string => typeof x === "string") : [];
  const closerId = body?.closer_id;
  if (!leadIds.length) return NextResponse.json({ error: "lead_ids must list at least one lead." }, { status: 400 });
  if (leadIds.length > MAX_BULK_ASSIGN) return NextResponse.json({ error: `At most ${MAX_BULK_ASSIGN} leads at a time.` }, { status: 400 });
  if (closerId !== null && (typeof closerId !== "string" || !closerId)) {
    return NextResponse.json({ error: "closer_id must be a closer's id, or null to unassign." }, { status: 400 });
  }
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!(await getUserPermissions(user.id)).has("hitlist.manage")) {
    return NextResponse.json({ error: "Only admins can assign HitList leads." }, { status: 403 });
  }
  const r = await assignHitlistCloser(createAdminClient(), { leadIds, closerId, actorId: user.id });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ ok: true, assigned: r.assigned.length, skipped: r.skipped.length });
}
