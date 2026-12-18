"use client";

import type { ReactNode } from "react";
import { usageLevel } from "@/lib/vps/format";

export function Card({ title, right, children, className = "" }: { title?: ReactNode; right?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`bg-surface border border-border rounded-lg ${className}`}>
      {(title || right) && (
        <div className="flex items-center justify-between gap-3 px-4 pt-3 pb-2">
          {title ? <h2 className="text-[11px] uppercase tracking-wide text-text-faint font-medium">{title}</h2> : <span />}
          {right}
        </div>
      )}
      <div className={title || right ? "px-4 pb-4" : "p-4"}>{children}</div>
    </section>
  );
}

const TONES = {
  ok: "bg-ready-bg text-ready-fg",
  warning: "bg-notready-bg text-notready-fg",
  critical: "bg-dropped-bg text-dropped-fg",
  neutral: "bg-surface-2 text-text-muted",
  info: "bg-longterm-bg text-longterm-fg",
} as const;
export type Tone = keyof typeof TONES;

export function Pill({ tone, children, dot = true }: { tone: Tone; children: ReactNode; dot?: boolean }) {
  return (
    <span className={`inline-flex items-center gap-1.5 text-xs px-2 py-0.5 rounded-full font-medium whitespace-nowrap ${TONES[tone]}`}>
      {dot && <span className="w-1.5 h-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function UsageBar({ pct, warn, critical }: { pct: number; warn?: number; critical?: number }) {
  const level = usageLevel(pct, warn, critical);
  const color = level === "critical" ? "bg-dropped-fg" : level === "warning" ? "bg-notready-fg" : "bg-ready-fg";
  return (
    <div className="h-1.5 w-full rounded-full bg-surface-2 overflow-hidden" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full ${color}`} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </div>
  );
}

export function Btn({
  children,
  onClick,
  disabled,
  tone = "default",
  title,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  tone?: "default" | "danger" | "primary";
  title?: string;
}) {
  const cls =
    tone === "danger"
      ? "border-dropped-fg/40 text-dropped-fg hover:bg-dropped-bg"
      : tone === "primary"
        ? "border-accent bg-accent text-white hover:opacity-90"
        : "border-border text-text hover:bg-surface-2";
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={`text-xs px-2.5 py-1 rounded-md border font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${cls}`}
    >
      {children}
    </button>
  );
}

export function Table({ head, children, empty }: { head: ReactNode[]; children: ReactNode; empty?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-[10px] uppercase tracking-wide text-text-faint">
            {head.map((h, i) => (
              <th key={i} className="px-3 py-2 font-medium whitespace-nowrap">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
      {empty && <p className="text-sm text-text-faint px-3 py-4">{empty}</p>}
    </div>
  );
}

export function Stat({ label, value, sub, children }: { label: string; value: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return (
    <div className="bg-surface border border-border rounded-lg p-4 min-w-0">
      <div className="text-[10px] uppercase tracking-wide text-text-faint">{label}</div>
      <div className="text-2xl font-semibold text-text mt-1 tabular-nums truncate">{value}</div>
      {sub && <div className="text-xs text-text-muted mt-0.5 truncate">{sub}</div>}
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return <p className="text-sm text-dropped-fg bg-dropped-bg rounded-md px-3 py-2">{children}</p>;
}
