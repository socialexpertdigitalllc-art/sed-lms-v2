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

/** A run that stopped halfway leaves a sign-in without a profile. */
async function findSignIn() {
  for (let page = 1; ; page++) {
    const { users } = must(await admin.auth.admin.listUsers({ page, perPage: 1000 }), "Looking for the sign-in");
    const found = users.find((u) => u.email?.toLowerCase() === email);
    if (found) return found.id;
    if (!users.length) throw new Error(`No sign-in found for ${email}`);
  }
}

const profile = must(await admin.from("profiles").select("id, is_active").eq("email", email).maybeSingle(), "Looking up the profile");
let id = profile?.id;
if (profile) {
  must(await admin.from("profiles").update({ full_name: NAME, display_name: NAME, is_system: true }).eq("id", id), "Saving the profile");
  // Deactivated is the emergency stop: only a person turns it off again.
  if (profile.is_active === false) console.log("It is deactivated, and stays so. Activate it in Admin -> Users.");
} else {
  const made = await admin.auth.admin.createUser({
    email,
    password: randomBytes(48).toString("base64url"),
    email_confirm: true,
    user_metadata: { full_name: NAME, display_name: NAME },
  });
  id = made.error?.code === "email_exists" ? await findSignIn() : must(made, "Creating the sign-in").user.id;
  must(
    await admin.from("profiles").insert({ id, email, username: "claude-mcp", full_name: NAME, display_name: NAME, is_active: true, is_system: true }),
    "Saving the profile",
  );
  console.log("Created the account.");
}

const dept = must(await admin.from("departments").select("id").eq("slug", "admin").single(), "Finding the Admin department");
const memberships = must(await admin.from("department_members").select("department_id").eq("user_id", id), "Reading its departments");
if (!memberships.some((m) => m.department_id === dept.id)) {
  must(await admin.from("department_members").insert({ department_id: dept.id, user_id: id }), "Joining Admin");
}
if (memberships.some((m) => m.department_id !== dept.id)) {
  must(await admin.from("department_members").delete().eq("user_id", id).neq("department_id", dept.id), "Leaving other departments");
}

// Claude holds every permission, and Admin doesn't have them all. Connecting
// Claude is for people only. One taken away on purpose stays away.
const all = must(await admin.from("permissions").select("key"), "Reading the permissions").map((p) => p.key);
const viaAdmin = must(await admin.from("department_permissions").select("permission_key").eq("department_id", dept.id), "Reading Admin's permissions").map((p) => p.permission_key);
const missing = all.filter((key) => key !== "mcp.access" && !viaAdmin.includes(key));
if (missing.length) {
  must(
    await admin
      .from("user_permission_overrides")
      .upsert(missing.map((permission_key) => ({ user_id: id, permission_key, is_granted: true })), { onConflict: "user_id,permission_key", ignoreDuplicates: true }),
    "Giving it the permissions Admin doesn't hold",
  );
}
console.log(`${NAME} is ready: ${id}`);
