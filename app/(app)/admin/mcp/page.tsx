import { redirect } from "next/navigation";
import { McpAuditTable, type McpAuditRow } from "@/components/admin/McpAuditTable";
import { PageHeader } from "@/components/common/Panel";
import { MCP_TOOLS } from "@/lib/mcp/tools";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Everything Claude did in the LMS, and for whom. See docs/sops/claude-mcp.md. */
export default async function McpAuditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { data: auth } = await (await createClient()).auth.getUser();
  if (!auth.user) redirect("/login");
  if (!(await getUserPermissions(auth.user.id)).has("admin.logs.view")) redirect("/dashboard");

  const query = await searchParams;
  const person = typeof query.person === "string" && UUID.test(query.person) ? query.person : "";
  const tools = MCP_TOOLS.map((t) => t.name).sort();
  const tool = typeof query.tool === "string" && tools.includes(query.tool) ? query.tool : "";

  const admin = createAdminClient();
  let calls = admin.from("mcp_audit").select("id, user_id, tool, ok, summary, duration_ms, created_at").order("created_at", { ascending: false }).limit(200);
  if (person) calls = calls.eq("user_id", person);
  if (tool) calls = calls.eq("tool", tool);
  const [{ data: rows, error }, { data: connected }, { data: profiles }] = await Promise.all([
    calls,
    admin.from("mcp_tokens").select("user_id"),
    admin.from("profiles").select("id, display_name"),
  ]);
  if (error) throw new Error(`Could not read Claude's activity: ${error.message}`);

  const nameById = Object.fromEntries((profiles ?? []).map((p) => [p.id as string, (p.display_name as string | null) ?? "Unnamed"]));
  // Anyone who ever connected, or whose calls are on the page.
  const people = [...new Set([...(connected ?? []), ...(rows ?? [])].map((r) => r.user_id as string | null).filter((id): id is string => Boolean(id)))].sort((a, b) =>
    (nameById[a] ?? "").localeCompare(nameById[b] ?? ""),
  );

  return (
    <div className="space-y-5">
      <PageHeader title="Claude (MCP)" description="What Claude read and changed in the LMS, and who asked for it. The latest 200." />
      <McpAuditTable rows={(rows ?? []) as McpAuditRow[]} nameById={nameById} people={people} tools={tools} person={person} tool={tool} />
    </div>
  );
}
