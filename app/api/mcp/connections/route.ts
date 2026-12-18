import { NextResponse } from "next/server";
import { invalidateMcpAccess } from "@/lib/mcp/gate";
import { listConnections, revokeFamily } from "@/lib/mcp/oauth/tokens";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** A person's Claude connections: their own, or anyone's for whoever manages users. */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function caller() {
  const { data } = await (await createClient()).auth.getUser();
  return data.user;
}
const managesUsers = async (userId: string) => (await getUserPermissions(userId)).has("admin.users.edit");

export async function GET(req: Request) {
  const user = await caller();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const userId = new URL(req.url).searchParams.get("userId") || user.id;
  if (userId !== user.id && !(await managesUsers(user.id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return NextResponse.json({ connections: await listConnections(createAdminClient(), userId) });
}

export async function DELETE(req: Request) {
  const user = await caller();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const familyId = new URL(req.url).searchParams.get("familyId") ?? "";
  const missing = () => NextResponse.json({ error: "That connection no longer exists." }, { status: 404 });
  if (!UUID.test(familyId)) return missing();
  const admin = createAdminClient();
  const { data, error } = await admin.from("mcp_tokens").select("user_id").eq("family_id", familyId).limit(1).maybeSingle();
  if (error) return NextResponse.json({ error: "Could not end the connection. Try again." }, { status: 500 });
  const owner = data?.user_id as string | undefined;
  // Someone else's connection looks the same as none.
  if (!owner || (owner !== user.id && !(await managesUsers(user.id)))) return missing();
  await revokeFamily(admin, familyId);
  invalidateMcpAccess(owner);
  return NextResponse.json({ ok: true });
}
