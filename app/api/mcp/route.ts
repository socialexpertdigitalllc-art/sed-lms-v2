import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { authenticateMcpRequest } from "@/lib/mcp/authenticate";
import { createMcpServer } from "@/lib/mcp/server";
import { createAdminClient } from "@/lib/supabase/admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** The LMS as an MCP server (Streamable HTTP, one request at a time, no sessions). See docs/sops/claude-mcp.md. */
export async function POST(req: Request): Promise<Response> {
  const auth = await authenticateMcpRequest(req, createAdminClient());
  if (!auth.ok) return auth.response;
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await createMcpServer(auth.session).connect(transport);
  return transport.handleRequest(req);
}

// No server-to-client stream and no session to end.
const notAllowed = () => Response.json({ error: "Use POST." }, { status: 405, headers: { Allow: "POST" } });
export const GET = notAllowed;
export const DELETE = notAllowed;
