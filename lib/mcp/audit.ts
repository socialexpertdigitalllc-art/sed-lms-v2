import type { SupabaseClient } from "@supabase/supabase-js";
import { maskArgs, stripSecrets } from "./secrets";
import type { McpSession } from "./session";

/** The record of everything Claude did in the LMS: every call in mcp_audit, every change in the Activity Log too. SERVER ONLY. */

const MAX_ARGS_CHARS = 20_000;

function storedArgs(args: unknown): unknown {
  const masked = maskArgs(args ?? {});
  const text = JSON.stringify(masked) ?? "";
  return text.length > MAX_ARGS_CHARS ? { truncated: text.slice(0, MAX_ARGS_CHARS / 2) } : masked;
}

/** Never throws: a call that worked isn't reported as failed because it couldn't be written down. */
export async function recordCall(
  admin: SupabaseClient,
  entry: { session: McpSession; tool: string; args: unknown; ok: boolean; summary: string; durationMs: number; table?: string; ids?: string[]; actionId?: string; before?: unknown },
): Promise<void> {
  try {
    const before = Array.isArray(entry.before) && entry.table ? entry.before.map((r) => stripSecrets(entry.table!, r as Record<string, unknown>)) : (entry.before ?? null);
    const { error } = await admin.from("mcp_audit").insert({
      user_id: entry.session.person.id,
      token_id: entry.session.tokenId,
      tool: entry.tool.slice(0, 100),
      args: storedArgs(entry.args),
      ok: entry.ok,
      summary: entry.summary.slice(0, 1000),
      duration_ms: Math.round(entry.durationMs),
      table_name: entry.table ?? null,
      record_ids: entry.ids ?? null,
      action_id: entry.actionId ?? null,
      before_rows: before,
    });
    if (error) console.error("[mcp] audit insert failed:", error.message);
  } catch (e) {
    console.error("[mcp] audit insert failed:", e);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A change, in the Activity Log everyone with access reads: made by Claude's account, asked for by a person. */
export async function logActivity(
  admin: SupabaseClient,
  entry: {
    actorId: string;
    action: "mcp.action" | "mcp.write_table";
    entityType: string | null;
    entityId: string | null;
    oldValue: unknown;
    newValue: Record<string, unknown>;
    requestedBy: { id: string; name: string };
  },
): Promise<void> {
  try {
    const { error } = await admin.from("activity_log").insert({
      user_id: entry.actorId,
      action: entry.action,
      entity_type: entry.entityType,
      entity_id: entry.entityId && UUID.test(entry.entityId) ? entry.entityId : null,
      old_value: entry.oldValue ?? null,
      new_value: { ...entry.newValue, requested_by: entry.requestedBy },
    });
    if (error) console.error("[mcp] activity log insert failed:", error.message);
  } catch (e) {
    console.error("[mcp] activity log insert failed:", e);
  }
}
