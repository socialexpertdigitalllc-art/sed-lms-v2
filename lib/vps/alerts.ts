// VPS Monitor alerts: every 5 minutes the instrumentation poller calls
// POST /api/admin/vps/check, which takes a snapshot of the VPS, turns it into
// conditions (evaluateVps) and reconciles them with the open rows of
// public.vps_alerts (processVpsCheck):
//   - a new condition opens an alert; it notifies once it has lasted its grace
//     period (a service restarting, a one-off CPU burst and a single missed
//     check don't page anyone),
//   - a condition still there a day after its last notification notifies again,
//   - a condition that's gone resolves its alert, with a "recovered"
//     notification if the problem had been notified.
// While the VPS doesn't answer, nothing else can be known, so only the
// "unreachable" alert changes.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { VpsSite } from "./client";
import type { VpsService, VpsSystem } from "./monitor";

export type VpsAlertSeverity = "warning" | "critical";

export interface VpsCondition {
  key: string;
  severity: VpsAlertSeverity;
  title: string;
  body: string;
  /** how long it must last before anyone is notified */
  graceMs: number;
}

export interface VpsSnapshot {
  reachable: boolean;
  error?: string;
  system?: VpsSystem | null;
  services?: VpsService[] | null;
  sites?: VpsSite[] | null;
}

export const DISK_WARN_PCT = 85;
export const DISK_CRITICAL_PCT = 95;
export const MEMORY_AVAILABLE_MIN = 0.1;
export const SSL_WARN_DAYS = 14;
export const REMIND_AFTER_MS = 24 * 3600_000;

const MIN = 60_000;
/** checks run every 5 minutes: a grace just under a multiple of that means "the next check" */
const GRACE = { unreachable: 4 * MIN, service: 4 * MIN, memory: 9 * MIN, load: 14 * MIN, now: 0 };

/** Services that must run when enabled. PHP-FPM versions are matched separately. */
const WATCHED_SERVICES = new Set([
  "nginx", "mariadb", "mysql", "fail2ban", "ufw", "cron", "ssh",
  "clp-agent", "clp-nginx", "clp-php-fpm", "redis-server", "memcached", "varnish", "proftpd",
]);
const PHP_FPM = /^php\d+\.\d+-fpm$/;

