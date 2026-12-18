// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { execFile } from "node:child_process";

/**
 * scripts/create-claude-account.mjs, run for real against a small stand-in for
 * Supabase that keeps production's rules: one sign-in per email, and no
 * profile without a username.
 */

const EMAIL = "claude-mcp@lms.sedsolutions.online";
type Row = Record<string, unknown>;

let server: Server;
let users: { id: string; email: string }[];
let tables: Record<string, Row[]>;

beforeEach(async () => {
  users = Array.from({ length: 60 }, (_, i) => ({ id: `u${i}`, email: `person${i}@x.test` }));
  tables = { profiles: [], departments: [{ id: "d-admin", slug: "admin" }, { id: "d-sales", slug: "sales" }], department_members: [],
    permissions: ["leads.view", "wge.manage", "mcp.access"].map((key) => ({ key })),
    department_permissions: [{ department_id: "d-admin", permission_key: "leads.view" }],
    user_permission_overrides: [],
  };
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const url = new URL(req.url!, "http://x");
      const body = raw ? JSON.parse(raw) : null;
      const send = (status: number, json: unknown) => res.writeHead(status, { "content-type": "application/json", "x-supabase-api-version": "2024-01-01" }).end(json === null ? undefined : JSON.stringify(json));

      if (url.pathname === "/auth/v1/admin/users") {
        if (req.method === "GET") {
          const [page, per] = [Number(url.searchParams.get("page") || 1), Number(url.searchParams.get("per_page") || 50)];
          return send(200, { users: users.slice((page - 1) * per, page * per), aud: "authenticated" });
        }
        if (users.some((u) => u.email === body.email)) return send(422, { code: "email_exists", message: "A user with this email address has already been registered" });
        const user = { id: "claude-id", email: body.email };
        users.push(user);
        return send(200, user);
      }

      const name = url.pathname.replace("/rest/v1/", "");
      const hits = (row: Row) =>
        [...url.searchParams].every(([k, v]) => (v.startsWith("eq.") ? row[k] === v.slice(3) : v.startsWith("neq.") ? row[k] !== v.slice(4) : true));
      if (req.method === "GET") {
        const rows = tables[name].filter(hits);
        if (!req.headers.accept?.includes("pgrst.object")) return send(200, rows);
        return rows.length === 1 ? send(200, rows[0]) : send(406, { code: "PGRST116", message: "not one row", details: `The result contains ${rows.length} rows` });
      }
      if (req.method === "POST") {
        for (const row of [body].flat() as Row[]) {
          if (name === "profiles" && !row.username) return send(400, { code: "23502", message: 'null value in column "username" of relation "profiles" violates not-null constraint' });
          const same = (url.searchParams.get("on_conflict") ?? "id").split(",");
          const held = tables[name].find((r) => same.every((c) => r[c] !== undefined && r[c] === row[c]));
          if (held) {
            if (!String(req.headers.prefer).includes("ignore-duplicates")) Object.assign(held, row);
          }
          else tables[name].push(name === "profiles" ? { is_active: true, ...row } : row);
        }
        return send(201, null);
      }
      if (req.method === "PATCH") tables[name].filter(hits).forEach((r) => Object.assign(r, body));
      if (req.method === "DELETE") tables[name] = tables[name].filter((r) => !hits(r));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
});
afterEach(() => new Promise((ok) => server.close(ok)));

const run = () =>
  new Promise<{ code: number; out: string }>((done) => {
    const env = { ...process.env, NEXT_PUBLIC_SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, SUPABASE_SERVICE_ROLE_KEY: "test", MCP_CLAUDE_EMAIL: "" };
    execFile(process.execPath, ["scripts/create-claude-account.mjs"], { env }, (e, stdout, stderr) => done({ code: e ? 1 : 0, out: stdout + stderr }));
  });

const ready = { id: "claude-id", email: EMAIL, username: "claude-mcp", display_name: "Claude (MCP)", is_system: true, is_active: true };

describe("create-claude-account", () => {
  it("creates the sign-in, the profile and the Admin membership", async () => {
    const { code, out } = await run();
    expect(out).toMatch(/is ready: claude-id/);
    expect(code).toBe(0);
    expect(tables.profiles).toEqual([expect.objectContaining(ready)]);
    expect(tables.department_members).toEqual([{ department_id: "d-admin", user_id: "claude-id" }]);
  });

  it("gives it the permissions Admin doesn't hold, except connecting Claude", async () => {
    await run();
    expect(tables.user_permission_overrides).toEqual([{ user_id: "claude-id", permission_key: "wge.manage", is_granted: true }]);
  });

  it("finishes a run that stopped after the sign-in", async () => {
    users.push({ id: "claude-id", email: EMAIL });
    const { out } = await run();
    expect(out).toMatch(/is ready: claude-id/);
    expect(tables.profiles).toEqual([expect.objectContaining(ready)]);
  });

  it("run again, repairs what is off but leaves the emergency stop on", async () => {
    users.push({ id: "claude-id", email: EMAIL });
    tables.profiles.push({ ...ready, is_system: false, is_active: false });
    tables.department_members.push({ department_id: "d-sales", user_id: "claude-id" });
    tables.user_permission_overrides.push({ user_id: "claude-id", permission_key: "wge.manage", is_granted: false });
    const { out } = await run();
    expect(out).toMatch(/is ready: claude-id/);
    expect(out).toMatch(/deactivated/);
    // A permission someone took away on purpose stays away.
    expect(tables.user_permission_overrides).toEqual([expect.objectContaining({ is_granted: false })]);
    expect(tables.profiles[0]).toMatchObject({ is_system: true, is_active: false });
    expect(tables.department_members).toEqual([{ department_id: "d-admin", user_id: "claude-id" }]);
  });
});
