// The same document at the address RFC 9728 derives from /api/mcp: the one Claude asks for first.
import { oauthJson } from "@/lib/mcp/oauth/http";
import { protectedResourceMetadata } from "@/lib/mcp/oauth/metadata";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  return oauthJson(protectedResourceMetadata(), 200, { "Access-Control-Allow-Origin": "*" });
}
