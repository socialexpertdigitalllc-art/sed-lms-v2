"use client";

import type { VpsOverview, VpsSiteRow } from "@/lib/vps/monitorTypes";
import { daysUntil, formatBytes } from "@/lib/vps/format";
import type { LogFocus, RunAction } from "./VpsMonitor";
import { Btn, Card, ErrorNote, Pill, Table } from "./ui";

type Ready = Extract<VpsOverview, { configured: true }>;

function SslCell({ site }: { site: VpsSiteRow }) {
  if (site.ssl.type !== "letsencrypt") {
    return <Pill tone="warning">{site.ssl.type === "none" ? "no certificate" : "temporary (self-signed)"}</Pill>;
  }
  const days = daysUntil(site.ssl.expires_at);
  const tone = days === null ? "neutral" : days < 3 ? "critical" : days < 14 ? "warning" : "ok";
  return <Pill tone={tone}>Let&apos;s Encrypt · {days === null ? "?" : days < 0 ? "expired" : `${days} days left`}</Pill>;
}

function typeLabel(s: VpsSiteRow): string {
  if (s.type === "static") return "Static";
  if (s.application && s.application !== "Static") return s.application;
  return s.type;
}

export function VpsSitesTab({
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
  if (!data.sites) return <ErrorNote>{data.sitesError}</ErrorNote>;
  const sites = [...data.sites].sort((a, b) => (b.traffic?.requests ?? 0) - (a.traffic?.requests ?? 0));
  return (
    <Card title={`Sites on the VPS · ${sites.length}`}>
      {data.sitesError && <p className="text-xs text-notready-fg mb-2">{data.sitesError}</p>}
      <Table
        head={["Site", "Type", "SSL", "Disk", "Requests today", "Visitors", "Errors (4xx / 5xx)", "Last visit", ""]}
        empty={sites.length ? undefined : "No sites on the VPS yet."}
      >
        {sites.map((s) => {
          const t = s.traffic;
          return (
            <tr key={s.domain} className="border-b border-border-subtle last:border-0">
              <td className="px-3 py-2">
                <a href={`https://${s.domain}`} target="_blank" rel="noopener noreferrer" className="font-medium text-text hover:text-accent">
                  {s.domain}
                </a>
                <div className="text-[11px] text-text-faint font-mono">{s.user}</div>
              </td>
              <td className="px-3 py-2 text-text-muted">{typeLabel(s)}</td>
              <td className="px-3 py-2">
                <SslCell site={s} />
              </td>
              <td className="px-3 py-2 tabular-nums text-text-muted">{formatBytes(s.disk_bytes)}</td>
              <td className="px-3 py-2 tabular-nums">{t ? t.requests.toLocaleString() : "—"}</td>
              <td className="px-3 py-2 tabular-nums text-text-muted">{t ? t.visitors.toLocaleString() : "—"}</td>
              <td className="px-3 py-2 tabular-nums">
                {t ? (
                  <span>
                    <span className="text-text-muted">{t.status_4xx}</span> / <span className={t.status_5xx ? "text-dropped-fg font-medium" : "text-text-muted"}>{t.status_5xx}</span>
                  </span>
                ) : (
                  "—"
                )}
              </td>
              <td className="px-3 py-2 text-text-muted whitespace-nowrap">{t?.last_request ? t.last_request.replace(/:\d\d \+0000$/, " UTC") : "—"}</td>
              <td className="px-3 py-2">
                <div className="flex gap-1.5 justify-end">
                  <Btn onClick={() => showLogs({ source: "site-access", site: s.domain })}>Visits</Btn>
                  <Btn onClick={() => showLogs({ source: "site-error", site: s.domain })}>Errors</Btn>
                  {canManage && s.ssl.type !== "letsencrypt" && (s.type === "static" || s.type === "php") && (
                    <Btn
                      disabled={busy}
                      onClick={() =>
                        runAction(
                          "ssl.issue",
                          s.domain,
                          `Issue a Let's Encrypt certificate for ${s.domain}?\n\nIt only works once the domain's DNS points at the VPS.`,
                        )
                      }
                    >
                      Issue SSL
                    </Btn>
                  )}
                </div>
              </td>
            </tr>
          );
        })}
      </Table>
      <p className="text-xs text-text-faint mt-2">
        Traffic counts the site&apos;s current access log, which CloudPanel starts afresh every day. Certificates renew by themselves; sites on a temporary
        certificate get a real one automatically within 20 minutes of their DNS pointing at the VPS.
      </p>
    </Card>
  );
}
