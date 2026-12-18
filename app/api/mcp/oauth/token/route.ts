import { createAdminClient } from "@/lib/supabase/admin";
import { checkMcpAccess } from "@/lib/mcp/gate";
import { authenticateClient, readForm } from "@/lib/mcp/oauth/clientAuth";
import { touchClient } from "@/lib/mcp/oauth/clients";
import { redeemAuthCode } from "@/lib/mcp/oauth/codes";
import { oauthError, oauthJson } from "@/lib/mcp/oauth/http";
import { issueTokens, refreshTokens } from "@/lib/mcp/oauth/tokens";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Swaps a one-time code, or a refresh token, for a new pair of tokens (RFC 6749). */
export async function POST(req: Request) {
  const form = await readForm(req);
  if (!form) return oauthError("invalid_request", "Send the request as a form.");
  const admin = createAdminClient();
  try {
    const auth = await authenticateClient(admin, req, form);
    if (!auth.ok) return auth.response;
    const { clientId } = auth.client;
    const grant = form.get("grant_type");

    if (grant === "authorization_code") {
      const [code, redirectUri, codeVerifier] = ["code", "redirect_uri", "code_verifier"].map((k) => form.get(k));
      if (!code || !redirectUri || !codeVerifier) return oauthError("invalid_request", "code, redirect_uri and code_verifier are required.");
      const redeemed = await redeemAuthCode(admin, { code, clientId, redirectUri, codeVerifier, resource: form.get("resource") });
      if (!redeemed.ok) return oauthJson(redeemed.body, 400);
      const access = await checkMcpAccess(admin, redeemed.userId);
      if (!access.allowed) return oauthError("invalid_grant", access.reason);
      const tokens = await issueTokens(admin, { userId: redeemed.userId, clientId, scope: redeemed.scope, familyId: redeemed.familyId });
      await touchClient(admin, clientId);
      return oauthJson(tokens);
    }

    if (grant === "refresh_token") {
      const refreshToken = form.get("refresh_token");
      if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");
      const refreshed = await refreshTokens(admin, { refreshToken, clientId });
      return refreshed.ok ? oauthJson(refreshed.tokens) : oauthJson(refreshed.body, 400);
    }

    return oauthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
  } catch (e) {
    console.error("[mcp] token request failed:", e);
    return oauthError("server_error", "The LMS could not answer just now. Try again.", 500);
  }
}
