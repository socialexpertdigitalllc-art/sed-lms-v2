import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { vpsConfigured } from "@/lib/vps/client";
import { actionNeedsTarget, isVpsAction, runVpsAction, VPS_ACTION_PERMISSION } from "@/lib/vps/monitor";

export const runtime = "nodejs";
export const maxDuration = 300;

/**
 * POST /api/admin/vps/actions {action, target} — one of the fixed maintenance
 * actions (lib/vps/monitor.ts VPS_ACTION_PERMISSION):
 *   admin.vps.manage: service.restart | service.reload | ssl.issue | f2b.unban
 *   admin.vps.power:  server.reboot | updates.install
 * The agent re-checks every target against its own allowlist. Each attempt is
 * written to the Activity Log (entity_type "vps") and to the agent's log with
 * the user's name.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const body = (await req.json().catch(() => null)) as { action?: unknown; target?: unknown } | null;
  const action = body?.action;
  if (!isVpsAction(action)) return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  const perms = await getUserPermissions(user.id);
  if (!perms.has(VPS_ACTION_PERMISSION[action])) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if (!vpsConfigured()) return NextResponse.json({ error: "The VPS agent is not configured" }, { status: 503 });

  const rawTarget = typeof body?.target === "string" ? body.target.trim() : "";
  if (actionNeedsTarget(action) && (!rawTarget || rawTarget.length > 253)) {
    return NextResponse.json({ error: "This action needs a target" }, { status: 400 });
  }
  const target = actionNeedsTarget(action) ? rawTarget : null;

  const admin = createAdminClient();
  const { data: profile } = await admin.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
  const actor = `${(profile as { display_name?: string | null } | null)?.display_name ?? "LMS user"} (${user.id.slice(0, 8)})`;

  const r = await runVpsAction(action, target, actor);
  const outcome = r.ok ? { ok: r.data.ok, message: r.data.message } : { ok: false, message: r.error };
  await admin.from("activity_log").insert({
    user_id: user.id,
    action: `vps.${action}`,
    entity_type: "vps",
    entity_id: null,
    new_value: { target, ...outcome },
  });

  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status >= 400 && r.status < 500 ? r.status : 502 });
  return NextResponse.json(r.data);
}
