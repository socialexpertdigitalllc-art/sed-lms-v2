import { createAdminClient } from "@/lib/supabase/admin";
import { registerClient } from "@/lib/mcp/oauth/clients";
import { oauthError, oauthJson } from "@/lib/mcp/oauth/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY = 16 * 1024;

/**
 * Claude introduces itself (RFC 7591). Open by design: registering gives no
 * access, only an id to ask a signed-in person with, and codes can only be
 * sent back to Claude.
 */
export async function POST(req: Request) {
  const text = await req.text();
  if (text.length > MAX_BODY) return oauthError("invalid_client_metadata", "That registration is too large.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return oauthError("invalid_client_metadata", "Send the registration as JSON.");
  }
  try {
    const result = await registerClient(createAdminClient(), body);
    return result.ok ? oauthJson(result.response, 201) : oauthJson(result.body, 400);
  } catch (e) {
    console.error("[mcp] register failed:", e);
    return oauthError("server_error", "The LMS could not save this. Try again.", 500);
  }
}
