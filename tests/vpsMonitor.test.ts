import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluateVps,
  processVpsCheck,
  type VpsAlertNotice,
  type VpsAlertRow,
  type VpsAlertStore,
  type VpsSnapshot,
} from "@/lib/vps/alerts";
import type { VpsService, VpsSystem } from "@/lib/vps/monitorTypes";
import { actionNeedsTarget, isVpsAction, VPS_ACTION_PERMISSION } from "@/lib/vps/monitorTypes";
import { daysUntil, formatBytes, formatDuration, timeAgo, usageLevel } from "@/lib/vps/format";

// ---------------------------------------------------------------------------- fixtures

const GB = 1024 ** 3;

function system(over: Partial<VpsSystem> = {}): VpsSystem {
  return {
    hostname: "vps", os: "Ubuntu", kernel: "7.0", time: "2026-12-08T00:00:00Z", uptime_s: 1000, boot_time: "2026-12-07T00:00:00Z",
    cpu: { cores: 3, model: "Xeon", used_pct: 5 },
    load: [0.1, 0.1, 0.1],
    memory: { total: 10 * GB, available: 8 * GB, used: 2 * GB, cached: 6 * GB, used_pct: 20, swap_total: 2 * GB, swap_used: 0 },
    disks: [{ mount: "/", device: "/dev/sda4", fs: "ext4", total: 200 * GB, used: 20 * GB, free: 180 * GB, used_pct: 10, inodes_used_pct: 3 }],
    network: [],
    updates: { pending: 0, security: 0, esm_only: 0, checked_at: null, reboot_required: false, reboot_packages: [] },
    processes: { total: 100, by_cpu: [], by_memory: [] },
    ...over,
  };
}

function svc(unit: string, active = "active", enabled = "enabled"): VpsService {
  return { unit, label: unit, description: unit, active, sub: active === "active" ? "running" : "dead", since: null, memory: null, enabled, restartable: true, reloadable: false };
}

const NOW = new Date("2026-12-08T12:00:00Z");
const ok = (over: Partial<VpsSnapshot> = {}): VpsSnapshot => ({ reachable: true, system: system(), services: [svc("nginx"), svc("mariadb")], sites: [], ...over });

// ---------------------------------------------------------------------------- evaluate

describe("evaluateVps", () => {
  it("a healthy server has no conditions", () => {
    expect(evaluateVps(ok(), NOW)).toEqual([]);
  });

  it("an unreachable VPS is the only condition", () => {
    const c = evaluateVps({ reachable: false, error: "the VPS could not be reached" }, NOW);
    expect(c.map((x) => x.key)).toEqual(["unreachable"]);
    expect(c[0].severity).toBe("critical");
    expect(c[0].body).toContain("could not be reached");
  });

  it("disk: warning from 85%, critical from 95%", () => {
    const disk = (pct: number) => system({ disks: [{ ...system().disks[0], used_pct: pct }] });
    expect(evaluateVps(ok({ system: disk(84.9) }), NOW)).toEqual([]);
    expect(evaluateVps(ok({ system: disk(85) }), NOW)[0]).toMatchObject({ key: "disk:/", severity: "warning", graceMs: 0 });
    expect(evaluateVps(ok({ system: disk(96) }), NOW)[0]).toMatchObject({ key: "disk:/", severity: "critical" });
  });

  it("memory: under 10% available", () => {
    const mem = (avail: number) => system({ memory: { ...system().memory, available: avail * GB, used: (10 - avail) * GB } });
    expect(evaluateVps(ok({ system: mem(1.5) }), NOW)).toEqual([]);
    expect(evaluateVps(ok({ system: mem(0.8) }), NOW)[0]).toMatchObject({ key: "memory", severity: "warning" });
    expect(evaluateVps(ok({ system: mem(0.3) }), NOW)[0]).toMatchObject({ key: "memory", severity: "critical" });
  });

  it("load: 15-minute average over twice the cores", () => {
    expect(evaluateVps(ok({ system: system({ load: [9, 9, 6] }) }), NOW)).toEqual([]);
    expect(evaluateVps(ok({ system: system({ load: [9, 9, 6.5] }) }), NOW)[0]).toMatchObject({ key: "load", severity: "warning" });
  });

  it("services: only watched, enabled services that aren't active", () => {
    const c = evaluateVps(
      ok({
        services: [
          svc("nginx", "failed"),
          svc("php8.3-fpm", "inactive"),
          svc("mariadb", "inactive", "disabled"), // switched off on purpose
          svc("chrony", "inactive"), // not watched
          svc("ssh"),
        ],
      }),
      NOW,
    );
    expect(c.map((x) => x.key).sort()).toEqual(["service:nginx", "service:php8.3-fpm"]);
    expect(c.every((x) => x.severity === "critical" && x.graceMs > 0)).toBe(true);
  });

  it("ssl: Let's Encrypt certificates expiring within 14 days; temporary ones are ignored", () => {
    const site = (domain: string, type: "letsencrypt" | "self-signed", expires: string) => ({
      domain, type: "static", application: "Static", user: "u", root: "/r", ssl: { type, expires_at: expires },
    });
    const c = evaluateVps(
      ok({
        sites: [
          site("fine.com", "letsencrypt", "2027-03-07 22:17:27"),
          site("soon.com", "letsencrypt", "2026-12-15 12:00:00"),
          site("late.com", "letsencrypt", "2026-12-09 00:00:00"),
          site("gone.com", "letsencrypt", "2026-12-01 00:00:00"),
          site("temp.com", "self-signed", "2026-12-09 00:00:00"),
        ],
      }),
      NOW,
    );
    const byKey = Object.fromEntries(c.map((x) => [x.key, x]));
    expect(Object.keys(byKey).sort()).toEqual(["ssl:gone.com", "ssl:late.com", "ssl:soon.com"]);
    expect(byKey["ssl:soon.com"]).toMatchObject({ severity: "warning" });
    expect(byKey["ssl:soon.com"].title).toContain("7 days");
    expect(byKey["ssl:late.com"].severity).toBe("critical");
    expect(byKey["ssl:gone.com"].title).toContain("expired");
  });
});

