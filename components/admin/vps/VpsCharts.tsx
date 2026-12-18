"use client";

import { useEffect, useState } from "react";
import { CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { useChartTheme } from "@/components/dashboard/chartTheme";
import { METRICS_RANGES, type MetricsRange, type VpsMetrics } from "@/lib/vps/monitorTypes";
import { Card, ErrorNote } from "./ui";

const COLORS = { cpu: "#4F46E5", memory: "#0D9488", load1: "#D97706", load5: "#7E22CE", load15: "#0EA5E9", disk: ["#B91C1C", "#15803D", "#0EA5E9"] };

function tick(range: MetricsRange) {
  return (iso: string) => {
    const d = new Date(iso);
    return range === "1h" || range === "6h" || range === "24h"
      ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString([], { month: "short", day: "numeric" }) + " " + d.toLocaleTimeString([], { hour: "2-digit" });
  };
}

export function VpsCharts({ cores }: { cores: number }) {
  const [range, setRange] = useState<MetricsRange>("24h");
  const [data, setData] = useState<VpsMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { grid, axisProps, tooltipStyle } = useChartTheme();

  useEffect(() => {
    let alive = true;
    const loadMetrics = async () => {
      try {
        const res = await fetch(`/api/admin/vps/metrics?range=${range}`, { cache: "no-store" });
        const json = await res.json().catch(() => null);
        if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
        if (alive) {
          setData(json as VpsMetrics);
          setError(null);
        }
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : "Could not load the history");
      }
    };
    void loadMetrics();
    const t = setInterval(() => {
      if (!document.hidden) void loadMetrics();
    }, 60_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [range]);

  const fmt = tick(range);
  const points = data?.points ?? [];
  const tooltipLabel = (v: unknown) => (typeof v === "string" ? new Date(v).toLocaleString() : String(v));

  return (
    <Card
      title="History"
      right={
        <div className="flex gap-1">
          {METRICS_RANGES.map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => setRange(r)}
              className={"text-xs px-2 py-0.5 rounded-md " + (range === r ? "bg-accent-soft text-accent-ink font-medium" : "text-text-muted hover:bg-surface-2")}
            >
              {r}
            </button>
          ))}
        </div>
      }
    >
      {error && <ErrorNote>{error}</ErrorNote>}
      {!error && data && points.length === 0 && <p className="text-sm text-text-faint">No history for this range yet.</p>}
      {points.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
          <div>
            <div className="text-xs text-text-muted mb-1">CPU and memory (%)</div>
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={points} margin={{ top: 6, right: 6, left: -18, bottom: 0 }}>
                <CartesianGrid stroke={grid} vertical={false} />
                <XAxis dataKey="t" {...axisProps} tickFormatter={fmt} minTickGap={32} />
                <YAxis {...axisProps} domain={[0, 100]} width={34} />
                <Tooltip contentStyle={tooltipStyle} labelFormatter={tooltipLabel} formatter={(v) => `${Number(v).toFixed(0)}%`} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Line type="monotone" dataKey="cpu" name="CPU" stroke={COLORS.cpu} dot={false} strokeWidth={1.5} isAnimationActive={false} />
                <Line type="monotone" dataKey="memory" name="Memory" stroke={COLORS.memory} dot={false} strokeWidth={1.5} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <div>
            <div className="text-xs text-text-muted mb-1">Load average ({cores} cores)</div>
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={points} margin={{ top: 6, right: 6, left: -18, bottom: 0 }}>
                <CartesianGrid stroke={grid} vertical={false} />
                <XAxis dataKey="t" {...axisProps} tickFormatter={fmt} minTickGap={32} />
                <YAxis {...axisProps} width={34} allowDecimals />
                <Tooltip contentStyle={tooltipStyle} labelFormatter={tooltipLabel} formatter={(v) => Number(v).toFixed(2)} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Line type="monotone" dataKey="load1" name="1 min" stroke={COLORS.load1} dot={false} strokeWidth={1.5} isAnimationActive={false} />
                <Line type="monotone" dataKey="load15" name="15 min" stroke={COLORS.load15} dot={false} strokeWidth={1.5} isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
          <div>
            <div className="text-xs text-text-muted mb-1">Disk used (%)</div>
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={points} margin={{ top: 6, right: 6, left: -18, bottom: 0 }}>
                <CartesianGrid stroke={grid} vertical={false} />
                <XAxis dataKey="t" {...axisProps} tickFormatter={fmt} minTickGap={32} />
                <YAxis {...axisProps} domain={[0, 100]} width={34} />
                <Tooltip contentStyle={tooltipStyle} labelFormatter={tooltipLabel} formatter={(v) => `${Number(v).toFixed(0)}%`} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                {(data?.disks ?? []).map((d, i) => (
                  <Line
                    key={d}
                    type="stepAfter"
                    dataKey={`disk:${d}`}
                    name={d}
                    stroke={COLORS.disk[i % COLORS.disk.length]}
                    dot={false}
                    strokeWidth={1.5}
                    isAnimationActive={false}
                  />
                ))}
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>
      )}
      {data?.history_starts && (
        <p className="text-xs text-text-faint mt-2">
          CloudPanel keeps about 2 days of per-minute history (oldest point: {new Date(data.history_starts).toLocaleString()}).
        </p>
      )}
    </Card>
  );
}
