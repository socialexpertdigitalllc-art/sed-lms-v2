import { ALL_TOOLS } from "@/lib/assistant/tools";
import { ToolError } from "@/lib/assistant/tools/types";
import { asClaude, buildToolContext } from "../context";
import { McpToolError, type McpTool } from "./types";

/**
 * SED AI's own read tools, offered to Claude as they are: they know the
 * business (what counts as closed, whose lead it is, company time). They run
 * as the Claude (MCP) account, so they read everything. SERVER ONLY.
 */

export const REEXPOSED_TOOL_NAMES = [
  "get_pipeline_summary",
  "breakdown_leads",
  "search_leads",
  "get_lead_details",
  "analyze_follow_ups",
  "get_team_performance",
  "get_tickets_overview",
  "get_pre_leads_overview",
  "get_team_activity",
  "describe_data",
  "query_data",
  "calculate",
  "find_records",
  "check_domain",
  "read_business_link",
] as const;

const OUTSIDE = new Set<string>(["check_domain", "read_business_link"]);

export function sedAiTools(): McpTool[] {
  return REEXPOSED_TOOL_NAMES.map((name) => {
    const tool = ALL_TOOLS.find((t) => t.name === name);
    if (!tool) throw new Error(`SED AI has no tool called ${name}`);
    return {
      name,
      title: name.replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase()),
      description: tool.description,
      inputSchema: tool.parameters,
      annotations: { readOnlyHint: true, openWorldHint: OUTSIDE.has(name) },
      run: (args, { session }) =>
        asClaude(session, async (ctx) => {
          if (!tool.available(ctx.perms)) throw new McpToolError("The Claude (MCP) account doesn't have the permission this needs. Check that it is in the Admin department.");
          try {
            return await tool.run(args, buildToolContext(ctx));
          } catch (e) {
            if (e instanceof ToolError) throw new McpToolError(e.message);
            throw e;
          }
        }),
    };
  });
}
