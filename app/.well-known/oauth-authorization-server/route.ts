import { oauthJson } from "@/lib/mcp/oauth/http";
import { authorizationServerMetadata } from "@/lib/mcp/oauth/metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** How to sign in to the LMS from Claude (RFC 8414). Public. */
export async function GET() {
  return oauthJson(authorizationServerMetadata(), 200, { "Access-Control-Allow-Origin": "*" });
}
