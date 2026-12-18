import type { SupabaseClient } from "@supabase/supabase-js";
import { storedClient, verifyClientSecret, type McpClient } from "./clients";
import { oauthError } from "./http";

/** Which client is calling the token or revoke endpoint, its secret checked when it has one. SERVER ONLY. */

function basicCredentials(header: string | null): { id: string; secret: string } | null {
  const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header ?? "");
  if (!m) return null;
  const [id, ...rest] = Buffer.from(m[1], "base64").toString("utf8").split(":");
  try {
    return { id: decodeURIComponent(id), secret: decodeURIComponent(rest.join(":")) };
  } catch {
    return null;
  }
}

export async function authenticateClient(
  admin: SupabaseClient,
  req: Request,
  form: URLSearchParams,
): Promise<{ ok: true; client: McpClient } | { ok: false; response: Response }> {
  const basic = basicCredentials(req.headers.get("authorization"));
  const client = await storedClient(admin, basic?.id ?? form.get("client_id") ?? "");
  const known = client && (client.authMethod === "none" || verifyClientSecret(client, basic?.secret ?? form.get("client_secret")));
  if (known) return { ok: true, client };
  return {
    ok: false,
    response: oauthError("invalid_client", "This client is not known to the LMS. Connect again.", 401, basic ? { "WWW-Authenticate": 'Basic realm="SED LMS"' } : {}),
  };
}

/** The endpoints take form posts only; null for anything else. */
export async function readForm(req: Request): Promise<URLSearchParams | null> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(req.headers.get("content-type") ?? "")) return null;
  const text = await req.text();
  return text.length > 16 * 1024 ? null : new URLSearchParams(text);
}
