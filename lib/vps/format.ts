// Small display helpers for the VPS Monitor (client-safe, pure).

export function formatBytes(n: number | null | undefined, digits = 1): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = Math.abs(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${n < 0 ? "-" : ""}${i === 0 ? v : v.toFixed(digits)} ${units[i]}`;
}

export function formatRate(bytesPerSecond: number | null | undefined): string {
  if (bytesPerSecond === null || bytesPerSecond === undefined) return "—";
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 93784 → "1d 2h", 3700 → "1h 1m", 59 → "59s" */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m`;
  return `${s}s`;
}

/** "3 min ago", "in 2 days" — coarse, for timestamps on the page. */
export function timeAgo(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "—";
  const diff = Math.round((now.getTime() - t) / 1000);
  const abs = Math.abs(diff);
  const [n, unit] =
    abs < 45 ? [abs, "s"] : abs < 3600 ? [Math.round(abs / 60), "min"] : abs < 86400 ? [Math.round(abs / 3600), "h"] : [Math.round(abs / 86400), "d"];
  if (abs < 10) return "just now";
  const text = unit === "d" ? `${n} day${n === 1 ? "" : "s"}` : `${n} ${unit}`;
  return diff >= 0 ? `${text} ago` : `in ${text}`;
}

/** Whole days until a CloudPanel/ISO timestamp (negative once past). */
export function daysUntil(stamp: string | null | undefined, now: Date = new Date()): number | null {
  if (!stamp) return null;
  const d = new Date(stamp.includes("T") ? stamp : `${stamp.replace(" ", "T")}Z`);
  if (Number.isNaN(d.getTime())) return null;
  return Math.floor((d.getTime() - now.getTime()) / 86400_000);
}

/** "warning" from 70%, "critical" from 90% — for a usage bar's colour. */
export function usageLevel(pct: number, warn = 70, critical = 90): "ok" | "warning" | "critical" {
  return pct >= critical ? "critical" : pct >= warn ? "warning" : "ok";
}
