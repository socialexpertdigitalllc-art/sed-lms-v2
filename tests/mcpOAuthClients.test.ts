// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { memorySupabase, type MemoryDb } from "./helpers/memorySupabase";

/**
 * Who may ask to connect: only Claude's own callbacks (Claude Code on this
 * computer, claude.ai, claude.com), however the client introduces itself.
 */

const safeFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assistant/safeFetch", () => ({ safeFetch }));
process.env.APP_PUBLIC_URL = "https://lms.test/";

const { isAllowedRedirectUri, redirectUriMatches } = await import("@/lib/mcp/oauth/redirects");
const { pkceS256Matches, randomToken, sha256Hex } = await import("@/lib/mcp/oauth/crypto");
const { registerClient, resolveClient, storedClient, verifyClientSecret } = await import("@/lib/mcp/oauth/clients");
const { authorizationServerMetadata, protectedResourceMetadata } = await import("@/lib/mcp/oauth/metadata");
const config = await import("@/lib/mcp/oauth/config");

let mem: MemoryDb;
beforeEach(() => {
  mem = memorySupabase({ mcp_clients: [] });
  safeFetch.mockReset();
});

describe("redirect addresses", () => {
  it("accepts the four forms, any loopback port", () => {
    for (const u of [
      "http://localhost:53682/callback", "http://localhost/callback", "http://127.0.0.1:1/callback",
      "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
    ]) expect(isAllowedRedirectUri(u), u).toBe(true);
  });
  it("rejects everything else", () => {
    for (const u of [
      "https://evil.com/cb", "http://localhost:3000/other", "http://localhost.evil.com/callback", "https://localhost/callback", "http://localhost@evil.com/callback",
      "http://u:p@localhost/callback", "http://localhost/callback?x=1", "http://localhost/callback#x", "https://claude.ai/api/mcp/auth_callback?x=1", "https://claude.ai.evil.com/api/mcp/auth_callback",
      "javascript:alert(1)", "", "/callback",
    ]) expect(isAllowedRedirectUri(u), u).toBe(false);
  });
  it("a loopback registration matches any port; anything else only itself", () => {
    expect(redirectUriMatches("http://localhost/callback", "http://localhost:4242/callback")).toBe(true);
    expect(redirectUriMatches("http://localhost:1/callback", "http://localhost:2/callback")).toBe(true);
    expect(redirectUriMatches("http://localhost/callback", "http://127.0.0.1:2/callback")).toBe(false);
    expect(redirectUriMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback")).toBe(false);
    expect(redirectUriMatches("https://claude.ai/api/mcp/auth_callback", "https://claude.ai/api/mcp/auth_callback")).toBe(true);
  });
});

describe("PKCE", () => {
  it("verifies the RFC 7636 appendix B example", () => {
    const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    expect(pkceS256Matches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk", challenge)).toBe(true);
    expect(pkceS256Matches("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXx", challenge)).toBe(false);
    expect(pkceS256Matches("", "")).toBe(false);
  });
  it("tokens are 32 random bytes, base64url", () => {
    expect(randomToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(randomToken());
    expect(sha256Hex("a")).toBe(createHash("sha256").update("a").digest("hex"));
  });
});

describe("registering a client", () => {
  const cb = "https://claude.ai/api/mcp/auth_callback";
  it("rejects a redirect address that isn't Claude's", async () => {
    for (const redirect_uris of [["https://evil.com/cb"], [cb, "https://evil.com/cb"]]) {
      expect(await registerClient(mem.client, { redirect_uris })).toMatchObject({ ok: false, body: { error: "invalid_redirect_uri" } });
    }
    for (const body of [null, {}, { redirect_uris: [] }, { redirect_uris: "x" }, { redirect_uris: [cb], token_endpoint_auth_method: "private_key_jwt" }]) {
      expect((await registerClient(mem.client, body)).ok).toBe(false);
    }
    expect(mem.tables.mcp_clients).toHaveLength(0);
  });

  it("issues a secret only for client_secret_* and stores its hash", async () => {
    const open = await registerClient(mem.client, { redirect_uris: [cb], client_name: "Claude" });
    if (!open.ok) throw new Error("refused");
    expect(open.response).toMatchObject({ client_name: "Claude", redirect_uris: [cb], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] });
    expect(open.response).not.toHaveProperty("client_secret");
    expect(open.response.client_id_issued_at).toBeTypeOf("number");

    const held = await registerClient(mem.client, { redirect_uris: [cb], token_endpoint_auth_method: "client_secret_post" });
    if (!held.ok) throw new Error("refused");
    const secret = held.response.client_secret as string;
    expect(held.response.client_secret_expires_at).toBe(0);
    expect(JSON.stringify(mem.tables.mcp_clients)).not.toContain(secret);
    const client = await storedClient(mem.client, held.response.client_id as string);
    expect(client).toMatchObject({ kind: "dcr", authMethod: "client_secret_post" });
    expect(verifyClientSecret(client!, secret)).toBe(true);
    expect(verifyClientSecret(client!, "wrong")).toBe(false);
    expect(verifyClientSecret(client!, null)).toBe(false);
  });
});

describe("client documents (CIMD)", () => {
  const URL_ID = "https://claude.ai/oauth/claude-code-client-metadata";
  const doc = (over: Record<string, unknown> = {}) => Response.json({ client_id: URL_ID, client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"], token_endpoint_auth_method: "none", ...over });

  it("fetches a document once and caches it for a day", async () => {
    safeFetch.mockImplementation(async () => doc());
    expect(await resolveClient(mem.client, URL_ID)).toMatchObject({ clientId: URL_ID, kind: "cimd", name: "Claude Code", authMethod: "none", redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"] });
    await resolveClient(mem.client, URL_ID);
    expect(safeFetch).toHaveBeenCalledTimes(1);
    expect(safeFetch.mock.calls[0][2]).toBe(0); // a client document never redirects
    mem.tables.mcp_clients[0].metadata_fetched_at = new Date(Date.now() - 25 * 3600_000).toISOString();
    await resolveClient(mem.client, URL_ID);
    expect(safeFetch).toHaveBeenCalledTimes(2);
  });

  it("keeps a known client working while its document can't be fetched", async () => {
    safeFetch.mockImplementationOnce(async () => doc());
    await resolveClient(mem.client, URL_ID);
    mem.tables.mcp_clients[0].metadata_fetched_at = new Date(Date.now() - 25 * 3600_000).toISOString();
    safeFetch.mockRejectedValueOnce(new Error("down"));
    expect(await resolveClient(mem.client, URL_ID)).toMatchObject({ clientId: URL_ID });
  });

  it("rejects a document for another id, an oversized one, and one with no Claude callback", async () => {
    safeFetch.mockImplementationOnce(async () => doc({ client_id: "https://evil.com/doc" }));
    expect(await resolveClient(mem.client, URL_ID)).toBeNull();
    safeFetch.mockImplementationOnce(async () => doc({ padding: "x".repeat(70_000) }));
    expect(await resolveClient(mem.client, URL_ID)).toBeNull();
    safeFetch.mockImplementationOnce(async () => doc({ redirect_uris: ["https://evil.com/cb"] }));
    expect(await resolveClient(mem.client, URL_ID)).toBeNull();
    safeFetch.mockImplementationOnce(async () => new Response("nope", { status: 404 }));
    expect(await resolveClient(mem.client, URL_ID)).toBeNull();
    expect(mem.tables.mcp_clients).toHaveLength(0);
  });

  it("drops the callbacks that aren't Claude's from a document that has both", async () => {
    safeFetch.mockImplementationOnce(async () => doc({ redirect_uris: ["http://localhost/callback", "https://evil.com/cb"] }));
    expect((await resolveClient(mem.client, URL_ID))?.redirectUris).toEqual(["http://localhost/callback"]);
  });

  it("an unknown plain id is nobody, and storedClient never fetches", async () => {
    expect(await resolveClient(mem.client, "nope")).toBeNull();
    expect(await resolveClient(mem.client, "http://claude.ai/doc")).toBeNull();
    expect(await storedClient(mem.client, URL_ID)).toBeNull();
    expect(safeFetch).not.toHaveBeenCalled();
  });
});

describe("discovery", () => {
  it("advertises S256, CIMD and the endpoints", () => {
    expect(config.mcpResourceUrl()).toBe("https://lms.test/api/mcp");
    expect(config.protectedResourceMetadataUrl()).toBe("https://lms.test/.well-known/oauth-protected-resource/api/mcp");
    expect(protectedResourceMetadata()).toMatchObject({ resource: "https://lms.test/api/mcp", authorization_servers: ["https://lms.test"], scopes_supported: ["lms"], bearer_methods_supported: ["header"] });
    expect(authorizationServerMetadata()).toMatchObject({
      issuer: "https://lms.test", authorization_endpoint: "https://lms.test/mcp/connect", token_endpoint: "https://lms.test/api/mcp/oauth/token",
      registration_endpoint: "https://lms.test/api/mcp/oauth/register", revocation_endpoint: "https://lms.test/api/mcp/oauth/revoke",
      code_challenge_methods_supported: ["S256"], client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
  });
});
