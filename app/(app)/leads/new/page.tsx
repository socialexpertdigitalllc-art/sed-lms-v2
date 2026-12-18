import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { NewLeadForm } from "@/components/leads/NewLeadForm";

export default async function NewLeadPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const perms = await getUserPermissions(user.id);
  if (!perms.has("leads.create")) redirect("/leads");

  const canAssign = perms.has("leads.assign");
  const canSetStatus = perms.has("leads.set_status");

  // Only load the agent list when the user may actually assign to others.
  const { data: agents } = canAssign
    ? await supabase
        .from("profiles")
        .select("id, display_name")
        .eq("is_active", true)
        .eq("is_system", false)
        .order("display_name")
    : { data: [] };

  // Closing-department members for the "Closed by" picker (two FKs to profiles → must pin the FK).
  // Admin client: department_members RLS is "self or admin", which would return an
  // EMPTY list for regular users and reduce the picker to "Self".
  const admin = createAdminClient();
  const { data: closingDept } = await admin
    .from("departments")
    .select("id")
    .eq("slug", "closing")
    .single();
  let closingUsers: { id: string; display_name: string }[] = [];
  if (closingDept) {
    const { data: members } = await admin
      .from("department_members")
      .select("user_id, profiles!department_members_user_id_fkey(id, display_name)")
      .eq("department_id", closingDept.id);
    closingUsers = (members ?? [])
      .map((m: any) => ({ id: m.profiles?.id, display_name: m.profiles?.display_name }))
      .filter((u: any) => u.id);
  }

  // Active website add-ons for the offer picker.
  const { data: addons } = await supabase
    .from("website_addons")
    .select("id,label,price")
    .eq("is_active", true)
    .order("sort");

  return (
    <NewLeadForm
      agents={agents ?? []}
      canAssign={canAssign}
      canSetStatus={canSetStatus}
      salesUsers={closingUsers}
      addons={addons ?? []}
      currentUserId={user.id}
      canOverrideDuplicate={perms.has("leads.duplicate.override")}
    />
  );
}