// ---------------------------------------------------------------------------- reconcile

function memoryStore(): VpsAlertStore & { rows: VpsAlertRow[] } {
  const rows: VpsAlertRow[] = [];
  let n = 0;
  return {
    rows,
    async open() {
      return rows.filter((r) => !r.resolved_at).map((r) => ({ ...r }));
    },
    async insert(row) {
      const r = { ...row, id: `a${++n}` };
      rows.push(r);
      return { ...r };
    },
    async update(id, patch) {
      Object.assign(rows.find((r) => r.id === id)!, patch);
    },
  };
}

const at = (min: number) => new Date(NOW.getTime() + min * 60_000);

describe("processVpsCheck", () => {
  let store: ReturnType<typeof memoryStore>;
  let sent: VpsAlertNotice[];
  const notify = async (n: VpsAlertNotice) => {
    sent.push(n);
  };
  beforeEach(() => {
    store = memoryStore();
    sent = [];
  });

  it("a stopped service waits one check before anyone is told, then is told once", async () => {
    const down = evaluateVps(ok({ services: [svc("nginx", "failed")] }), NOW);
    await processVpsCheck(store, notify, down, true, at(0));
    expect(sent).toEqual([]);
    expect(store.rows).toHaveLength(1);
    await processVpsCheck(store, notify, down, true, at(5));
    expect(sent.map((s) => [s.kind, s.key])).toEqual([["problem", "service:nginx"]]);
    await processVpsCheck(store, notify, down, true, at(10));
    expect(sent).toHaveLength(1);
    expect(store.rows).toHaveLength(1); // still one open row, not a new one per check
  });

  it("a restart that's over before the next check never notifies, and its alert closes quietly", async () => {
    await processVpsCheck(store, notify, evaluateVps(ok({ services: [svc("mariadb", "activating")] }), NOW), true, at(0));
    await processVpsCheck(store, notify, evaluateVps(ok(), NOW), true, at(5));
    expect(sent).toEqual([]);
    expect(store.rows[0].resolved_at).toBe(at(5).toISOString());
  });

  it("a full disk notifies at once, and its recovery notifies too", async () => {
    const full = evaluateVps(ok({ system: system({ disks: [{ ...system().disks[0], used_pct: 91 }] }) }), NOW);
    await processVpsCheck(store, notify, full, true, at(0));
    expect(sent.map((s) => s.kind)).toEqual(["problem"]);
    await processVpsCheck(store, notify, [], true, at(5));
    expect(sent.map((s) => s.kind)).toEqual(["problem", "recovered"]);
    expect(sent[1].title).toMatch(/^Recovered: /);
    expect(new Set(sent.map((s) => s.dedupKey)).size).toBe(2);
  });

  it("an open problem is repeated a day after its last notification", async () => {
    const full = evaluateVps(ok({ system: system({ disks: [{ ...system().disks[0], used_pct: 91 }] }) }), NOW);
    await processVpsCheck(store, notify, full, true, at(0));
    await processVpsCheck(store, notify, full, true, at(23 * 60));
    expect(sent).toHaveLength(1);
    await processVpsCheck(store, notify, full, true, at(24 * 60));
    expect(sent).toHaveLength(2);
    expect(sent[0].dedupKey).not.toBe(sent[1].dedupKey);
  });

  it("while the VPS doesn't answer, other open problems are neither resolved nor re-sent", async () => {
    const full = evaluateVps(ok({ system: system({ disks: [{ ...system().disks[0], used_pct: 91 }] }) }), NOW);
    await processVpsCheck(store, notify, full, true, at(0));
    const down = evaluateVps({ reachable: false, error: "timeout" }, NOW);
    await processVpsCheck(store, notify, down, false, at(5));
    await processVpsCheck(store, notify, down, false, at(10));
    const disk = store.rows.find((r) => r.key === "disk:/")!;
    expect(disk.resolved_at).toBeNull();
    expect(sent.map((s) => s.key)).toEqual(["disk:/", "unreachable"]);
    // back: unreachable recovers; the disk is judged again
    await processVpsCheck(store, notify, [], true, at(15));
    expect(sent.map((s) => `${s.kind}:${s.key}`)).toEqual(["problem:disk:/", "problem:unreachable", "recovered:disk:/", "recovered:unreachable"]);
  });
});

