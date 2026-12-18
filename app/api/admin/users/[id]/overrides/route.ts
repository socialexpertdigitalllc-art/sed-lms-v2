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

  const { permissionKey, isGranted, remove } = await req.json();
  if (!isKnownPermissionKey(permissionKey)) {
    return NextResponse.json({ error: "Unknown permission key" }, { status: 422 });
  }
  const admin = createAdminClient();

  // Connect Claude (MCP) stays inside Tech; taking it away is always allowed.
  if (permissionKey === MCP_PERMISSION && !remove && isGranted && !(await isTechMember(admin, id))) {
    return NextResponse.json({ error: MCP_TECH_ONLY_MESSAGE }, { status: 422 });
  }

  if (remove) {
    await admin
      .from("user_permission_overrides")
      .delete()
      .eq("user_id", id)
      .eq("permission_key", permissionKey);
  } else {
    const { error } = await admin.from("user_permission_overrides").upsert(
      { user_id: id, permission_key: permissionKey, is_granted: isGranted, granted_by: user.id },
      { onConflict: "user_id,permission_key" }
    );
    if (permissionKey === MCP_PERMISSION && isTechOnlyViolation(error)) {
      return NextResponse.json({ error: MCP_TECH_ONLY_MESSAGE }, { status: 422 });
    }
  }
  // The change must be live on this instance at once, not after the TTL.
  invalidateUserPermissions(id);

  return NextResponse.json({ ok: true });
}
