"use client";

import { useEffect, useState } from "react";
import { VPS_ACTION_LABEL, isVpsAction, type VpsActivityRow, type VpsAlert } from "@/lib/vps/monitorTypes";
import { timeAgo } from "@/lib/vps/format";
import { Card, ErrorNote, Pill, Table } from "./ui";

function actionLabel(action: string): string {
  const name = action.replace(/^vps\./, "");
  return isVpsAction(name) ? VPS_ACTION_LABEL[name] : name;
}

export function VpsActivityTab({ alerts }: { alerts: VpsAlert[] }) {
  const [rows, setRows] = useState<VpsActivityRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/admin/vps/activity", { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json().catch(() => null);
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        setRows((j?.actions ?? []) as VpsActivityRow[]);
      })
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load the activity"));
  }, []);

  return (
    <div className="space-y-4">
      <Card title="Alerts (checked every 5 minutes)">
        <Table head={["Started", "Problem", "Status", "Notified"]} empty={alerts.length ? undefined : "No alerts so far. Admins are notified when one starts and when it's fixed."}>
          {alerts.map((a) => (
            <tr key={a.id} className="border-b border-border-subtle last:border-0 align-top">
              <td className="px-3 py-2 text-text-muted whitespace-nowrap" title={a.first_seen}>
                {timeAgo(a.first_seen)}
              </td>
              <td className="px-3 py-2">
                <div className="font-medium text-text">{a.title}</div>
                <div className="text-xs text-text-muted">{a.body}</div>
              </td>
              <td className="px-3 py-2 whitespace-nowrap">
                {a.resolved_at ? (
                  <Pill tone="ok">fixed {timeAgo(a.resolved_at)}</Pill>
                ) : (
                  <Pill tone={a.severity === "critical" ? "critical" : "warning"}>open · {a.severity}</Pill>
                )}
              </td>
              <td className="px-3 py-2 text-text-muted whitespace-nowrap">{a.notified_at ? timeAgo(a.notified_at) : "not yet"}</td>
            </tr>
          ))}
        </Table>
      </Card>

      <Card title="Actions taken from the LMS">
        {error && <ErrorNote>{error}</ErrorNote>}
        {!rows && !error && <p className="text-sm text-text-faint">Loading…</p>}
        {rows && (
          <Table head={["When", "Who", "Action", "Target", "Result"]} empty={rows.length ? undefined : "No actions yet."}>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-border-subtle last:border-0 align-top">
                <td className="px-3 py-2 text-text-muted whitespace-nowrap" title={r.created_at}>
                  {timeAgo(r.created_at)}
                </td>
                <td className="px-3 py-2">{r.user_name}</td>
                <td className="px-3 py-2">{actionLabel(r.action)}</td>
                <td className="px-3 py-2 font-mono text-xs">{r.new_value?.target ?? "—"}</td>
                <td className="px-3 py-2">
                  <Pill tone={r.new_value?.ok ? "ok" : "critical"}>{r.new_value?.ok ? "ok" : "failed"}</Pill>
                  {r.new_value?.message && <div className="text-xs text-text-muted mt-0.5 max-w-[420px]">{r.new_value.message}</div>}
                </td>
              </tr>
            ))}
          </Table>
        )}
        <p className="text-xs text-text-faint mt-2">The same actions are in the VPS&apos;s own log (Logs → SED agent) with the user&apos;s name.</p>
      </Card>
    </div>
  );
}
