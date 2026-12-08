"use client";

import type { VpsOverview, VpsService } from "@/lib/vps/monitorTypes";
import { formatBytes, timeAgo } from "@/lib/vps/format";
import type { LogFocus, RunAction } from "./VpsMonitor";
import { Btn, Card, ErrorNote, Pill, Table, type Tone } from "./ui";

type Ready = Extract<VpsOverview, { configured: true }>;

function stateTone(s: VpsService): Tone {
  if (s.active === "active") return "ok";
  if (s.active === "activating" || s.active === "reloading") return "info";
  if (s.active === "failed") return "critical";
  return s.enabled === "enabled" ? "critical" : "neutral";
}

/** Units with a log the Logs tab can show directly. */
function logSourceFor(unit: string): string | null {
  if (unit === "nginx") return "nginx";
  if (unit === "mariadb" || unit === "mysql") return "mariadb";
  if (unit === "fail2ban") return "fail2ban";
  if (unit === "ufw") return "ufw";
  if (unit === "ssh") return "auth";
  if (unit === "sed-agent" || unit === "sed-agent-ssl.timer") return "agent";
  if (unit === "unattended-upgrades") return "updates";
  if (/^php\d+\.\d+-fpm$/.test(unit)) return "php";
  return null;
}

const DOWNTIME_NOTE: Record<string, string> = {
  nginx: "Every site on the VPS is unreachable for a second or two.",
  mariadb: "WordPress/PHP sites lose their database for a few seconds.",
  "clp-nginx": "The CloudPanel admin is unreachable for a moment; sites are not affected.",
};

export function VpsServicesTab({
  data,
  canManage,
  busy,
  runAction,
  showLogs,
}: {
  data: Ready;
  canManage: boolean;
  busy: boolean;
  runAction: RunAction;
  showLogs: (f: LogFocus) => void;
}) {
  if (!data.services) return <ErrorNote>The VPS didn&apos;t send its services: {data.servicesError}</ErrorNote>;
  const running = data.services.filter((s) => s.active === "active").length;
  return (
    <Card title={`Services · ${running} of ${data.services.length} running`}>
      <Table head={["Service", "Status", "Since", "Memory", "Starts at boot", ""]}>
        {data.services.map((s) => {
          const log = logSourceFor(s.unit);
          const note = DOWNTIME_NOTE[s.unit] ?? (s.unit.includes("php") ? "Sites using this PHP version pause for a second." : "");
          return (
            <tr key={s.unit} className="border-b border-border-subtle last:border-0">
              <td className="px-3 py-2">
                <div className="font-medium text-text">{s.label}</div>
                <div className="text-[11px] text-text-faint font-mono">{s.unit}</div>
              </td>
              <td className="px-3 py-2">
                <Pill tone={stateTone(s)}>
                  {s.active}
                  {s.sub && s.sub !== s.active ? ` · ${s.sub}` : ""}
                </Pill>
              </td>
              <td className="px-3 py-2 text-text-muted whitespace-nowrap" title={s.since ?? undefined}>
                {s.since ? timeAgo(s.since) : "—"}
              </td>
              <td className="px-3 py-2 text-text-muted tabular-nums" title="systemd's figure, including file cache">
                {formatBytes(s.memory)}
              </td>
              <td className="px-3 py-2 text-text-muted">{s.enabled === "enabled" ? "yes" : s.enabled || "—"}</td>
              <td className="px-3 py-2">
                <div className="flex gap-1.5 justify-end">
                  {log && (
                    <Btn onClick={() => showLogs({ source: log })} title="Open this service's log">
                      Log
                    </Btn>
                  )}
                  {canManage && s.reloadable && s.active === "active" && (
                    <Btn
                      disabled={busy}
                      onClick={() => runAction("service.reload", s.unit, `Reload ${s.label}?\n\nIt re-reads its configuration without dropping connections.`)}
                    >
                      Reload
                    </Btn>
                  )}
                  {canManage && s.restartable && (
                    <Btn
                      tone={s.active === "active" ? "default" : "primary"}
                      disabled={busy}
                      onClick={() => runAction("service.restart", s.unit, `${s.active === "active" ? "Restart" : "Start"} ${s.label}?${note ? `\n\n${note}` : ""}`)}
                    >
                      {s.active === "active" ? "Restart" : "Start"}
                    </Btn>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </Table>
      {!canManage && <p className="text-xs text-text-faint mt-2">Restarting services needs the &quot;VPS Monitor: Restart Services&quot; permission.</p>}
    </Card>
  );
}
