import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveClient, type McpClient } from "./clients";
import { MCP_SCOPE, mcpResourceUrl } from "./config";
import { isAllowedRedirectUri, redirectUriMatches } from "./redirects";

/**
 * The connect request Claude opens in the browser. Anything that doesn't add
 * up is said on the page and NEVER redirected: the address to send people to
 * is the very thing that can't be trusted yet. SERVER ONLY.
 */

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  resource: string;
  scope: string;
}

export async function parseAuthorizeParams(
  admin: SupabaseClient,
  params: URLSearchParams,
): Promise<{ ok: true; value: AuthorizeParams; client: McpClient } | { ok: false; message: string }> {
  const no = (message: string) => ({ ok: false as const, message });
  if (params.get("response_type") !== "code") return no("This connection request is not one the LMS understands. Start again from Claude.");
  const codeChallenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) {
    return no("This connection request is missing its security code. Start again from Claude.");
  }
  const resource = (params.get("resource") || mcpResourceUrl()).replace(/\/+$/, "");
  if (resource !== mcpResourceUrl()) return no(`This request is for another address. In Claude, use ${mcpResourceUrl()}.`);
  const clientId = params.get("client_id") ?? "";
  const client = await resolveClient(admin, clientId);
  if (!client) return no("The LMS doesn't know the program asking to connect. Start again from Claude.");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!isAllowedRedirectUri(redirectUri) || !client.redirectUris.some((u) => redirectUriMatches(u, redirectUri))) {
    return no("Only Claude Code and the Claude app can connect to the LMS.");
  }
  // One scope exists; asking for others simply gets this one.
  return { ok: true, client, value: { clientId, redirectUri, state: params.get("state"), codeChallenge, resource, scope: MCP_SCOPE } };
}
