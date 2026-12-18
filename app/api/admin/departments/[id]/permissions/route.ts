import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions, invalidateUserPermissions } from "@/lib/permissions/resolver";
import { isKnownPermissionKey } from "@/lib/permissions/constants";
import { isTechMember, isTechOnlyViolation, MCP_PERMISSION, MCP_TECH_ONLY_MESSAGE } from "@/lib/permissions/techOnly";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const perms = await getUserPermissions(user.id);
  if (!perms.has("admin.permissions.manage")) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { permissionKey, enabled } = await req.json();
  if (!isKnownPermissionKey(permissionKey)) {
    return NextResponse.json({ error: "Unknown permission key" }, { status: 422 });
  }
  const admin = createAdminClient();

  // Connect Claude (MCP) stays inside Tech; taking it away is always allowed.
  if (permissionKey === MCP_PERMISSION && enabled) {
    const { data: dept } = await admin.from("departments").select("slug").eq("id", id).maybeSingle();
    if (dept?.slug !== "tech") return NextResponse.json({ error: MCP_TECH_ONLY_MESSAGE }, { status: 422 });
  }

  if (enabled) {
    const { error } = await admin
      .from("department_permissions")
      .upsert(
        { department_id: id, permission_key: permissionKey, granted_by: user.id },
        { onConflict: "department_id,permission_key" }
      );
    if (permissionKey === MCP_PERMISSION && isTechOnlyViolation(error)) {
      return NextResponse.json({ error: MCP_TECH_ONLY_MESSAGE }, { status: 422 });
    }
  } else {
    await admin
      .from("department_permissions")
      .delete()
      .eq("department_id", id)
      .eq("permission_key", permissionKey);
  }

  // A department permission touches every member — drop everyone's cached set.
  invalidateUserPermissions();

  await admin.from("activity_log").insert({
    user_id: user.id,
    action: enabled ? "dept.permission.granted" : "dept.permission.revoked",
    entity_type: "department",
    entity_id: id,
    new_value: { permissionKey, enabled },
  });

  return NextResponse.json({ ok: true });
}
