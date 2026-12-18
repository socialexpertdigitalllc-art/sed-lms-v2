"use client";

import { useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";
import { Pill } from "@/components/common/Panel";
import { inputCls } from "@/components/forms/Field";
import { formatDateTime } from "@/lib/leads/format";
import { cn } from "@/lib/utils";

export interface McpAuditRow {
  id: string;
  user_id: string | null;
  tool: string;
  ok: boolean;
  summary: string | null;
  duration_ms: number | null;
  created_at: string;
}

/** What Claude was asked to do, newest first. */
export function McpAuditTable({
  rows,
  nameById,
  people,
  tools,
  person,
  tool,
}: {
  rows: McpAuditRow[];
  nameById: Record<string, string>;
  people: string[];
  tools: string[];
  person: string;
  tool: string;
}) {
  const router = useRouter();
  const path = usePathname();
  const [pending, startTransition] = useTransition();

  function filter(next: { person?: string; tool?: string }) {
    const query = new URLSearchParams(Object.entries({ person, tool, ...next }).filter(([, v]) => v)).toString();
    startTransition(() => router.replace(query ? `${path}?${query}` : path));
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-3">
        <select aria-label="Person" value={person} onChange={(e) => filter({ person: e.target.value })} className={cn(inputCls, "w-auto min-w-44")}>
          <option value="">Everyone</option>
          {people.map((id) => (
            <option key={id} value={id}>
              {nameById[id] ?? "Unknown"}
            </option>
          ))}
        </select>
        <select aria-label="Tool" value={tool} onChange={(e) => filter({ tool: e.target.value })} className={cn(inputCls, "w-auto min-w-44")}>
          <option value="">Every tool</option>
          {tools.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>

      <div className={cn("overflow-hidden rounded-lg border border-border bg-surface", pending && "opacity-60")}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-surface-2">
              <tr className="border-b border-border text-left text-[10px] uppercase tracking-wide text-text-faint">
                <th className="px-4 py-3">When</th>
                <th className="px-4 py-3">Person</th>
                <th className="px-4 py-3">Tool</th>
                <th className="px-4 py-3">Result</th>
                <th className="px-4 py-3">What happened</th>
                <th className="px-4 py-3 text-right">Took</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-text-faint">
                    {person || tool ? "Nothing matches." : "Claude has not been used yet."}
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.id} className="border-b border-border-subtle align-top last:border-0">
                    <td className="whitespace-nowrap px-4 py-2 text-text-muted" suppressHydrationWarning>
                      {formatDateTime(r.created_at)}
                    </td>
                    <td className="whitespace-nowrap px-4 py-2 text-text">{r.user_id ? (nameById[r.user_id] ?? "—") : "—"}</td>
                    <td className="px-4 py-2 font-mono text-xs text-text">{r.tool}</td>
                    <td className="px-4 py-2">
                      <Pill tone={r.ok ? "ready" : "dropped"}>{r.ok ? "Done" : "Refused"}</Pill>
                    </td>
                    <td className="max-w-md break-words px-4 py-2 text-text-muted">{r.summary ?? "—"}</td>
                    <td className="whitespace-nowrap px-4 py-2 text-right font-mono text-xs text-text-faint">
                      {r.duration_ms === null ? "—" : `${(r.duration_ms / 1000).toFixed(1)} s`}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
