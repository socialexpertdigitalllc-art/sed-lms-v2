import { actAs } from "@/lib/auth/actAs";
import type { ActionCard } from "@/lib/assistant/actions/card";
import { ActionFailure } from "@/lib/assistant/actions/errors";
import { ACTION_DEFS, getActionDef } from "@/lib/assistant/actions/registry";
import { confirmAction, DEFAULT_UNDO_MINUTES, describeAction, prepareAction, undoAction } from "@/lib/assistant/actions/run";
import { getAction } from "@/lib/assistant/actions/store";
import type { ActionContext, ActionDef, StoredAction, Values } from "@/lib/assistant/actions/types";
import { logActivity } from "../audit";
import { asClaude, buildActionContext } from "../context";
import type { McpSession } from "../session";
import { McpToolError, type McpCallContext, type McpTool } from "./types";

/**
 * Changes, the way the app makes them: prepare (checked, nothing changes),
 * confirm (the app's own endpoint does it), undo. Most run as Claude's account
 * for the person; what only concerns the person's own things (their email,
 * reminders, tags) runs as them. SERVER ONLY.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ARG = { type: "string", description: "An action key from list_actions, e.g. lead.create." };
const ID_ARG = { type: "string", description: "The action_id prepare_action returned." };

const runsAsPerson = (def: ActionDef | undefined) => Boolean(def?.selfOnly);

async function inWords<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof ActionFailure)) throw e;
    const fixes = (e.problems ?? []).map((p) => `${p.field}: ${p.message}`).join(" ");
    throw new McpToolError([e.message, fixes].filter(Boolean).join(" "));
  }
}

/** Run as the person themselves, or as Claude for them. */
function inSession<T>(session: McpSession, asPerson: boolean, fn: (ctx: ActionContext) => Promise<T>): Promise<T> {
  const { person } = session;
  return inWords(() =>
    asPerson ? actAs(person.id, async () => fn(await buildActionContext({ userId: person.id, displayName: person.displayName }))) : asClaude(session, fn),
  );
}

function defOf(raw: unknown): ActionDef {
  const def = typeof raw === "string" ? getActionDef(raw) : undefined;
  if (!def) throw new McpToolError(`There is no action "${String(raw ?? "")}". Use list_actions to see them.`);
  return def;
}

/** An action Claude prepared for this very person; anyone else's doesn't exist. */
async function ownAction(raw: unknown, { session, admin }: McpCallContext): Promise<StoredAction> {
  const row = typeof raw === "string" && UUID.test(raw) ? await getAction(admin, raw) : null;
  const theirs = row?.source === "mcp" && (row.user_id === session.person.id || (row.user_id === session.claude.id && row.on_behalf_of === session.person.id));
  if (!row || !theirs) throw new McpToolError("No such action.");
  return row;
}

const undoNote = (def: ActionDef | undefined) =>
  def?.undo ? `can be undone for ${def.undo.minutes ?? DEFAULT_UNDO_MINUTES} minutes with undo_action` : "can't be undone here";

function proposal(card: ActionCard, def: ActionDef) {
  return {
    status: "ready_to_confirm",
    action_id: card.id,
    title: card.title,
    risk: card.risk,
    fields: card.fields.map((f) => ({ label: f.label, value: f.value })),
    ...(card.changes?.length ? { changes: card.changes } : {}),
    ...(card.items?.length ? { records: card.items.map(({ id, label, detail }) => ({ id, label, detail })) } : {}),
    ...(card.warnings?.length ? { warnings: card.warnings } : {}),
    ...(card.notes?.length ? { notes: card.notes } : {}),
    ...(card.confirmPhrase ? { confirm_phrase: card.confirmPhrase } : {}),
    undo: undoNote(def),
    next: "Nothing has changed yet. Call confirm_action with this action_id to make the change.",
  };
}

