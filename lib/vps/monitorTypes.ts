// VPS Monitor types and constants shared by the server (lib/vps/monitor.ts,
// the API routes) and the page's client components. Pure: no env, no fetch —
// safe to import from a "use client" file.

export type VpsResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string };

export interface VpsProcess {
  pid: number;
  name: string;
  user: string;
  cpu_pct: number;
  rss: number;
  cmd: string;
}

export interface VpsDisk {
  mount: string;
  device: string;
  fs: string;
  total: number;
  used: number;
  free: number;
  used_pct: number;
  inodes_used_pct: number;
}

export interface VpsSystem {
  hostname: string;
  os: string;
  kernel: string;
  time: string;
  uptime_s: number;
  boot_time: string;
  cpu: { cores: number; model: string; used_pct: number };
  load: [number, number, number];
  memory: { total: number; available: number; used: number; cached: number; used_pct: number; swap_total: number; swap_used: number };
  disks: VpsDisk[];
  network: { iface: string; rx_bytes: number; tx_bytes: number; rx_per_s: number | null; tx_per_s: number | null }[];
  updates: {
    pending: number | null;
    security: number | null;
    esm_only: number;
    checked_at: string | null;
    reboot_required: boolean;
    reboot_packages: string[];
  };
  processes: { total: number; by_cpu: VpsProcess[]; by_memory: VpsProcess[] };
}

export interface VpsService {
  unit: string;
  label: string;
  description: string;
  active: string;
  sub: string;
  since: string | null;
  memory: number | null;
  enabled: string;
  restartable: boolean;
  reloadable: boolean;
}

export type MetricsRange = "1h" | "6h" | "24h" | "48h" | "7d";
export const METRICS_RANGES: MetricsRange[] = ["1h", "6h", "24h", "48h", "7d"];

export interface VpsMetricPoint {
  t: string;
  cpu?: number;
  memory?: number;
  load1?: number;
  load5?: number;
  load15?: number;
  [disk: `disk:${string}`]: number | undefined;
}

export interface VpsMetrics {
  range: MetricsRange;
  points: VpsMetricPoint[];
  disks: string[];
  history_starts: string | null;
}

export interface VpsLogSource {
  id: string;
  label: string;
  per_site: boolean;
}

export interface VpsLogs {
  source: string;
  file: string;
  size?: number;
  modified?: string;
  lines: string[];
  matched: number;
  truncated: boolean;
  rotated_from: string | null;
}

export interface VpsSecurity {
  fail2ban: {
    jail: string;
    currently_failed: number;
    total_failed: number;
    currently_banned: number;
    total_banned: number;
    banned_ips: string[];
  }[];
  ssh: {
    failed_24h: number;
    top_ips: { ip: string; attempts: number }[];
    top_users: { user: string; attempts: number }[];
    recent_logins: { time: string; method: string; user: string; ip: string }[];
    settings: { port?: string; permit_root_login?: string; password_authentication?: string };
  };
  firewall: { active: boolean; rules: string[] };
  advice: string[];
}

export interface VpsSiteStats {
  domain: string;
  disk_bytes: number | null;
  traffic: {
    requests: number;
    status_2xx: number;
    status_3xx: number;
    status_4xx: number;
    status_5xx: number;
    bytes: number;
    visitors: number;
    last_request: string | null;
    partial?: boolean;
  };
}

// ---------------------------------------------------------------------------- actions

export type VpsActionName = "service.restart" | "service.reload" | "ssl.issue" | "f2b.unban" | "server.reboot" | "updates.install";

/** Which permission each action needs: power actions take the server (or its packages) down. */
export const VPS_ACTION_PERMISSION: Record<VpsActionName, "admin.vps.manage" | "admin.vps.power"> = {
  "service.restart": "admin.vps.manage",
  "service.reload": "admin.vps.manage",
  "ssl.issue": "admin.vps.manage",
  "f2b.unban": "admin.vps.manage",
  "server.reboot": "admin.vps.power",
  "updates.install": "admin.vps.power",
};

export const VPS_ACTION_LABEL: Record<VpsActionName, string> = {
  "service.restart": "Restart service",
  "service.reload": "Reload service",
  "ssl.issue": "Issue SSL certificate",
  "f2b.unban": "Unban IP",
  "server.reboot": "Reboot server",
  "updates.install": "Install security updates",
};

export function isVpsAction(x: unknown): x is VpsActionName {
  return typeof x === "string" && Object.prototype.hasOwnProperty.call(VPS_ACTION_PERMISSION, x);
}

/** Actions that act on something need a target; the power actions take none. */
export function actionNeedsTarget(action: VpsActionName): boolean {
  return action !== "server.reboot" && action !== "updates.install";
}

export interface VpsActionResult {
  ok: boolean;
  message: string;
  [k: string]: unknown;
}

// ---------------------------------------------------------------------------- page data

export interface VpsSiteRow {
  domain: string;
  type: string;
  application: string | null;
  user: string;
  root: string;
  ssl: { type: "letsencrypt" | "self-signed" | "none"; expires_at: string | null };
  disk_bytes: number | null;
  traffic: VpsSiteStats["traffic"] | null;
}

export interface VpsAlert {
  id: string;
  key: string;
  severity: "warning" | "critical";
  title: string;
  body: string;
  first_seen: string;
  last_seen: string;
  notified_at: string | null;
  resolved_at: string | null;
}

/** GET /api/admin/vps/overview */
export type VpsOverview =
  | { configured: false }
  | {
      configured: true;
      serverIp: string;
      fetchedAt: string;
      system: VpsSystem | null;
      systemError: string | null;
      services: VpsService[] | null;
      servicesError: string | null;
      sites: VpsSiteRow[] | null;
      sitesError: string | null;
      alerts: VpsAlert[];
    };

export interface VpsActivityRow {
  id: string;
  user_id: string | null;
  user_name: string;
  action: string;
  new_value: { target?: string | null; ok?: boolean; message?: string } | null;
  created_at: string;
}
