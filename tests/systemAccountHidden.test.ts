// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ActionContext } from "@/lib/assistant/actions/types";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/**
 * "Claude (MCP)" is an Admin account nobody works as: it must never be offered
 * as a lead's agent or a mailbox owner, be asked to approve something, or get
 * the Admin department's notifications. Its name still resolves.
 */

let mem: MemoryDb;
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => mem.client }));
vi.mock("@/lib/cache/ttl", () => ({ ttlCached: (_a: string, _b: string, _c: number, fn: () => unknown) => fn(), ttlInvalidate: () => {} }));

const { getActiveUsers, getUserDirectory } = await import("@/lib/users/directory");
const { resolveRef, searchRefs } = await import("@/lib/assistant/actions/refs");
const { usersWithPermission } = await import("@/lib/assistant/actions/people");
const { resolveRecipients } = await import("@/lib/notifications/resolve");

const CLAUDE = "00000000-0000-4000-8000-00000000000c";

beforeEach(() => {
  const claude = { id: CLAUDE, display_name: "Claude (MCP)", email: "c@x.com", is_active: true, is_system: true };
  const mia = { id: "mia", display_name: "Claudia Mia", email: "mia@x.com", is_active: true, is_system: false };
  mem = memorySupabase({
    profiles: [claude, mia],
    departments: [{ id: "d-admin", slug: "admin" }],
    department_members: [
      { department_id: "d-admin", user_id: CLAUDE, profiles: claude },
      { department_id: "d-admin", user_id: "mia", profiles: mia },
    ],
    department_permissions: [{ department_id: "d-admin", permission_key: "assistant.approve" }],
    user_permission_overrides: [],
  });
});

const ctx = () => ({ userId: "mia", perms: new Set<string>(), db: mem.client, admin: mem.client, now: new Date() }) as unknown as ActionContext;

describe("the Claude (MCP) account stays out of people lists", () => {
  it("getActiveUsers excludes it; getUserDirectory still resolves its name", async () => {
    expect((await getActiveUsers()).map((u) => u.id)).toEqual(["mia"]);
    expect((await getUserDirectory()).find((u) => u.id === CLAUDE)?.display_name).toBe("Claude (MCP)");
  });

  it("a person search never returns it, an id still does", async () => {
    expect((await searchRefs("user", "Claud", ctx())).map((h) => h.id)).toEqual(["mia"]);
    expect(await resolveRef("user", CLAUDE, ctx())).toMatchObject({ ok: true, hit: { label: "Claude (MCP)" } });
  });

  it("it is never asked to approve", async () => {
    expect(await usersWithPermission(mem.client, "assistant.approve")).toEqual(["mia"]);
  });

  it("it gets no department notifications", async () => {
    const rule = { enabled: true, target_departments: ["admin"], target_users: [], target_roles: [] } as unknown as Parameters<typeof resolveRecipients>[0];
    expect(await resolveRecipients(rule, { leadId: null } as unknown as Parameters<typeof resolveRecipients>[1])).toEqual(["mia"]);
  });
});