// ---------------------------------------------------------------------------- actions & helpers

describe("VPS actions", () => {
  it("power actions need admin.vps.power, the rest admin.vps.manage", () => {
    expect(VPS_ACTION_PERMISSION["server.reboot"]).toBe("admin.vps.power");
    expect(VPS_ACTION_PERMISSION["updates.install"]).toBe("admin.vps.power");
    for (const a of ["service.restart", "service.reload", "ssl.issue", "f2b.unban"] as const) expect(VPS_ACTION_PERMISSION[a]).toBe("admin.vps.manage");
  });

  it("only listed actions are accepted", () => {
    expect(isVpsAction("service.restart")).toBe(true);
    expect(isVpsAction("shell")).toBe(false);
    expect(isVpsAction("toString")).toBe(false);
    expect(isVpsAction(undefined)).toBe(false);
  });

  it("reboot and updates take no target", () => {
    expect(actionNeedsTarget("server.reboot")).toBe(false);
    expect(actionNeedsTarget("updates.install")).toBe(false);
    expect(actionNeedsTarget("f2b.unban")).toBe(true);
  });
});

describe("format helpers", () => {
  it("formats bytes, durations and relative times", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(9.2 * GB)).toBe("9.2 GB");
    expect(formatBytes(null)).toBe("—");
    expect(formatDuration(93784)).toBe("1d 2h");
    expect(formatDuration(3700)).toBe("1h 1m");
    expect(timeAgo("2026-12-08T11:57:00Z", NOW)).toBe("3 min ago");
    expect(timeAgo("2026-12-10T12:00:00Z", NOW)).toBe("in 2 days");
    expect(daysUntil("2026-12-15 12:00:00", NOW)).toBe(7);
    expect(usageLevel(95)).toBe("critical");
    expect(usageLevel(75)).toBe("warning");
    expect(usageLevel(10)).toBe("ok");
  });
});

// ---------------------------------------------------------------------------- client & routes

const state = vi.hoisted(() => ({
  user: { id: "11111111-2222-3333-4444-555555555555" } as { id: string } | null,
  perms: new Set<string>(),
  inserted: [] as Record<string, unknown>[],
  calls: [] as { url: string; method: string; body: unknown; auth: string | null }[],
  agent: (url: string, method: string, body: unknown): { status: number; json: unknown } => {
    void url; void method; void body;
    return { status: 200, json: { ok: true } };
  },
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: state.user } }) } }),
}));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => state.perms }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({ maybeSingle: async () => ({ data: table === "profiles" ? { display_name: "Aqib" } : null }) }),
        order: () => ({ limit: async () => ({ data: [] }) }),
      }),
      insert: async (row: Record<string, unknown>) => {
        state.inserted.push({ table, ...row });
        return { error: null };
      },
    }),
  }),
}));

