"use client";

import type { VpsOverview, VpsProcess } from "@/lib/vps/monitorTypes";
import { formatBytes, formatDuration, formatRate, timeAgo } from "@/lib/vps/format";
import type { RunAction } from "./VpsMonitor";
import { VpsCharts } from "./VpsCharts";
import { Btn, Card, ErrorNote, Stat, Table, UsageBar } from "./ui";

type Ready = Extract<VpsOverview, { configured: true }>;

function ProcessTable({ rows, sortBy }: { rows: VpsProcess[]; sortBy: "cpu" | "memory" }) {
  return (
    <Table head={["Process", "User", sortBy === "cpu" ? "CPU" : "Memory", sortBy === "cpu" ? "Memory" : "CPU"]}>
      {rows.map((p) => (
        <tr key={`${sortBy}-${p.pid}`} className="border-b border-border-subtle last:border-0 align-top">
          <td className="px-3 py-1.5 max-w-[320px]">
            <div className="font-medium text-text">{p.name}</div>
            <div className="text-[11px] text-text-faint font-mono truncate" title={p.cmd}>
              {p.cmd || `pid ${p.pid}`}
            </div>
          </td>
          <td className="px-3 py-1.5 text-text-muted">{p.user}</td>
          <td className="px-3 py-1.5 tabular-nums">{sortBy === "cpu" ? `${p.cpu_pct.toFixed(1)}%` : formatBytes(p.rss)}</td>
          <td className="px-3 py-1.5 tabular-nums text-text-muted">{sortBy === "cpu" ? formatBytes(p.rss) : `${p.cpu_pct.toFixed(1)}%`}</td>
        </tr>
      ))}
    </Table>
  );
}

export function VpsOverviewTab({ data, canPower, busy, runAction }: { data: Ready; canPower: boolean; busy: boolean; runAction: RunAction }) {
  const sys = data.system;
  if (!sys) return <ErrorNote>The VPS didn&apos;t send its status: {data.systemError}</ErrorNote>;
  const mem = sys.memory;
  const root = sys.disks.find((d) => d.mount === "/") ?? sys.disks[0];
  const net = sys.network[0];
  const loadPct = (sys.load[0] / Math.max(1, sys.cpu.cores)) * 100;
  const up = sys.updates;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label="CPU" value={`${sys.cpu.used_pct.toFixed(0)}%`} sub={`${sys.cpu.cores} cores · ${sys.cpu.model.replace(/\(R\)|\(TM\)|CPU /g, "")}`}>
          <UsageBar pct={sys.cpu.used_pct} />
        </Stat>
        <Stat label="Memory" value={`${mem.used_pct.toFixed(0)}%`} sub={`${formatBytes(mem.used)} of ${formatBytes(mem.total)} · swap ${formatBytes(mem.swap_used)}`}>
          <UsageBar pct={mem.used_pct} warn={80} critical={92} />
        </Stat>
        {root && (
          <Stat label={`Disk ${root.mount}`} value={`${root.used_pct.toFixed(0)}%`} sub={`${formatBytes(root.free)} free of ${formatBytes(root.total)}`}>
            <UsageBar pct={root.used_pct} warn={75} critical={85} />
          </Stat>
        )}
        <Stat label="Load (1 / 5 / 15 min)" value={sys.load[0].toFixed(2)} sub={`${sys.load[1].toFixed(2)} · ${sys.load[2].toFixed(2)} on ${sys.cpu.cores} cores`}>
          <UsageBar pct={loadPct} warn={100} critical={200} />
        </Stat>
        <Stat label="Uptime" value={formatDuration(sys.uptime_s)} sub={`since ${new Date(sys.boot_time).toLocaleString()}`} />
        <Stat
          label={`Network${net ? ` (${net.iface})` : ""}`}
          value={net ? formatRate((net.rx_per_s ?? 0) + (net.tx_per_s ?? 0)) : "—"}
          sub={net ? `↓ ${formatRate(net.rx_per_s)} · ↑ ${formatRate(net.tx_per_s)}` : undefined}
        />
      </div>

      <VpsCharts cores={sys.cpu.cores} />

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        <Card title="Disks">
          <div className="space-y-3">
            {sys.disks.map((d) => (
              <div key={d.device}>
                <div className="flex justify-between text-sm">
                  <span className="font-medium text-text">{d.mount}</span>
                  <span className="text-text-muted tabular-nums">
                    {formatBytes(d.used)} / {formatBytes(d.total)} ({d.used_pct.toFixed(0)}%)
                  </span>
                </div>
                <UsageBar pct={d.used_pct} warn={75} critical={85} />
                <div className="text-[11px] text-text-faint mt-0.5">
                  {d.device} · {d.fs} · files {d.inodes_used_pct.toFixed(0)}% of capacity
                </div>
              </div>
            ))}
          </div>
        </Card>

        <Card title="Updates">
          <div className="space-y-1.5 text-sm">
            <div className="flex justify-between">
              <span className="text-text-muted">Waiting to install</span>
              <span className="font-medium tabular-nums">{up.pending ?? "—"}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-text-muted">of which security</span>
              <span className="font-medium tabular-nums">{up.security ?? "—"}</span>
            </div>
            {up.esm_only > 0 && (
              <div className="flex justify-between">
                <span className="text-text-muted">Only with Ubuntu Pro (ESM)</span>
                <span className="tabular-nums text-text-muted">{up.esm_only}</span>
              </div>
            )}
            <div className="flex justify-between">
              <span className="text-text-muted">Reboot needed</span>
              <span className={up.reboot_required ? "font-medium text-notready-fg" : "text-text-muted"}>{up.reboot_required ? "yes" : "no"}</span>
            </div>
            <div className="text-[11px] text-text-faint">
              Kernel {sys.kernel} · checked {timeAgo(up.checked_at)} · Ubuntu also installs security updates by itself every day.
            </div>
          </div>
          {canPower && (
            <div className="flex flex-wrap gap-2 mt-3">
              <Btn
                disabled={busy}
                onClick={() =>
                  runAction(
                    "updates.install",
                    null,
                    "Install the VPS's security updates now?\n\nIt runs in the background for a few minutes; services being updated restart briefly. Follow it in Logs → Security updates.",
                  )
                }
              >
                Install security updates
              </Btn>
              <Btn
                tone="danger"
                disabled={busy}
                onClick={() => runAction("server.reboot", null, "Reboot the VPS now?\n\nEvery site on it (and the VPS Monitor) is down for about 1–2 minutes.")}
              >
                Reboot server
              </Btn>
            </div>
          )}
        </Card>

        <Card title="Server">
          <dl className="text-sm space-y-1.5">
            {[
              ["Hostname", sys.hostname],
              ["System", sys.os],
              ["Kernel", sys.kernel],
              ["IP", data.serverIp],
              ["Processes", String(sys.processes.total)],
              ["Server time", new Date(sys.time).toLocaleString()],
              ["Network total", net ? `↓ ${formatBytes(net.rx_bytes)} · ↑ ${formatBytes(net.tx_bytes)} since boot` : "—"],
            ].map(([k, v]) => (
              <div key={k} className="flex justify-between gap-3">
                <dt className="text-text-muted">{k}</dt>
                <dd className="text-text text-right truncate">{v}</dd>
              </div>
            ))}
          </dl>
        </Card>
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card title="Busiest processes (CPU, last half second)">
          <ProcessTable rows={sys.processes.by_cpu} sortBy="cpu" />
        </Card>
        <Card title="Biggest processes (memory)">
          <ProcessTable rows={sys.processes.by_memory} sortBy="memory" />
        </Card>
      </div>
    </div>
  );
}
