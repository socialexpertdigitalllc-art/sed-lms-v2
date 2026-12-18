import type { SupabaseClient } from "@supabase/supabase-js";
import { ttlCached, ttlInvalidate } from "@/lib/cache/ttl";
import { HIDDEN_TABLES, isSecretColumn, stripSecrets } from "../secrets";
import { McpToolError, type McpTool } from "./types";

/** Every table of the LMS, read row by row: for what SED AI's tools don't cover. SERVER ONLY. */

export interface TableInfo {
  name: string;
  approxRows: number;
  columns: { name: string; type: string; nullable: boolean }[];
  foreignKeys: { column: string; references: string }[];
}

type CatalogRow = { name: string; approx_rows: number; columns: TableInfo["columns"]; foreign_keys: TableInfo["foreignKeys"] };

export function loadCatalog(admin: SupabaseClient): Promise<TableInfo[]> {
  return ttlCached("mcp-catalog", "all", 5 * 60_000, async () => {
    const { data, error } = await admin.rpc("mcp_table_catalog");
    if (error) throw new Error(`Could not list the tables: ${error.message}`);
    return ((data ?? []) as CatalogRow[])
      .filter((t) => !HIDDEN_TABLES.has(t.name))
      .map((t) => ({ name: t.name, approxRows: t.approx_rows, columns: t.columns, foreignKeys: t.foreign_keys }));
  });
}

/** Test hook. */
export const clearCatalogCache = (): void => ttlInvalidate("mcp-catalog");

export async function tableNamed(admin: SupabaseClient, raw: unknown): Promise<TableInfo> {
  const name = typeof raw === "string" ? raw.trim().replace(/^public\./, "") : "";
  const found = (await loadCatalog(admin)).find((t) => t.name === name);
  if (!found) throw new McpToolError(`There is no table called "${name}". Use list_tables to see them.`);
  return found;
}

export const openColumns = (t: TableInfo): string[] => t.columns.map((c) => c.name).filter((c) => !isSecretColumn(t.name, c));

export function checkColumn(t: TableInfo, raw: unknown): string {
  const column = String(raw ?? "");
  if (isSecretColumn(t.name, column)) throw new McpToolError(`${column} is a secret column and can't be read.`);
  if (!t.columns.some((c) => c.name === column)) throw new McpToolError(`${t.name} has no column "${column}". Its columns: ${openColumns(t).join(", ")}.`);
  return column;
}

/* --------------------------------------------------------------- filters */

const OPS = ["eq", "neq", "gt", "gte", "lt", "lte", "like", "ilike", "in", "is_null", "not_null"] as const;
type Op = (typeof OPS)[number];
export interface Filter {
  column: string;
  op: Op;
  value?: unknown;
}

export const FILTERS_SCHEMA = {
  type: "array",
  description: "All must match. like / ilike use % as the wildcard; in takes a list; is_null and not_null take no value.",
  items: {
    type: "object",
    properties: {
      column: { type: "string" },
      op: { type: "string", enum: [...OPS] },
      value: { description: "Text, number, true/false, or a list for in." },
    },
    required: ["column", "op"],
  },
};

export function parseFilters(t: TableInfo, raw: unknown): Filter[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new McpToolError("filters must be a list of { column, op, value }.");
  return raw.map((f) => {
    const { column: c, op, value } = (f ?? {}) as Record<string, unknown>;
    const column = checkColumn(t, c);
    if (!OPS.includes(op as Op)) throw new McpToolError(`op must be one of ${OPS.join(", ")}.`);
    if (op === "in" && (!Array.isArray(value) || !value.length)) throw new McpToolError(`The in filter on ${column} needs a list of values.`);
    if (op !== "in" && op !== "is_null" && op !== "not_null" && (value === undefined || value === null || typeof value === "object")) {
      throw new McpToolError(`The ${op} filter on ${column} needs one value${value === null ? " (use is_null for empty)" : ""}.`);
    }
    return { column, op: op as Op, value };
  });
}

