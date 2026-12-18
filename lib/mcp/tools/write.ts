import { logActivity } from "../audit";
import { isSecretColumn, READ_ONLY_TABLES, stripSecrets } from "../secrets";
import { applyFilters, checkColumn, FILTERS_SCHEMA, parseFilters, tableNamed, type TableInfo } from "./tables";
import { McpToolError, type McpTool } from "./types";

/**
 * Editing rows directly: the way out when no action covers a change. It skips
 * everything the app does around one (checks, notifications, undo), so it is
 * braked instead: filters required, 25 rows unless told otherwise, and the
 * rows as they were are kept in the audit. SERVER ONLY.
 */

const MANY = 25;
const MOST = 500;
type Row = Record<string, unknown>;

function writable(t: TableInfo, raw: unknown, what: string): Row {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length) throw new McpToolError(`${what} must be an object of column to value.`);
  for (const column of Object.keys(raw)) {
    if (isSecretColumn(t.name, column)) throw new McpToolError(`${column} is a secret column and can't be written here. Change it in the app.`);
    checkColumn(t, column);
  }
  return raw as Row;
}

function brake(count: number, many: boolean): void {
  if (count > MOST) throw new McpToolError(`This would change ${count} rows. At most ${MOST} can be changed at once: narrow the filters.`);
  if (count > MANY && !many) throw new McpToolError(`This would change ${count} rows. Pass confirm_many: true if that is intended.`);
}

export function writeTableTool(): McpTool {
  return {
    name: "write_table",
    title: "Edit table rows directly",
    description:
      "Insert, update or delete rows directly in a table. Only when no action in list_actions can make the change: it skips the app's checks, notifications and undo. Tell the person what it will change and get their yes first. The rows as they were come back in `before` and are kept in the audit, but nothing restores them by itself.",
    inputSchema: {
      type: "object",
      properties: {
        table: { type: "string", description: "A table name from list_tables." },
        operation: { type: "string", enum: ["insert", "update", "delete"] },
        rows: { type: "array", items: { type: "object" }, description: "insert: the new rows." },
        values: { type: "object", description: "update: column to new value." },
        filters: { ...FILTERS_SCHEMA, description: `update and delete: which rows. Required. ${FILTERS_SCHEMA.description}` },
        confirm_many: { type: "boolean", description: `Needed to change more than ${MANY} rows.` },
      },
      required: ["table", "operation"],
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    async run(args, { session, admin }) {
      const t = await tableNamed(admin, args.table);
      if (READ_ONLY_TABLES.has(t.name)) throw new McpToolError(`${t.name} is read-only.`);
      const { operation } = args;
      const many = args.confirm_many === true;
      const clean = (rows: unknown): Row[] => ((rows ?? []) as Row[]).map((r) => stripSecrets(t.name, r));
      let before: Row[] = [];
      let after: Row[] = [];

      if (operation === "insert") {
        if (!Array.isArray(args.rows) || !args.rows.length) throw new McpToolError("insert needs rows: a list of objects.");
        const rows = args.rows.map((r) => writable(t, r, "Each row"));
        brake(rows.length, many);
        const { data, error } = await admin.from(t.name).insert(rows).select("*");
        if (error) throw new McpToolError(error.message);
        after = clean(data);
      } else if (operation === "update" || operation === "delete") {
        const filters = parseFilters(t, args.filters);
        if (!filters.length) throw new McpToolError(`${operation} needs at least one filter.`);
        const values = operation === "update" ? writable(t, args.values, "values") : null;
        const found = await applyFilters(admin.from(t.name).select("*", { count: "exact" }), filters).limit(MOST);
        if (found.error) throw new McpToolError(found.error.message);
        before = clean(found.data);
        brake(found.count ?? before.length, many);
        if (!before.length) return { data: { changed: 0, before: [], after: [] }, summary: `No rows of ${t.name} matched`, audit: { table: t.name } };
        const { data, error } = await applyFilters(values ? admin.from(t.name).update(values) : admin.from(t.name).delete(), filters).select("*");
        if (error) throw new McpToolError(error.message);
        if (values) after = clean(data);
      } else {
        throw new McpToolError("operation must be insert, update or delete.");
      }

      const ids = [...new Set([...before, ...after].map((r) => r.id).filter((id) => id !== undefined && id !== null).map(String))];
      const changed = operation === "delete" ? before.length : after.length;
      const summary = `${operation} ${changed} row${changed === 1 ? "" : "s"} in ${t.name}`;
      await logActivity(admin, {
        actorId: session.claude.id,
        action: "mcp.write_table",
        entityType: t.name,
        entityId: ids.length === 1 ? ids[0] : null,
        oldValue: before.length ? before : null,
        newValue: { operation, rows: changed, ...(operation === "update" ? { values: args.values } : {}), ...(ids.length ? { ids } : {}) },
        requestedBy: { id: session.person.id, name: session.person.displayName },
      });
      return { data: { changed, before, after }, summary, audit: { table: t.name, ids, before } };
    },
  };
}
