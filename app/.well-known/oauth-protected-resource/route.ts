import { oauthJson } from "@/lib/mcp/oauth/http";
import { protectedResourceMetadata } from "@/lib/mcp/oauth/metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Where to sign in for the LMS's MCP server (RFC 9728). Public. */
export async function GET() {
  return oauthJson(protectedResourceMetadata(), 200, { "Access-Control-Allow-Origin": "*" });
}
