import { recordCall } from "../audit";
import { actionTools } from "./actions";
import { sedAiTools } from "./sedai";
import { sqlTool } from "./sql";
import { tableTools } from "./tables";
import { McpToolError, type McpCallAudit, type McpCallContext, type McpTool } from "./types";
import { writeTableTool } from "./write";

/** Everything Claude can do in the LMS, and the one way a call is run: always answered, always written down. SERVER ONLY. */

export const MCP_TOOLS: McpTool[] = [...sedAiTools(), ...tableTools(), sqlTool(), ...actionTools(), writeTableTool()];
const BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));

/** Past this a result only floods the conversation; Claude is told to ask for less. */
export const MAX_RESULT_CHARS = 60_000;

export interface McpCallResult {
  // The SDK's result type is open-ended.
  [key: string]: unknown;
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

export async function runMcpTool(name: string, args: unknown, ctx: McpCallContext): Promise<McpCallResult> {
  const started = performance.now();
  const finish = async (ok: boolean, text: string, summary: string, audit?: McpCallAudit): Promise<McpCallResult> => {
    await recordCall(ctx.admin, { session: ctx.session, tool: name, args, ok, summary, durationMs: performance.now() - started, ...audit });
    const shown = text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}… [truncated — ask for a narrower slice]` : text;
    return { content: [{ type: "text", text: shown }], ...(ok ? {} : { isError: true }) };
  };

  const tool = BY_NAME.get(name);
  if (!tool) return finish(false, `There is no tool called "${name}".`, "Unknown tool");
  const given = args ?? {};
  if (typeof given !== "object" || Array.isArray(given)) return finish(false, "The arguments must be a JSON object.", "Invalid arguments");
  try {
    const out = await tool.run(given as Record<string, unknown>, ctx);
    return await finish(true, JSON.stringify(out.data) ?? "null", out.summary, out.audit);
  } catch (e) {
    if (e instanceof McpToolError) return finish(false, e.message, e.message, e.audit);
    console.error(`[mcp] ${name} failed:`, e);
    return finish(false, "This failed on the server.", "Failed on the server");
  }
}
