import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { MCP_PERMISSION } from "@/lib/permissions/techOnly";
import { mcpResourceUrl } from "@/lib/mcp/oauth/config";
import { listConnections } from "@/lib/mcp/oauth/tokens";
import { AccountForm } from "@/components/account/AccountForm";
import { ClaudeConnectionsCard } from "@/components/account/ClaudeConnectionsCard";

export default async function AccountPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase
    .from("profiles")
    .select("email, username, display_name, full_name")
    .eq("id", user.id)
    .single();

  // For whoever may connect Claude, and whoever still has a connection to end.
  const showClaude =
    (await getUserPermissions(user.id)).has(MCP_PERMISSION) ||
    (await listConnections(createAdminClient(), user.id).catch(() => [])).length > 0;

  return (
    <div>
      <h1 className="text-xl font-semibold text-text mb-1">My account</h1>
      <p className="text-sm text-text-muted mb-5">Manage your profile and password.</p>
      <AccountForm
        email={profile?.email ?? user.email ?? ""}
        username={profile?.username ?? ""}
        displayName={profile?.display_name ?? ""}
        fullName={profile?.full_name ?? ""}
      />
      {showClaude && (
        <div className="mt-5 max-w-2xl">
          <ClaudeConnectionsCard serverUrl={mcpResourceUrl()} />
        </div>
      )}
    </div>
  );
}
