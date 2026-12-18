import type { SupabaseClient } from "@supabase/supabase-js";
import type { McpSession } from "../session";

export interface McpCallContext {
  session: McpSession;
  admin: SupabaseClient;
}

/** What the audit keeps about a call, beyond its arguments. */
export interface McpCallAudit {
  table?: string;
  ids?: string[];
  actionId?: string;
  before?: unknown;
}

export interface McpToolResult {
  data: unknown;
  /** One line for the audit. */
  summary: string;
  audit?: McpCallAudit;
}

export interface McpTool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  /** Hints Claude's own permission prompt goes by. */
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run(args: Record<string, unknown>, ctx: McpCallContext): Promise<McpToolResult>;
}

/** A refusal in words Claude can act on. Anything else that goes wrong is logged and shown as a generic failure. */
export class McpToolError extends Error {
  constructor(
    message: string,
    readonly audit?: McpCallAudit,
  ) {
    super(message);
  }
}
