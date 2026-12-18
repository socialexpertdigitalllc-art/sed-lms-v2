// Creates (or repairs) the "Claude (MCP)" account Claude makes changes as.
// Safe to run again: it only fixes what is missing.
//
//   node --env-file=.env.local scripts/create-claude-account.mjs
//
// Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, and migration
// 0108. The password is random and never shown: nobody signs in to this
// account. To stop every Claude connection at once, deactivate it in
// Admin → Users (see docs/sops/claude-mcp.md).
import { randomBytes } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first.");
  process.exit(1);
}
const email = (process.env.MCP_CLAUDE_EMAIL || "claude-mcp@lms.sedsolutions.online").trim().toLowerCase();
const NAME = "Claude (MCP)";
const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });

const must = ({ data, error }, what) => {
  if (error) throw new Error(`${what}: ${error.message}`);
  return data;
};

let id = must(await admin.from("profiles").select("id").eq("email", email).maybeSingle(), "Looking up the profile")?.id;
if (!id) {
  const made = await admin.auth.admin.createUser({
    email,
    password: randomBytes(48).toString("base64url"),
    email_confirm: true,
    user_metadata: { full_name: NAME, display_name: NAME },
  });
  id = must(made, "Creating the sign-in").user.id;
  console.log("Created the sign-in.");
}

must(
  await admin
    .from("profiles")
    .upsert({ id, email, full_name: NAME, display_name: NAME, is_active: true, is_system: true }, { onConflict: "id" }),
  "Saving the profile",
);

const dept = must(await admin.from("departments").select("id").eq("slug", "admin").single(), "Finding the Admin department");
const memberships = must(await admin.from("department_members").select("department_id").eq("user_id", id), "Reading its departments");
if (!memberships.some((m) => m.department_id === dept.id)) {
  must(await admin.from("department_members").insert({ department_id: dept.id, user_id: id }), "Joining Admin");
}
if (memberships.some((m) => m.department_id !== dept.id)) {
  must(await admin.from("department_members").delete().eq("user_id", id).neq("department_id", dept.id), "Leaving other departments");
}
console.log(`${NAME} is ready: ${id}`);
