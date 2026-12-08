"use client";

import { useCallback, useEffect, useState } from "react";
import type { VpsSecurity } from "@/lib/vps/monitorTypes";
import { timeAgo } from "@/lib/vps/format";
import type { RunAction } from "./VpsMonitor";
import { Btn, Card, ErrorNote, Pill, Stat, Table } from "./ui";

export function VpsSecurityTab({ canManage, busy, runAction }: { canManage: boolean; busy: boolean; runAction: RunAction }) {
  const [data, setData] = useState<VpsSecurity | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/vps/security", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setData(json as VpsSecurity);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the security status");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // after an unban, look again once the action has finished
  useEffect(() => {
    if (!busy) void load();
  }, [busy, load]);

  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data) return <p className="text-sm text-text-faint">Loading the security status…</p>;
  const banned = data.fail2ban.reduce((n, j) => n + j.currently_banned, 0);
  const sshd = data.ssh.settings;

  return (
    <div className="space-y-4">
      {data.advice.length > 0 && (
        <div className="rounded-md px-3 py-2 text-sm bg-notready-bg text-notready-fg space-y-1">
          {data.advice.map((a) => (
            <div key={a}>⚠ {a}</div>
          ))}
          <div className="text-xs opacity-80">These are changed over SSH on purpose: a wrong SSH setting from a web page could lock everyone out.</div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Failed SSH logins (24 h)" value={data.ssh.failed_24h.toLocaleString()} sub="bots guessing passwords" />
        <Stat label="IPs banned now" value={banned} sub={`${data.fail2ban.reduce((n, j) => n + j.total_banned, 0).toLocaleString()} bans in total`} />
        <Stat label="Firewall" value={data.firewall.active ? "On" : "Off"} sub={`${data.firewall.rules.length} rules`} />
        <Stat
          label="SSH"
          value={`port ${sshd.port ?? "?"}`}
          sub={`root login: ${sshd.permit_root_login ?? "?"} · passwords: ${sshd.password_authentication ?? "?"}`}
        />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card title="Banned by fail2ban">
          {data.fail2ban.length === 0 && <p className="text-sm text-text-faint">fail2ban has no jails.</p>}
          {data.fail2ban.map((j) => (
            <div key={j.jail} className="mb-3 last:mb-0">
              <div className="text-sm text-text mb-1">
                <span className="font-medium">{j.jail}</span>
                <span className="text-text-muted">
                  {" "}
                  · {j.currently_banned} banned now · {j.currently_failed} failing now · {j.total_failed.toLocaleString()} failures in total
                </span>
              </div>
              {j.banned_ips.length === 0 ? (
                <p className="text-xs text-text-faint">Nobody is banned right now.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {j.banned_ips.map((ip) => (
                    <span key={ip} className="inline-flex items-center gap-1.5 text-xs font-mono bg-surface-2 rounded px-2 py-1">
                      {ip}
                      {canManage && (
                        <button
                          type="button"
                          disabled={busy}
                          className="text-accent hover:underline disabled:opacity-50 font-sans"
                          onClick={() => runAction("f2b.unban", ip, `Unban ${ip}?\n\nOnly do this for an address you know (e.g. the office or a client who mistyped a password).`)}
                        >
                          unban
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
        </Card>

        <Card title="Recent successful SSH logins">
          <Table head={["When", "User", "From", "How"]} empty={data.ssh.recent_logins.length ? undefined : "None in the current log."}>
            {data.ssh.recent_logins.map((l, i) => (
              <tr key={i} className="border-b border-border-subtle last:border-0">
                <td className="px-3 py-1.5 text-text-muted whitespace-nowrap" title={l.time}>
                  {timeAgo(l.time)}
                </td>
                <td className="px-3 py-1.5">{l.user}</td>
                <td className="px-3 py-1.5 font-mono text-xs">{l.ip}</td>
                <td className="px-3 py-1.5">
                  <Pill tone={l.method === "publickey" ? "ok" : "warning"}>{l.method}</Pill>
                </td>
              </tr>
            ))}
          </Table>
        </Card>

        <Card title="Most failed logins by IP (24 h)">
          <Table head={["IP", "Attempts"]} empty={data.ssh.top_ips.length ? undefined : "No failed logins."}>
            {data.ssh.top_ips.map((x) => (
              <tr key={x.ip} className="border-b border-border-subtle last:border-0">
                <td className="px-3 py-1.5 font-mono text-xs">{x.ip}</td>
                <td className="px-3 py-1.5 tabular-nums">{x.attempts}</td>
              </tr>
            ))}
          </Table>
        </Card>

        <Card title="User names they tried (24 h)">
          <Table head={["User", "Attempts"]} empty={data.ssh.top_users.length ? undefined : "No failed logins."}>
            {data.ssh.top_users.map((x) => (
              <tr key={x.user} className="border-b border-border-subtle last:border-0">
                <td className="px-3 py-1.5 font-mono text-xs">{x.user}</td>
                <td className="px-3 py-1.5 tabular-nums">{x.attempts}</td>
              </tr>
            ))}
          </Table>
        </Card>
      </div>

      <Card title={`Firewall rules (ufw ${data.firewall.active ? "on" : "off"})`} right={<Btn onClick={() => void load()}>Refresh</Btn>}>
        <ul className="text-xs font-mono space-y-1">
          {data.firewall.rules.map((r, i) => (
            <li key={i} className="bg-surface-2 rounded px-2 py-1">
              {r}
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