/** PostgREST's builder changes type with every step; the steps used here all return itself. */
export function applyFilters<Q>(query: Q, filters: Filter[]): Q {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let q = query as any;
  for (const { column, op, value } of filters) {
    if (op === "is_null") q = q.is(column, null);
    else if (op === "not_null") q = q.not(column, "is", null);
    else q = q[op](column, value);
  }
  return q as Q;
}

/* ----------------------------------------------------------------- tools */

const MAX_ROWS = 500;
const DEFAULT_ROWS = 50;
const READ = { readOnlyHint: true, openWorldHint: false };
const TABLE_ARG = { type: "string", description: "A table name from list_tables." };

const whole = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = Math.floor(Number(v ?? fallback));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export function tableTools(): McpTool[] {
  return [
    {
      name: "list_tables",
      title: "List tables",
      description: "Every table in the LMS database with its approximate row count. Use describe_table for one table's columns.",
      inputSchema: { type: "object", properties: {} },
      annotations: READ,
      async run(_args, { admin }) {
        const tables = await loadCatalog(admin);
        return { data: tables.map((t) => ({ name: t.name, approx_rows: t.approxRows, columns: t.columns.length })), summary: `${tables.length} tables` };
      },
    },
    {
      name: "describe_table",
      title: "Describe a table",
      description: "One table's columns, types and links to other tables. Columns marked redacted hold secrets and can't be read.",
      inputSchema: { type: "object", properties: { table: TABLE_ARG }, required: ["table"] },
      annotations: READ,
      async run(args, { admin }) {
        const t = await tableNamed(admin, args.table);
        return {
          data: {
            name: t.name,
            approx_rows: t.approxRows,
            columns: t.columns.map((c) => (isSecretColumn(t.name, c.name) ? { name: c.name, redacted: true } : { name: c.name, type: c.type, nullable: c.nullable })),
            foreign_keys: t.foreignKeys,
          },
          summary: `${t.name}: ${t.columns.length} columns`,
        };
      },
    },
    {
      name: "query_table",
      title: "Read rows from a table",
      description:
        "Read rows from any table, filtered, sorted and paged. Soft-deleted rows are included: filter deleted_at with is_null to leave them out. For questions about leads, follow-ups, tickets or the team, the dedicated tools give better answers; for joins and totals use run_sql.",
      inputSchema: {
        type: "object",
        properties: {
          table: TABLE_ARG,
          columns: { type: "array", items: { type: "string" }, description: "Default: every readable column." },
          filters: FILTERS_SCHEMA,
          order_by: { type: "string" },
          desc: { type: "boolean" },
          limit: { type: "integer", minimum: 1, maximum: MAX_ROWS, description: `Default ${DEFAULT_ROWS}, at most ${MAX_ROWS}.` },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["table"],
      },
      annotations: READ,
      async run(args, { admin }) {
        const t = await tableNamed(admin, args.table);
        if (args.columns !== undefined && !Array.isArray(args.columns)) throw new McpToolError("columns must be a list of column names.");
        const columns = (args.columns as unknown[] | undefined)?.length ? (args.columns as unknown[]).map((c) => checkColumn(t, c)) : openColumns(t);
        const filters = parseFilters(t, args.filters);
        const limit = whole(args.limit, DEFAULT_ROWS, 1, MAX_ROWS);
        const offset = whole(args.offset, 0, 0, 1_000_000_000);
        let q = applyFilters(admin.from(t.name).select(columns.join(", ")), filters);
        if (args.order_by !== undefined) q = q.order(checkColumn(t, args.order_by), { ascending: args.desc !== true });
        // One more than asked for, to know whether there are more.
        const { data, error } = await q.range(offset, offset + limit);
        if (error) throw new McpToolError(error.message);
        const rows = ((data ?? []) as unknown as Record<string, unknown>[]).map((r) => stripSecrets(t.name, r));
        const more = rows.length > limit;
        return { data: { rows: rows.slice(0, limit), more }, summary: `${Math.min(rows.length, limit)}${more ? "+" : ""} rows of ${t.name}`, audit: { table: t.name } };
      },
    },
  ];
}
