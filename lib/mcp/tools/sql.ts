import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCatalog, openColumns } from "./tables";
import { McpToolError, type McpTool } from "./types";

/**
 * One read-only SQL query. The database enforces it, not this file: it runs as
 * mcp_reader (supabase/migrations/0108_mcp.sql), which can't write and can't
 * read secrets or the sign-in tables. SERVER ONLY.
 */

/** A bare "permission denied" over a secret column, turned into what would work. */
async function refusalHint(admin: SupabaseClient, message: string): Promise<string | null> {
  const name = /permission denied for table "?(\w+)"?/.exec(message)?.[1];
  if (!name) return null;
  const table = (await loadCatalog(admin)).find((t) => t.name === name);
  if (!table) return `${name} can't be read.`;
  return `${name} has columns that can't be read, so select * is refused. Name the columns instead: ${openColumns(table).join(", ")}.`;
}

export function sqlTool(): McpTool {
  return {
    name: "run_sql",
    title: "Run a read-only SQL query",
    description:
      "Run one SELECT (PostgreSQL) over the LMS database: for joins, totals and anything the other tools can't express. Read-only, one statement without a semicolon, at most 1,000 rows and 10 seconds. Use list_tables and describe_table first. A table with secret columns needs its columns named: select * is refused there.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "e.g. select status, count(*) from leads where deleted_at is null group by 1" } },
      required: ["query"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args, { admin }) {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      if (!query) throw new McpToolError("query is required.");
      const { data, error } = await admin.rpc("mcp_run_sql", { query });
      if (error) throw new McpToolError((await refusalHint(admin, error.message).catch(() => null)) ?? error.message);
      const out = data as { rows: unknown[]; truncated: boolean };
      return { data: out, summary: `${out.rows.length}${out.truncated ? "+" : ""} rows` };
    },
  };
}
