// @vitest-environment node
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/** Codes work once; tokens rotate, expire, and end with the person's access. */

const gate = vi.hoisted(() => ({ checkMcpAccess: vi.fn() }));
vi.mock("@/lib/mcp/gate", () => gate);

const { issueAuthCode, redeemAuthCode } = await import("@/lib/mcp/oauth/codes");
const { issueTokens, listConnections, refreshTokens, revokeByToken, revokeFamily, verifyAccessToken } = await import("@/lib/mcp/oauth/tokens");

const VERIFIER = "v".repeat(43);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
const REDIRECT = "http://localhost:5555/callback";
const RESOURCE = "https://lms.test/api/mcp";
const T0 = Date.parse("2026-12-18T10:00:00Z");
let t = T0;
const now = () => t;
let mem: MemoryDb;

beforeEach(() => {
  t = T0;
  gate.checkMcpAccess.mockReset().mockResolvedValue({ allowed: true, userId: "sam", displayName: "Sam" });
  mem = memorySupabase(
    { mcp_clients: [{ client_id: "c1", name: "Claude Code" }], mcp_auth_codes: [], mcp_tokens: [] },
    { mcp_tokens: () => ({ rotated_at: null, revoked_at: null, last_used_at: null }), mcp_auth_codes: () => ({ used_at: null }) },
  );
});

const code = () => issueAuthCode(mem.client, { clientId: "c1", userId: "sam", redirectUri: REDIRECT, codeChallenge: CHALLENGE, resource: RESOURCE, scope: "lms" }, now);
const redeem = (c: string, over: Record<string, unknown> = {}) =>
  redeemAuthCode(mem.client, { code: c, clientId: "c1", redirectUri: REDIRECT, codeVerifier: VERIFIER, resource: RESOURCE, ...over }, now);
const tokens = () => issueTokens(mem.client, { userId: "sam", clientId: "c1", scope: "lms" }, now);
const refresh = (refreshToken: string, clientId = "c1") => refreshTokens(mem.client, { refreshToken, clientId }, now);
const verify = (token: string) => verifyAccessToken(mem.client, token, now);

