import { randomUUID } from "node:crypto";
import { isAdminMember, permissionsOf } from "@/lib/assistant/actions/people";
import type { ActionContext } from "@/lib/assistant/actions/types";
import { TurnData } from "@/lib/assistant/tools/data";
import type { ToolContext } from "@/lib/assistant/tools/types";
import { getAppSettings } from "@/lib/settings/appSettings";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { withClaudeSession } from "./claudeAccount";
import type { McpSession } from "./session";

/** The contexts SED AI's tools and actions run in, built for a Claude call. SERVER ONLY. */

/** Call inside an acting session (withClaudeSession or actAs): `db` is that account's own client. */
export async function buildActionContext(who: { userId: string; displayName: string; onBehalfOf?: string }): Promise<ActionContext> {
  const admin = createAdminClient();
  const [db, perms, isAdmin, settings] = await Promise.all([createClient(), permissionsOf(admin, who.userId), isAdminMember(admin, who.userId), getAppSettings()]);
  return {
    userId: who.userId,
    displayName: who.displayName,
    perms,
    db,
    admin,
    timezone: settings.work_timezone || "America/Los_Angeles",
    now: new Date(),
    isAdmin,
    // The person's attached files and reminders, and the one to credit.
    ...(who.onBehalfOf ? { ownerId: who.onBehalfOf, onBehalfOf: who.onBehalfOf } : {}),
  };
}

/** SED AI's read tools expect a chat turn around them; this is one with nobody to show a card to. */
export function buildToolContext(ctx: ActionContext): ToolContext {
  return {
    userId: ctx.userId,
    displayName: ctx.displayName,
    perms: ctx.perms,
    isAdmin: ctx.isAdmin,
    db: ctx.db,
    admin: ctx.admin,
    timezone: ctx.timezone,
    now: ctx.now,
    conversationId: "mcp",
    data: new TurnData({ db: ctx.db, admin: ctx.admin, userId: ctx.userId }),
    act: { mode: "act", turnId: randomUUID(), source: "mcp", isAdmin: ctx.isAdmin, auto: null, autonomous: false, task: null },
  };
}

/** Do work as Claude's account, for the person who asked. */
export function asClaude<T>(session: McpSession, fn: (ctx: ActionContext) => Promise<T>): Promise<T> {
  const { claude, person } = session;
  return withClaudeSession(claude, person.id, async () => fn(await buildActionContext({ userId: claude.id, displayName: claude.displayName, onBehalfOf: person.id })));
}
