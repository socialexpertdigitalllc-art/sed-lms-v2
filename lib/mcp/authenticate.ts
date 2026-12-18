import type { SupabaseClient } from "@supabase/supabase-js";
import { ClaudeAccountMissing, getClaudeAccount } from "./claudeAccount";
import { cachedMcpAccess } from "./gate";
import { MCP_SCOPE, mcpOrigin, protectedResourceMetadataUrl } from "./oauth/config";
import { verifyAccessToken } from "./oauth/tokens";
import type { McpSession } from "./session";

/**
 * Who is calling /api/mcp: a live token, held by someone who still may use it.
 * The 401 tells Claude where to sign in (RFC 9728). SERVER ONLY.
 */

const NO_STORE = { "Cache-Control": "no-store" };
const refuse = (status: number, error: string, headers: Record<string, string> = {}) => ({
  ok: false as const,
  response: Response.json({ error }, { status, headers: { ...NO_STORE, ...headers } }),
});

const signIn = (tokenSent: boolean) =>
  refuse(401, tokenSent ? "This sign-in is no longer valid. Connect again." : "Sign in to the LMS to use this.", {
    "WWW-Authenticate": [`Bearer resource_metadata="${protectedResourceMetadataUrl()}"`, `scope="${MCP_SCOPE}"`, ...(tokenSent ? ['error="invalid_token"'] : [])].join(", "),
  });

export async function authenticateMcpRequest(req: Request, admin: SupabaseClient): Promise<{ ok: true; session: McpSession } | { ok: false; response: Response }> {
  // Only a browser sends Origin; no other site's page may talk to this.
  const origin = req.headers.get("origin");
  if (origin && ![mcpOrigin(), "https://claude.ai", "https://claude.com"].includes(origin)) return refuse(403, "Requests from this site aren't allowed.");

  const token = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (!token) return signIn(false);
  try {
    const held = await verifyAccessToken(admin, token);
    if (!held) return signIn(true);
    const access = await cachedMcpAccess(admin, held.userId);
    if (!access.allowed) return refuse(403, access.reason);
    const claude = await getClaudeAccount(admin);
    return {
      ok: true,
      session: {
        person: { id: held.userId, displayName: access.displayName },
        tokenId: held.tokenId,
        familyId: held.familyId,
        clientId: held.clientId,
        claude,
        origin: mcpOrigin(),
      },
    };
  } catch (e) {
    if (e instanceof ClaudeAccountMissing) return refuse(503, e.message);
    console.error("[mcp] could not check a request:", e);
    return refuse(503, "The LMS could not check this connection. Try again in a moment.");
  }
}
