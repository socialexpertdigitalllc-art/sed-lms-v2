import type { SupabaseClient } from "@supabase/supabase-js";
import { safeFetch } from "@/lib/assistant/safeFetch";
import { randomToken, safeEqual, sha256Hex } from "./crypto";
import type { OAuthError } from "./http";
import { isAllowedRedirectUri } from "./redirects";

/**
 * The programs that ask to connect: Claude Code and the Claude app. A client
 * either registers itself (RFC 7591) or names a web address holding its own
 * description (a Client ID Metadata Document). Whatever it says about itself,
 * it can only ever send people back to Claude (./redirects.ts). SERVER ONLY.
 */

const AUTH_METHODS = ["none", "client_secret_post", "client_secret_basic"] as const;
export type ClientAuthMethod = (typeof AUTH_METHODS)[number];

export interface McpClient {
  clientId: string;
  kind: "cimd" | "dcr" | "preregistered";
  name: string;
  redirectUris: string[];
  secretHash: string | null;
  authMethod: ClientAuthMethod;
}

const COLUMNS = "client_id, kind, name, redirect_uris, secret_hash, auth_method, metadata_fetched_at";
const DOCUMENT_TTL_MS = 24 * 3600_000;
const DOCUMENT_MAX_BYTES = 64 * 1024;
const UNUSED_TTL_MS = 24 * 3600_000;

const cleanName = (v: unknown): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, "").trim().slice(0, 100) : "") || "Claude";

function toClient(row: Record<string, unknown>): McpClient {
  return {
    clientId: row.client_id as string,
    kind: row.kind as McpClient["kind"],
    name: cleanName(row.name),
    redirectUris: row.redirect_uris as string[],
    secretHash: (row.secret_hash as string | null) ?? null,
    authMethod: (row.auth_method as ClientAuthMethod | null) ?? "none",
  };
}

const row = async (admin: SupabaseClient, clientId: string): Promise<Record<string, unknown> | null> => {
  const { data, error } = await admin.from("mcp_clients").select(COLUMNS).eq("client_id", clientId).maybeSingle();
  if (error) throw new Error(`Could not read the client: ${error.message}`);
  return data as Record<string, unknown> | null;
};

/** A client already known here. Never fetches anything: for the endpoints anyone can call. */
export async function storedClient(admin: SupabaseClient, clientId: string): Promise<McpClient | null> {
  const found = clientId ? await row(admin, clientId) : null;
  return found ? toClient(found) : null;
}

export async function registerClient(
  admin: SupabaseClient,
  body: unknown,
): Promise<{ ok: true; response: Record<string, unknown> } | { ok: false; body: OAuthError }> {
  const no = (error: string, error_description: string) => ({ ok: false as const, body: { error, error_description } });
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u): u is string => typeof u === "string")) {
    return no("invalid_redirect_uri", "redirect_uris is required.");
  }
  if (!uris.every(isAllowedRedirectUri)) return no("invalid_redirect_uri", "Only Claude Code and the Claude app can connect to the LMS.");
  const method = (b.token_endpoint_auth_method ?? "none") as ClientAuthMethod;
  if (!AUTH_METHODS.includes(method)) return no("invalid_client_metadata", "That token_endpoint_auth_method is not supported.");

  const clientId = randomToken(16);
  const secret = method === "none" ? null : randomToken();
  const now = new Date();
  // Registering is open to anyone, so one that nobody signed in with is dropped after a day.
  await admin.from("mcp_clients").delete().eq("kind", "dcr").is("last_used_at", null).lt("created_at", new Date(now.getTime() - UNUSED_TTL_MS).toISOString());
  const { error } = await admin.from("mcp_clients").insert({
    client_id: clientId,
    kind: "dcr",
    name: cleanName(b.client_name),
    redirect_uris: uris,
    secret_hash: secret ? sha256Hex(secret) : null,
    auth_method: method,
  });
  if (error) throw new Error(`Could not save the client: ${error.message}`);
  return {
    ok: true,
    response: {
      client_id: clientId,
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: cleanName(b.client_name),
      redirect_uris: uris,
      token_endpoint_auth_method: method,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
  };
}

async function readLimited(res: Response, max: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The client's own description, or null when it isn't one we can use. */
async function fetchDocument(url: string): Promise<{ name: string; redirectUris: string[] } | null> {
  try {
    const res = await safeFetch(url, { signal: AbortSignal.timeout(5000), headers: { Accept: "application/json" } }, 0);
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const text = await readLimited(res, DOCUMENT_MAX_BYTES);
    const doc = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    if (!doc || doc.client_id !== url || !Array.isArray(doc.redirect_uris)) return null;
    const redirectUris = doc.redirect_uris.filter((u): u is string => typeof u === "string" && isAllowedRedirectUri(u)).slice(0, 10);
    return redirectUris.length ? { name: cleanName(doc.client_name), redirectUris } : null;
  } catch {
    return null;
  }
}

/** The client behind an id, its document fetched when needed. Only for a signed-in person's own request. */
export async function resolveClient(admin: SupabaseClient, clientId: string): Promise<McpClient | null> {
  if (!clientId || clientId.length > 500) return null;
  const known = await row(admin, clientId);
  if (!/^https:\/\/[^/]+\/./.test(clientId)) return known ? toClient(known) : null;
  const age = known?.metadata_fetched_at ? Date.now() - Date.parse(known.metadata_fetched_at as string) : Infinity;
  if (known && age < DOCUMENT_TTL_MS) return toClient(known);
  const doc = await fetchDocument(clientId);
  // Its address is down or odd just now: what it said last time still holds.
  if (!doc) return known ? toClient(known) : null;
  const next = {
    client_id: clientId,
    kind: "cimd",
    name: doc.name,
    redirect_uris: doc.redirectUris,
    secret_hash: null,
    auth_method: "none",
    metadata_fetched_at: new Date().toISOString(),
  };
  const { error } = await admin.from("mcp_clients").upsert(next, { onConflict: "client_id" });
  if (error) throw new Error(`Could not save the client: ${error.message}`);
  return toClient(next);
}

export function verifyClientSecret(client: McpClient, presented: string | null): boolean {
  return Boolean(client.secretHash && presented && safeEqual(sha256Hex(presented), client.secretHash));
}

/** Someone signed in with it: it is in use, so it is kept. */
export async function touchClient(admin: SupabaseClient, clientId: string): Promise<void> {
  await admin.from("mcp_clients").update({ last_used_at: new Date().toISOString() }).eq("client_id", clientId);
}
