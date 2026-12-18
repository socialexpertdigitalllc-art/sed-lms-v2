import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { assignHitlistCloser } from "@/lib/hitlist/closers";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * PUT /api/hitlist/:leadId/closer { closer_id: string | null } — assign a
 * HitList lead to a closer, or take it off one (lib/hitlist/closers.ts).
 * HitList managers only (hitlist.manage).
 */
export async function PUT(req: Request, { params }: { params: Promise<{ leadId: string }> }) {
  const { leadId } = await params;
  const body = (await req.json().catch(() => null)) as { closer_id?: unknown } | null;
  const closerId = body?.closer_id;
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
  const r = await assignHitlistCloser(createAdminClient(), { leadIds: [leadId], closerId, actorId: user.id });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  if (r.skipped.length) return NextResponse.json({ error: "That lead isn't on the HitList." }, { status: 409 });
  return NextResponse.json({ ok: true, closer_id: closerId });
}
