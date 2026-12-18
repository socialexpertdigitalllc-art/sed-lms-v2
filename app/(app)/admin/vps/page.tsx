import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { vpsConfigured, vpsServerIp } from "@/lib/vps/client";
import { VpsMonitor } from "@/components/admin/vps/VpsMonitor";

export default async function VpsMonitorPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");
  const perms = await getUserPermissions(user.id);
  if (!perms.has("admin.vps.view")) redirect("/dashboard");

  if (!vpsConfigured()) {
    return (
      <div>
        <h1 className="text-xl font-semibold text-text mb-2">VPS Monitor</h1>
        <p className="text-sm text-text-muted">
          The VPS agent isn&apos;t configured on this server: set <code>VPS_AGENT_URL</code> and <code>VPS_AGENT_TOKEN</code>.
        </p>
      </div>
    );
  }

  return (
    <VpsMonitor
      serverIp={vpsServerIp()}
      canManage={perms.has("admin.vps.manage")}
      canPower={perms.has("admin.vps.power")}
    />
  );
}
