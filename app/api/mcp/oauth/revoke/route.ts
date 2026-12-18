import { createAdminClient } from "@/lib/supabase/admin";
import { authenticateClient, readForm } from "@/lib/mcp/oauth/clientAuth";
import { oauthError } from "@/lib/mcp/oauth/http";
import { revokeByToken } from "@/lib/mcp/oauth/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Claude signing out: ends the connection. A token nobody knows is already ended (RFC 7009). */
export async function POST(req: Request) {
  const form = await readForm(req);
  if (!form) return oauthError("invalid_request", "Send the request as a form.");
  const admin = createAdminClient();
  try {
    const auth = await authenticateClient(admin, req, form);
    if (!auth.ok) return auth.response;
    const token = form.get("token");
    if (token) await revokeByToken(admin, token, auth.client.clientId);
    return new Response(null, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    console.error("[mcp] revoke failed:", e);
    return oauthError("server_error", "The LMS could not answer just now. Try again.", 503);
  }
}
