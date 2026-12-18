import { SECRET_COLUMN } from "@/lib/assistant/tools/catalog";

/**
 * What Claude never sees, whoever asks: passwords, keys, tokens, and the MCP's
 * own sign-in tables. Keep in step with mcp_refresh_reader_grants() in
 * supabase/migrations/0108_mcp.sql, which holds run_sql to the same rule.
 */

export const EXTRA_SECRET_COLUMNS: Record<string, string[]> = {
  push_subscriptions: ["p256dh", "auth", "endpoint"],
  assistant_link_codes: ["code"],
  // The push signing key (encrypted) is inside this one.
  app_settings: ["push_vapid"],
};

/** Never listed, read or written. */
export const HIDDEN_TABLES = new Set(["mcp_clients", "mcp_auth_codes", "mcp_tokens"]);
/** Readable, never written: the record of what Claude did. */
export const READ_ONLY_TABLES = new Set(["mcp_audit"]);

export const isSecretColumn = (table: string, column: string): boolean => SECRET_COLUMN.test(column) || (EXTRA_SECRET_COLUMNS[table] ?? []).includes(column);

export const stripSecrets = (table: string, row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row).filter(([k]) => !isSecretColumn(table, k)));

/** A call's arguments for the audit: a value under a secret-looking name is never kept. */
export function maskArgs(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskArgs);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_COLUMN.test(k) ? "•••" : maskArgs(v)]));
}