export function actionTools(): McpTool[] {
  return [
    {
      name: "list_actions",
      title: "List the changes Claude can make",
      description:
        "Every change the LMS supports (leads, tickets, money, websites, domains, email, team and admin), with its key. Then describe_action, prepare_action and confirm_action.",
      inputSchema: { type: "object", properties: { group: { type: "string", description: `Only one group: ${[...new Set(ACTION_DEFS.map((d) => d.group))].join(", ")}.` } } },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args) {
        const group = typeof args.group === "string" ? args.group.trim().toLowerCase() : "";
        const list = ACTION_DEFS.filter((d) => !group || d.group.toLowerCase() === group).map((d) => ({
          key: d.key,
          title: d.title,
          group: d.group,
          risk: typeof d.risk === "function" ? "depends on the values" : d.risk,
          runs_as: runsAsPerson(d) ? "you" : "claude",
          undo: Boolean(d.undo),
        }));
        return { data: list, summary: `${list.length} actions` };
      },
    },
    {
      name: "describe_action",
      title: "Describe one change",
      description: "What an action does and the fields it needs. Read it before prepare_action.",
      inputSchema: { type: "object", properties: { key: KEY_ARG }, required: ["key"] },
      annotations: { readOnlyHint: true, openWorldHint: false },
      async run(args, { session }) {
        const def = defOf(args.key);
        const data = await inSession(session, runsAsPerson(def), (ctx) => describeAction(def.key, ctx, { ignoreActionSettings: true }));
        return { data, summary: def.title };
      },
    },
    {
      name: "prepare_action",
      title: "Prepare a change",
      description:
        "Check a change and get it ready. Nothing changes until confirm_action. Returns what is missing or wrong, or the exact change that would be made. Never invent a value the person didn't give: ask them.",
      inputSchema: {
        type: "object",
        properties: {
          key: KEY_ARG,
          fields: {
            type: "object",
            description: "Field name to value, with the names from describe_action. Records by name or id; times as YYYY-MM-DDTHH:mm in company time; lists as arrays.",
          },
        },
        required: ["key", "fields"],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      async run(args, { session }) {
        const def = defOf(args.key);
        if (!args.fields || typeof args.fields !== "object" || Array.isArray(args.fields)) throw new McpToolError("fields must be an object of field name to value.");
        const out = await inSession(session, runsAsPerson(def), (ctx) =>
          prepareAction({ key: def.key, fields: args.fields as Values, ctx, conversationId: null, turnId: null, callId: null, source: "mcp", ignoreActionSettings: true }),
        );
        if (out.kind === "unknown" || out.kind === "disabled") throw new McpToolError(out.message);
        if (out.kind === "needs_input") {
          const { missing, problems, warnings, understood } = out;
          return { data: { status: "needs_input", missing, problems, warnings, understood }, summary: `${def.title}: more needed` };
        }
        return { data: proposal(out.card, def), summary: `Prepared: ${out.card.title}`, audit: { actionId: out.card.id } };
      },
    },
    {
      name: "confirm_action",
      title: "Make a prepared change",
      description:
        "Make the change prepare_action got ready, exactly as it was shown. For a high-impact or bulk change, show the person what it will do and get their yes first; a high-impact one also needs its confirm_phrase.",
      inputSchema: {
        type: "object",
        properties: {
          action_id: ID_ARG,
          confirm_phrase: { type: "string", description: "High-impact changes only: the confirm_phrase prepare_action returned." },
          selected: { type: "array", items: { type: "string" }, description: "Bulk changes: only these record ids (default: all of them)." },
        },
        required: ["action_id"],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      async run(args, call) {
        const { session, admin } = call;
        const row = await ownAction(args.action_id, call);
        if (args.selected !== undefined && !Array.isArray(args.selected)) throw new McpToolError("selected must be a list of record ids.");
        const audit = { actionId: row.id };
        const def = getActionDef(row.action_key);
        const card = await inSession(session, row.user_id === session.person.id, (ctx) =>
          confirmAction({
            id: row.id,
            ctx,
            origin: session.origin,
            phrase: typeof args.confirm_phrase === "string" ? args.confirm_phrase : undefined,
            selected: args.selected ? (args.selected as unknown[]).map(String) : undefined,
            ignoreActionSettings: true,
          }),
        );
        if (card.status !== "done") throw new McpToolError(`It was not done: ${card.error ?? card.result?.message ?? "the change failed"}`, audit);
        const made = (await getAction(admin, row.id))?.result?.data as { id?: unknown; kind?: unknown } | undefined;
        await logActivity(admin, {
          actorId: row.user_id,
          action: "mcp.action",
          entityType: typeof made?.kind === "string" ? made.kind : null,
          entityId: typeof made?.id === "string" ? made.id : null,
          oldValue: null,
          newValue: { action_key: row.action_key, action_id: row.id, title: card.title },
          requestedBy: { id: session.person.id, name: session.person.displayName },
        });
        return {
          data: {
            status: "done",
            message: card.result?.message ?? "Done.",
            ...(card.result?.link ? { link: card.result.link } : {}),
            ...(typeof made?.id === "string" ? { record_id: made.id } : {}),
            undo_until: card.undoUntil ?? null,
            undo: card.undoUntil ? undoNote(def) : "can't be undone here",
          },
          summary: card.result?.message ?? card.title,
          audit,
        };
      },
    },
    {
      name: "undo_action",
      title: "Undo a change",
      description: "Take back a change made with confirm_action, while it can still be undone (see its undo_until).",
      inputSchema: { type: "object", properties: { action_id: ID_ARG }, required: ["action_id"] },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
      async run(args, call) {
        const row = await ownAction(args.action_id, call);
        const audit = { actionId: row.id };
        const card = await inSession(call.session, row.user_id === call.session.person.id, (ctx) => undoAction(row.id, ctx));
        if (card.status !== "undone") throw new McpToolError(card.error ?? "It could not be undone.", audit);
        return { data: { status: "undone", message: card.result?.message ?? "Undone." }, summary: `Undone: ${card.title}`, audit };
      },
    },
  ];
}