describe("authorization codes", () => {
  it("redeem once, then never again", async () => {
    const c = await code();
    expect(JSON.stringify(mem.tables.mcp_auth_codes)).not.toContain(c);
    expect(await redeem(c)).toMatchObject({ ok: true, userId: "sam", scope: "lms" });
    expect(await redeem(c)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
  });

  it("a replayed code ends the connection it opened", async () => {
    const c = await code();
    const first = await redeem(c);
    if (!first.ok) throw new Error("refused");
    const pair = await issueTokens(mem.client, { userId: "sam", clientId: "c1", scope: "lms", familyId: first.familyId }, now);
    expect(await verify(pair.access_token)).not.toBeNull();
    await redeem(c);
    expect(await verify(pair.access_token)).toBeNull();
  });

  it("reject a wrong verifier, redirect address, client, resource, and an expired code", async () => {
    for (const over of [{ codeVerifier: "x".repeat(43) }, { redirectUri: "http://localhost:1/callback" }, { clientId: "c2" }, { resource: "https://other/api" }]) {
      expect(await redeem(await code(), over), JSON.stringify(over)).toMatchObject({ ok: false });
    }
    expect(await redeem(await code(), { resource: null })).toMatchObject({ ok: true });
    const late = await code();
    t += 301_000;
    expect(await redeem(late)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(await redeem("made-up")).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
  });
});

describe("tokens", () => {
  it("are stored only as hashes", async () => {
    const p = await tokens();
    expect(p).toMatchObject({ token_type: "Bearer", expires_in: 3600, scope: "lms" });
    const stored = JSON.stringify(mem.tables.mcp_tokens);
    expect(stored).not.toContain(p.access_token);
    expect(stored).not.toContain(p.refresh_token);
  });

  it("verify until they expire or are revoked", async () => {
    const p = await tokens();
    expect(await verify(p.access_token)).toMatchObject({ userId: "sam", clientId: "c1", expiresAt: (T0 + 3600_000) / 1000 });
    expect(await verify(p.refresh_token)).toBeNull();
    t += 3600_000;
    expect(await verify(p.access_token)).toBeNull();
    t = T0;
    await revokeByToken(mem.client, p.refresh_token, "c1", now);
    expect(await verify(p.access_token)).toBeNull();
    expect((await refresh(p.refresh_token)).ok).toBe(false);
  });

  it("another client can't revoke them", async () => {
    const p = await tokens();
    await revokeByToken(mem.client, p.access_token, "c2", now);
    expect(await verify(p.access_token)).not.toBeNull();
  });

  it("last use is noted at most once a minute", async () => {
    const p = await tokens();
    await verify(p.access_token);
    const first = mem.tables.mcp_tokens[0].last_used_at;
    t += 30_000;
    await verify(p.access_token);
    expect(mem.tables.mcp_tokens[0].last_used_at).toBe(first);
    t += 31_000;
    await verify(p.access_token);
    expect(mem.tables.mcp_tokens[0].last_used_at).not.toBe(first);
  });

  it("rotate on refresh; the old access token stops after a minute", async () => {
    const p = await tokens();
    const r = await refresh(p.refresh_token);
    if (!r.ok) throw new Error("refused");
    expect(r.tokens.refresh_token).not.toBe(p.refresh_token);
    expect(await verify(p.access_token)).not.toBeNull();
    expect(await verify(r.tokens.access_token)).not.toBeNull();
    t += 61_000;
    expect(await verify(p.access_token)).toBeNull();
    expect(await verify(r.tokens.access_token)).not.toBeNull();
  });

  it("a retried refresh within a minute gets a new pair; the unused one it replaced is revoked", async () => {
    const p = await tokens();
    const lost = await refresh(p.refresh_token);
    t += 10_000;
    const again = await refresh(p.refresh_token);
    if (!lost.ok || !again.ok) throw new Error("refused");
    expect(await verify(lost.tokens.access_token)).toBeNull();
    expect(await verify(again.tokens.access_token)).not.toBeNull();
  });

  it("two copies of Claude refreshing at once both keep working once the first is in use", async () => {
    const p = await tokens();
    const a = await refresh(p.refresh_token);
    if (!a.ok) throw new Error("refused");
    await verify(a.tokens.access_token);
    t += 5_000;
    const b = await refresh(p.refresh_token);
    if (!b.ok) throw new Error("refused");
    expect(await verify(a.tokens.access_token)).not.toBeNull();
    expect(await verify(b.tokens.access_token)).not.toBeNull();
  });

  it("an old refresh token used later ends the whole connection", async () => {
    const p = await tokens();
    const r = await refresh(p.refresh_token);
    if (!r.ok) throw new Error("refused");
    t += 61_000;
    expect(await refresh(p.refresh_token)).toMatchObject({ ok: false, body: { error: "invalid_grant" } });
    expect(await verify(r.tokens.access_token)).toBeNull();
    expect((await refresh(r.tokens.refresh_token)).ok).toBe(false);
  });

  it("refuse with the reason when the person lost access, and end the connection", async () => {
    const p = await tokens();
    gate.checkMcpAccess.mockResolvedValue({ allowed: false, reason: "Connect Claude (MCP) is only for members of the Tech department." });
    expect(await refresh(p.refresh_token)).toEqual({ ok: false, body: { error: "invalid_grant", error_description: "Connect Claude (MCP) is only for members of the Tech department." } });
    expect(await verify(p.access_token)).toBeNull();
  });

  it("a failed access check is an error, not a disconnect", async () => {
    const p = await tokens();
    gate.checkMcpAccess.mockRejectedValue(new Error("db down"));
    await expect(refresh(p.refresh_token)).rejects.toThrow("db down");
    expect(await verify(p.access_token)).not.toBeNull();
  });

  it("belong to the client that got them, and refresh tokens expire after 30 days", async () => {
    const p = await tokens();
    expect((await refresh(p.refresh_token, "c2")).ok).toBe(false);
    expect((await refresh("made-up")).ok).toBe(false);
    t += 30 * 86_400_000;
    expect((await refresh(p.refresh_token)).ok).toBe(false);
  });
});

describe("connections", () => {
  it("one row per live connection", async () => {
    const a = await tokens();
    t += 1000;
    const r = await refresh(a.refresh_token);
    if (!r.ok) throw new Error("refused");
    await tokens();
    const gone = await tokens();
    await revokeByToken(mem.client, gone.access_token, "c1", now);
    const list = await listConnections(mem.client, "sam", now);
    expect(list).toHaveLength(2);
    const first = list.find((c) => c.createdAt === new Date(T0).toISOString())!;
    expect(first).toMatchObject({ clientName: "Claude Code", expiresAt: new Date(T0 + 1000 + 30 * 86_400_000).toISOString() });
    await revokeFamily(mem.client, first.familyId, now);
    expect(await listConnections(mem.client, "sam", now)).toHaveLength(1);
    expect(await listConnections(mem.client, "ali", now)).toEqual([]);
    t += 31 * 86_400_000;
    expect(await listConnections(mem.client, "sam", now)).toEqual([]);
  });
});
