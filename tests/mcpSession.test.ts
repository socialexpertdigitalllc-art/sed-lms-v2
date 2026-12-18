import { describe, it, expect, vi, beforeEach } from "vitest";
import { memorySupabase } from "./helpers/memorySupabase";

/** Claude works as its own account, but for a person: who is who, and how its session is kept. */

const state = vi.hoisted(() => ({ mints: 0, ttlSeconds: 3600, fail: false }));
vi.mock("@/lib/auth/actAs", () => ({
  mintSessionFor: async (userId: string) => {
    if (state.fail) throw new Error("GoTrue is down");
    state.mints++;
    return { accessToken: `token-${userId}-${state.mints}`, expiresAt: Math.floor(Date.now() / 1000) + state.ttlSeconds };
  },
}));

import { actingSession } from "@/lib/supabase/server";
import { onBehalfOf } from "@/lib/auth/onBehalfOf";
import { ttlResetAll } from "@/lib/cache/ttl";
import { ClaudeAccountMissing, getClaudeAccount, resetClaudeSessionCache, withClaudeSession } from "@/lib/mcp/claudeAccount";

const CLAUDE = { id: "claude", displayName: "Claude (MCP)" };
const profile = { id: "claude", email: "claude-mcp@lms.sedsolutions.online", display_name: "Claude (MCP)", is_active: true, is_system: true };

beforeEach(() => {
  ttlResetAll();
  resetClaudeSessionCache();
  Object.assign(state, { mints: 0, ttlSeconds: 3600, fail: false });
  vi.unstubAllEnvs();
});

describe("onBehalfOf", () => {
  it("returns the session user outside any acting session", () => {
    expect(onBehalfOf("me")).toBe("me");
  });

  it("returns the session user when someone acts as themselves (a phone message)", async () => {
    await actingSession.run({ accessToken: "t", userId: "me" }, async () => expect(onBehalfOf("me")).toBe("me"));
  });

  it("returns the person inside actingSession.run({…, onBehalfOf})", async () => {
    await actingSession.run({ accessToken: "t", userId: "claude", onBehalfOf: "aqib" }, async () => {
      expect(onBehalfOf("claude")).toBe("aqib");
    });
  });
});

describe("withClaudeSession", () => {
  it("runs as the Claude account, on behalf of the person", async () => {
    const store = await withClaudeSession(CLAUDE, "aqib", async () => actingSession.getStore());
    expect(store).toEqual({ accessToken: "token-claude-1", userId: "claude", onBehalfOf: "aqib" });
  });

  it("mints once and reuses the token across calls, for different people", async () => {
    const a = await withClaudeSession(CLAUDE, "aqib", async () => actingSession.getStore());
    const b = await withClaudeSession(CLAUDE, "sara", async () => actingSession.getStore());
    expect(state.mints).toBe(1);
    expect([a?.onBehalfOf, b?.onBehalfOf]).toEqual(["aqib", "sara"]);
    expect(b?.accessToken).toBe(a?.accessToken);
  });

  it("shares one mint between calls that start together", async () => {
    await Promise.all([1, 2, 3].map(() => withClaudeSession(CLAUDE, "aqib", async () => null)));
    expect(state.mints).toBe(1);
  });

  it("re-mints when under 300 s remain", async () => {
    state.ttlSeconds = 299;
    await withClaudeSession(CLAUDE, "aqib", async () => null);
    await withClaudeSession(CLAUDE, "aqib", async () => null);
    expect(state.mints).toBe(2);
  });

  it("a failed mint is not remembered", async () => {
    state.fail = true;
    await expect(withClaudeSession(CLAUDE, "aqib", async () => null)).rejects.toThrow("GoTrue is down");
    state.fail = false;
    await expect(withClaudeSession(CLAUDE, "aqib", async () => "ok")).resolves.toBe("ok");
  });
});

describe("getClaudeAccount", () => {
  it("finds the account by its address", async () => {
    const db = memorySupabase({ profiles: [profile] });
    expect(await getClaudeAccount(db.client)).toEqual(CLAUDE);
  });

  it("uses MCP_CLAUDE_EMAIL when set", async () => {
    vi.stubEnv("MCP_CLAUDE_EMAIL", "bot@example.test");
    const db = memorySupabase({ profiles: [profile, { ...profile, id: "other", email: "bot@example.test" }] });
    expect((await getClaudeAccount(db.client)).id).toBe("other");
  });

  it("throws ClaudeAccountMissing with the setup message when no profile", async () => {
    const db = memorySupabase({ profiles: [] });
    const error = await getClaudeAccount(db.client).catch((e) => e);
    expect(error).toBeInstanceOf(ClaudeAccountMissing);
    expect(error.message).toBe("The Claude (MCP) account is not set up. Run scripts/create-claude-account.mjs.");
  });

  it("notices a deactivated account at once, even after it was found", async () => {
    const db = memorySupabase({ profiles: [profile] });
    await getClaudeAccount(db.client);
    db.tables.profiles[0].is_active = false;
    const error = await getClaudeAccount(db.client).catch((e) => e);
    expect(error).toBeInstanceOf(ClaudeAccountMissing);
    expect(error.message).toBe("The Claude (MCP) account is deactivated.");
  });
});
