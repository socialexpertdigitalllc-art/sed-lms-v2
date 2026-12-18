// VPS Monitor — the LMS side of the agent's monitoring endpoints
// (ops/vps-agent/sed_monitor.py). Read-only calls plus the fixed list of
// maintenance actions; there is deliberately no "run a command" call.
//
//   GET  /v1/system        CPU, memory, disks, network, load, updates, processes
//   GET  /v1/metrics       CloudPanel's per-minute history (about 2 days)
//   GET  /v1/services      systemd state of the server's services
//   GET  /v1/log-sources   the logs that can be read
//   GET  /v1/logs          the tail of one of them, secrets masked
//   GET  /v1/security      fail2ban, SSH logins, firewall, sshd settings
//   GET  /v1/site-stats    disk use and today's traffic per site
//   POST /v1/actions       {action, target, actor}
import { vpsAgentCall, vpsAgentMessage, vpsConfigured } from "./client";
import type {
  MetricsRange, VpsActionName, VpsActionResult, VpsLogSource, VpsLogs, VpsMetrics, VpsResult,
  VpsSecurity, VpsService, VpsSiteStats, VpsSystem,
} from "./monitorTypes";

export * from "./monitorTypes";

// ---------------------------------------------------------------------------- calls

const NOT_CONFIGURED = { ok: false as const, status: 503, error: "The VPS agent is not configured (VPS_AGENT_URL / VPS_AGENT_TOKEN)." };

async function get<T>(path: string, pick: (json: Record<string, unknown>) => T, timeoutMs?: number): Promise<VpsResult<T>> {
  if (!vpsConfigured()) return NOT_CONFIGURED;
  const r = await vpsAgentCall(path, { method: "GET", timeoutMs });
  if (!r.ok || !r.json) return { ok: false, status: r.status || 502, error: vpsAgentMessage(r) };
  return { ok: true, data: pick(r.json) };
}

export function getVpsSystem(): Promise<VpsResult<VpsSystem>> {
  return get("/v1/system", (j) => j.system as VpsSystem);
}

export function getVpsServices(): Promise<VpsResult<VpsService[]>> {
  return get("/v1/services", (j) => (j.services as VpsService[]) ?? []);
}

export function getVpsMetrics(range: MetricsRange): Promise<VpsResult<VpsMetrics>> {
  return get(`/v1/metrics?range=${encodeURIComponent(range)}`, (j) => j as unknown as VpsMetrics);
}

export function getVpsLogSources(): Promise<VpsResult<VpsLogSource[]>> {
  return get("/v1/log-sources", (j) => (j.sources as VpsLogSource[]) ?? []);
}

export function getVpsLogs(p: { source: string; site?: string | null; lines?: number; q?: string | null }): Promise<VpsResult<VpsLogs>> {
  const qs = new URLSearchParams({ source: p.source, lines: String(p.lines ?? 200) });
  if (p.site) qs.set("site", p.site);
  if (p.q) qs.set("q", p.q);
  return get(`/v1/logs?${qs.toString()}`, (j) => j as unknown as VpsLogs);
}

export function getVpsSecurity(): Promise<VpsResult<VpsSecurity>> {
  return get("/v1/security", (j) => j.security as VpsSecurity);
}

export function getVpsSiteStats(): Promise<VpsResult<VpsSiteStats[]>> {
  // du over every site is cached on the VPS, but the first call after a restart walks them all
  return get("/v1/site-stats", (j) => (j.sites as VpsSiteStats[]) ?? [], 60_000);
}

/** One maintenance action. Never retried: it may already have happened. */
export async function runVpsAction(action: VpsActionName, target: string | null, actor: string): Promise<VpsResult<VpsActionResult>> {
  if (!vpsConfigured()) return NOT_CONFIGURED;
  const r = await vpsAgentCall("/v1/actions", {
    method: "POST",
    json: { action, target, actor },
    // a restart of the database or a certificate can take a while
    timeoutMs: action === "ssl.issue" ? 300_000 : 150_000,
  });
  if (!r.ok || !r.json) return { ok: false, status: r.status || 502, error: vpsAgentMessage(r) };
  const result = (r.json.result ?? {}) as VpsActionResult;
  return { ok: true, data: { ...result, ok: Boolean(result.ok), message: String(result.message ?? "") } };
}