describe("VPS Monitor client and routes", () => {
  beforeEach(() => {
    process.env.VPS_AGENT_URL = "https://vpsapi.example.test";
    process.env.VPS_AGENT_TOKEN = "test-token";
    state.user = { id: "11111111-2222-3333-4444-555555555555" };
    state.perms = new Set(["admin.vps.view", "admin.vps.manage"]);
    state.inserted = [];
    state.calls = [];
    state.agent = () => ({ status: 200, json: { ok: true, result: { ok: true, message: "done" } } });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const body = init.body ? JSON.parse(String(init.body)) : null;
      const auth = (init.headers as Record<string, string>)?.Authorization ?? null;
      state.calls.push({ url, method: init.method ?? "GET", body, auth });
      const r = state.agent(url, init.method ?? "GET", body);
      return new Response(JSON.stringify(r.json), { status: r.status, headers: { "Content-Type": "application/json" } });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.VPS_AGENT_URL;
    delete process.env.VPS_AGENT_TOKEN;
  });

  it("a restart goes to the agent with the user's name, and is written to the Activity Log", async () => {
    const { POST } = await import("@/app/api/admin/vps/actions/route");
    const res = await POST(new Request("http://x/api/admin/vps/actions", { method: "POST", body: JSON.stringify({ action: "service.restart", target: "nginx" }) }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, message: "done" });
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toMatchObject({ url: "https://vpsapi.example.test/v1/actions", method: "POST", auth: "Bearer test-token" });
    expect(state.calls[0].body).toEqual({ action: "service.restart", target: "nginx", actor: "Aqib (11111111)" });
    expect(state.inserted).toEqual([
      expect.objectContaining({ table: "activity_log", action: "vps.service.restart", entity_type: "vps", new_value: { target: "nginx", ok: true, message: "done" } }),
    ]);
  });

  it("a reboot needs admin.vps.power: refused without it, before the agent is called", async () => {
    const { POST } = await import("@/app/api/admin/vps/actions/route");
    const res = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "server.reboot" }) }));
    expect(res.status).toBe(403);
    expect(state.calls).toEqual([]);
    state.perms.add("admin.vps.power");
    const ok2 = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "server.reboot", target: "ignored" }) }));
    expect(ok2.status).toBe(200);
    expect(state.calls[0].body).toMatchObject({ action: "server.reboot", target: null });
  });

  it("unknown actions, missing targets and signed-out users are refused", async () => {
    const { POST } = await import("@/app/api/admin/vps/actions/route");
    const bad = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "shell", target: "id" }) }));
    expect(bad.status).toBe(400);
    const noTarget = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "f2b.unban" }) }));
    expect(noTarget.status).toBe(400);
    state.user = null;
    const anon = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "service.restart", target: "nginx" }) }));
    expect(anon.status).toBe(401);
    expect(state.calls).toEqual([]);
  });

  it("an agent refusal is passed on and still logged as a failed attempt", async () => {
    state.agent = () => ({ status: 400, json: { ok: false, error: "that service can't be restarted from the LMS" } });
    const { POST } = await import("@/app/api/admin/vps/actions/route");
    const res = await POST(new Request("http://x", { method: "POST", body: JSON.stringify({ action: "service.restart", target: "ssh" }) }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("can't be restarted");
    expect(state.inserted[0]).toMatchObject({ new_value: { target: "ssh", ok: false } });
  });

  it("read routes need admin.vps.view", async () => {
    state.perms = new Set();
    const { GET } = await import("@/app/api/admin/vps/security/route");
    expect((await GET()).status).toBe(403);
    expect(state.calls).toEqual([]);
  });

  it("logs: the query is passed through and the agent's 4xx comes back as is", async () => {
    state.agent = (url) =>
      url.includes("source=nope")
        ? { status: 400, json: { ok: false, error: "unknown log source" } }
        : { status: 200, json: { ok: true, source: "site-access", file: "/x", lines: ["a"], matched: 1, truncated: false, rotated_from: null } };
    const { GET } = await import("@/app/api/admin/vps/logs/route");
    const res = await GET(new Request("http://x/api/admin/vps/logs?source=site-access&site=a.com&lines=5000&q=GET%20%2F"));
    expect(res.status).toBe(200);
    const sent = new URL(state.calls[0].url);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ source: "site-access", lines: "1000", site: "a.com", q: "GET /" });
    const bad = await GET(new Request("http://x/api/admin/vps/logs?source=nope"));
    expect(bad.status).toBe(400);
  });

  it("the alert check needs the processor secret", async () => {
    process.env.WGE_PROCESSOR_SECRET = "s3cret";
    const { POST } = await import("@/app/api/admin/vps/check/route");
    expect((await POST(new Request("http://x", { method: "POST" }))).status).toBe(401);
    expect(state.calls).toEqual([]);
    delete process.env.WGE_PROCESSOR_SECRET;
  });
});
