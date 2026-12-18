import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkMcpAccess } from "@/lib/mcp/gate";
import { parseAuthorizeParams } from "@/lib/mcp/oauth/authorizeParams";
import { readForm } from "@/lib/mcp/oauth/clientAuth";
import { issueAuthCode } from "@/lib/mcp/oauth/codes";
import { mcpOrigin } from "@/lib/mcp/oauth/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const say = (message: string, status: number) => new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });

/** The person pressed Allow or Deny on /mcp/connect. */
export async function POST(req: Request) {
  // Only that page may post here: another site can't press Allow for someone.
  if (req.headers.get("origin") !== mcpOrigin()) return say("Open the connection page from Claude and try again.", 403);
  const { data } = await (await createClient()).auth.getUser();
  if (!data.user) return say("You are signed out. Start again from Claude.", 403);
  const form = await readForm(req);
  if (!form) return say("Start again from Claude.", 400);
  const admin = createAdminClient();
  const parsed = await parseAuthorizeParams(admin, form);
  if (!parsed.ok) return say(parsed.message, 400);
  const { value } = parsed;

  const back = new URL(value.redirectUri);
  if (value.state !== null) back.searchParams.set("state", value.state);
  back.searchParams.set("iss", mcpOrigin());
  if (form.get("decision") !== "allow") {
    back.searchParams.set("error", "access_denied");
  } else {
    const access = await checkMcpAccess(admin, data.user.id);
    if (!access.allowed) return say(access.reason, 403);
    back.searchParams.set("code", await issueAuthCode(admin, { ...value, userId: data.user.id }));
  }
  return new Response(null, { status: 303, headers: { Location: back.toString(), "Cache-Control": "no-store" } });
}