function gb(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

/** CloudPanel's "2027-03-07 22:17:27" (UTC) */
function parseUtc(s: string | null): Date | null {
  if (!s) return null;
  const d = new Date(s.includes("T") ? s : `${s.replace(" ", "T")}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function evaluateVps(s: VpsSnapshot, now: Date = new Date()): VpsCondition[] {
  if (!s.reachable) {
    return [{
      key: "unreachable",
      severity: "critical",
      title: "VPS is not answering",
      body: `The LMS could not reach the VPS agent: ${s.error ?? "no answer"}. Sites on the VPS may be down too.`,
      graceMs: GRACE.unreachable,
    }];
  }
  const out: VpsCondition[] = [];
  const sys = s.system;
  if (sys) {
    for (const d of sys.disks) {
      if (d.used_pct >= DISK_WARN_PCT) {
        out.push({
          key: `disk:${d.mount}`,
          severity: d.used_pct >= DISK_CRITICAL_PCT ? "critical" : "warning",
          title: `VPS disk ${d.mount} is ${Math.round(d.used_pct)}% full`,
          body: `${gb(d.free)} free of ${gb(d.total)}. Clear old backups/logs or grow the disk before it fills.`,
          graceMs: GRACE.now,
        });
      }
    }
    const m = sys.memory;
    if (m.total > 0 && m.available / m.total < MEMORY_AVAILABLE_MIN) {
      out.push({
        key: "memory",
        severity: m.available / m.total < 0.05 ? "critical" : "warning",
        title: `VPS memory is almost full (${gb(m.available)} free)`,
        body: `${gb(m.used)} of ${gb(m.total)} in use for over 10 minutes. See Processes in the VPS Monitor.`,
        graceMs: GRACE.memory,
      });
    }
    const cores = Math.max(1, sys.cpu.cores);
    if (sys.load[2] > cores * 2) {
      out.push({
        key: "load",
        severity: sys.load[2] > cores * 4 ? "critical" : "warning",
        title: `VPS is overloaded (load ${sys.load[2].toFixed(1)} on ${cores} cores)`,
        body: "The 15-minute load average has been over twice the CPU count. Sites may be slow; see Processes in the VPS Monitor.",
        graceMs: GRACE.load,
      });
    }
  }
  for (const svc of s.services ?? []) {
    const watched = WATCHED_SERVICES.has(svc.unit) || PHP_FPM.test(svc.unit);
    if (!watched || svc.enabled !== "enabled" || svc.active === "active") continue;
    out.push({
      key: `service:${svc.unit}`,
      severity: "critical",
      title: `VPS service stopped: ${svc.label}`,
      body: `${svc.unit} is ${svc.active}${svc.sub ? ` (${svc.sub})` : ""}. Restart it from the VPS Monitor's Services tab.`,
      graceMs: GRACE.service,
    });
  }
  for (const site of s.sites ?? []) {
    if (site.ssl.type !== "letsencrypt") continue;
    const exp = parseUtc(site.ssl.expires_at);
    if (!exp) continue;
    const days = Math.floor((exp.getTime() - now.getTime()) / (24 * 3600_000));
    if (days < SSL_WARN_DAYS) {
      out.push({
        key: `ssl:${site.domain}`,
        severity: days < 3 ? "critical" : "warning",
        title: days < 0 ? `SSL certificate expired: ${site.domain}` : `SSL certificate for ${site.domain} expires in ${days} day${days === 1 ? "" : "s"}`,
        body: "CloudPanel should renew it by itself; it hasn't. Check that the domain still points at the VPS, then issue it again from the Sites tab.",
        graceMs: GRACE.now,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------- reconcile

export interface VpsAlertRow {
  id: string;
  key: string;
  severity: VpsAlertSeverity;
  title: string;
  body: string;
  first_seen: string;
  last_seen: string;
  notified_at: string | null;
  resolved_at: string | null;
}

export interface VpsAlertStore {
  open(): Promise<VpsAlertRow[]>;
  insert(row: Omit<VpsAlertRow, "id">): Promise<VpsAlertRow>;
  update(id: string, patch: Partial<Omit<VpsAlertRow, "id" | "key">>): Promise<void>;
}

export interface VpsAlertNotice {
  kind: "problem" | "recovered";
  key: string;
  severity: VpsAlertSeverity;
  title: string;
  body: string;
  dedupKey: string;
}

export type VpsNotifier = (n: VpsAlertNotice) => Promise<void>;

export interface VpsCheckSummary {
  open: string[];
  notified: string[];
  resolved: string[];
}

export async function processVpsCheck(
  store: VpsAlertStore,
  notifyFn: VpsNotifier,
  conditions: VpsCondition[],
  reachable: boolean,
  now: Date = new Date(),
): Promise<VpsCheckSummary> {
  const iso = now.toISOString();
  const open = await store.open();
  const byKey = new Map(open.map((r) => [r.key, r]));
  const summary: VpsCheckSummary = { open: [], notified: [], resolved: [] };

  for (const c of conditions) {
    let row = byKey.get(c.key);
    if (!row) {
      row = await store.insert({
        key: c.key, severity: c.severity, title: c.title, body: c.body,
        first_seen: iso, last_seen: iso, notified_at: null, resolved_at: null,
      });
    } else {
      await store.update(row.id, { severity: c.severity, title: c.title, body: c.body, last_seen: iso });
    }
    summary.open.push(c.key);
    const age = now.getTime() - new Date(row.first_seen).getTime();
    const sinceNotified = row.notified_at ? now.getTime() - new Date(row.notified_at).getTime() : null;
    const due = sinceNotified === null ? age >= c.graceMs : sinceNotified >= REMIND_AFTER_MS;
    if (due) {
      await notifyFn({
        kind: "problem", key: c.key, severity: c.severity, title: c.title, body: c.body,
        dedupKey: `vps_alert:${row.id}:${iso.slice(0, 13)}`,
      });
      await store.update(row.id, { notified_at: iso });
      summary.notified.push(c.key);
    }
  }

  const current = new Set(conditions.map((c) => c.key));
  for (const row of open) {
    if (current.has(row.key)) continue;
    // the VPS didn't answer: only "unreachable" itself can be judged
    if (!reachable && row.key !== "unreachable") continue;
    await store.update(row.id, { resolved_at: iso, last_seen: iso });
    summary.resolved.push(row.key);
    if (row.notified_at) {
      await notifyFn({
        kind: "recovered", key: row.key, severity: row.severity,
        title: `Recovered: ${row.title}`,
        body: "The VPS Monitor no longer sees this problem.",
        dedupKey: `vps_alert:${row.id}:resolved`,
      });
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------- real wiring

export function supabaseAlertStore(admin: SupabaseClient): VpsAlertStore {
  return {
    async open() {
      const { data, error } = await admin.from("vps_alerts").select("*").is("resolved_at", null);
      if (error) throw new Error(`vps_alerts: ${error.message}`);
      return (data ?? []) as VpsAlertRow[];
    },
    async insert(row) {
      const { data, error } = await admin.from("vps_alerts").insert(row).select("*").single();
      if (error) throw new Error(`vps_alerts: ${error.message}`);
      return data as VpsAlertRow;
    },
    async update(id, patch) {
      const { error } = await admin.from("vps_alerts").update(patch).eq("id", id);
      if (error) throw new Error(`vps_alerts: ${error.message}`);
    },
  };
}
