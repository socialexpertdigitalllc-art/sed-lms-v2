import { NextResponse } from "next/server";
import { requirePermission } from "@/lib/receipts/guard";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";

/** GET /api/admin/vps/activity — the last 100 VPS actions taken from the LMS, with who took them. */
export async function GET() {
  const auth = await requirePermission("admin.vps.view");
  if ("response" in auth) return auth.response;
  const admin = createAdminClient();
  const { data: rows } = await admin
    .from("activity_log")
    .select("id, user_id, action, new_value, created_at")
    .eq("entity_type", "vps")
    .order("created_at", { ascending: false })
    .limit(100);
  const ids = [...new Set((rows ?? []).map((r) => r.user_id).filter((x): x is string => Boolean(x)))];
  const { data: profiles } = ids.length
    ? await admin.from("profiles").select("id, display_name").in("id", ids)
    : { data: [] as { id: string; display_name: string | null }[] };
  const names = new Map((profiles ?? []).map((p) => [p.id, p.display_name]));
  return NextResponse.json({
    actions: (rows ?? []).map((r) => ({ ...r, user_name: (r.user_id && names.get(r.user_id)) || "Unknown user" })),
  });
}
