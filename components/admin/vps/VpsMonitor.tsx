"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { VpsActionName, VpsOverview } from "@/lib/vps/monitorTypes";
import { VPS_ACTION_LABEL } from "@/lib/vps/monitorTypes";
import { formatDuration, timeAgo } from "@/lib/vps/format";
import { Btn, ErrorNote, Pill } from "./ui";
import { VpsOverviewTab } from "./VpsOverviewTab";
import { VpsServicesTab } from "./VpsServicesTab";
import { VpsSitesTab } from "./VpsSitesTab";
import { VpsLogsTab } from "./VpsLogsTab";
import { VpsSecurityTab } from "./VpsSecurityTab";
import { VpsActivityTab } from "./VpsActivityTab";

type Tab = "overview" | "services" | "sites" | "logs" | "security" | "activity";
const TABS: { id: Tab; label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "services", label: "Services" },
  { id: "sites", label: "Sites" },
  { id: "logs", label: "Logs" },
  { id: "security", label: "Security" },
  { id: "activity", label: "Activity & alerts" },
];
const POLL_MS = 30_000;

export type RunAction = (action: VpsActionName, target: string | null, confirmText: string) => Promise<void>;

export interface LogFocus {
  source: string;
  site?: string;
}

export function VpsMonitor({ serverIp, canManage, canPower }: { serverIp: string; canManage: boolean; canPower: boolean }) {
  const [tab, setTab] = useState<Tab>("overview");
  const [data, setData] = useState<VpsOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [logFocus, setLogFocus] = useState<LogFocus | null>(null);
  const [, setTick] = useState(0);
  const inFlight = useRef(false);

  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    try {
      const res = await fetch("/api/admin/vps/overview", { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setData(json as VpsOverview);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the VPS status");
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const poll = setInterval(() => {
      if (!document.hidden) void load();
    }, POLL_MS);
    const clock = setInterval(() => setTick((t) => t + 1), 10_000); // keeps "updated … ago" honest
    return () => {
      clearInterval(poll);
      clearInterval(clock);
    };
  }, [load]);

  const runAction: RunAction = useCallback(
    async (action, target, confirmText) => {
      if (!window.confirm(confirmText)) return;
      const label = `${VPS_ACTION_LABEL[action]}${target ? `: ${target}` : ""}`;
      setBusy(label);
      setNotice(null);
      try {
        const res = await fetch("/api/admin/vps/actions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, target }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok) setNotice({ ok: false, text: `${label} failed: ${json?.error ?? `HTTP ${res.status}`}` });
        else setNotice({ ok: Boolean(json?.ok), text: `${label}: ${json?.message || (json?.ok ? "done" : "failed")}` });
      } catch (e) {
        setNotice({ ok: false, text: `${label} failed: ${e instanceof Error ? e.message : "network error"}` });
      } finally {
        setBusy(null);
        // a reboot takes the agent down for a minute or two: look again later
        setTimeout(() => void load(), action === "server.reboot" ? 90_000 : 1500);
      }
    },
    [load],
  );

  const ready = data && data.configured ? data : null;
  const sys = ready?.system ?? null;
  const reachable = Boolean(ready && (ready.system || ready.services));
  const openAlerts = (ready?.alerts ?? []).filter((a) => !a.resolved_at);
  const showLogs = (focus: LogFocus) => {
    setLogFocus(focus);
    setTab("logs");
  };

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-text flex items-center gap-2">
            VPS Monitor
            {ready && (reachable ? <Pill tone="ok">Online</Pill> : <Pill tone="critical">Not answering</Pill>)}
          </h1>
          <p className="text-sm text-text-muted mt-0.5">
            InterServer CloudPanel VPS · {serverIp}
            {sys && (
              <>
                {" "}· {sys.hostname} · {sys.os} · up {formatDuration(sys.uptime_s)}
              </>
            )}
          </p>
        </div>
        <div className="flex items-center gap-2 text-xs text-text-faint">
          {ready && <span>Updated {timeAgo(ready.fetchedAt)}</span>}
          <Btn onClick={() => void load()} disabled={loading}>
            <span className="inline-flex items-center gap-1">
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
            </span>
          </Btn>
        </div>
      </div>

      {error && !ready && <ErrorNote>{error}</ErrorNote>}
      {ready?.systemError && ready.servicesError && (
        <div className="mb-3">
          <ErrorNote>The VPS agent isn&apos;t answering: {ready.systemError}</ErrorNote>
        </div>
      )}

      {busy && <div className="mb-3 text-sm rounded-md px-3 py-2 bg-longterm-bg text-longterm-fg">Working: {busy}…</div>}
      {notice && (
        <div className={`mb-3 text-sm rounded-md px-3 py-2 flex justify-between gap-3 ${notice.ok ? "bg-ready-bg text-ready-fg" : "bg-dropped-bg text-dropped-fg"}`}>
          <span>{notice.text}</span>
          <button type="button" className="opacity-70 hover:opacity-100" onClick={() => setNotice(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {openAlerts.length > 0 && (
        <div className="mb-4 space-y-2">
          {openAlerts.map((a) => (
            <div key={a.id} className={`rounded-md px-3 py-2 text-sm ${a.severity === "critical" ? "bg-dropped-bg text-dropped-fg" : "bg-notready-bg text-notready-fg"}`}>
              <span className="font-medium">{a.title}</span>
              <span className="opacity-80"> — {a.body}</span>
              <span className="opacity-60 text-xs"> (since {timeAgo(a.first_seen)})</span>
            </div>
          ))}
        </div>
      )}

      {sys?.updates.reboot_required && (
        <div className="mb-4 rounded-md px-3 py-2 text-sm bg-notready-bg text-notready-fg flex flex-wrap items-center justify-between gap-2">
          <span>
            <span className="font-medium">A reboot is needed</span> to finish installing updates
            {sys.updates.reboot_packages.length ? ` (${sys.updates.reboot_packages.join(", ")})` : ""}. Every site on the VPS is down for about 1–2 minutes during it.
          </span>
          {canPower && (
            <Btn
              tone="danger"
              disabled={Boolean(busy)}
              onClick={() =>
                runAction("server.reboot", null, "Reboot the VPS now?\n\nEvery site on it (and the VPS Monitor) is down for about 1–2 minutes.")
              }
            >
              Reboot now
            </Btn>
          )}
        </div>
      )}

      <div className="flex gap-1 mb-4 flex-wrap">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={"text-sm px-3 py-1.5 rounded-md font-medium " + (tab === t.id ? "bg-accent-soft text-accent-ink" : "text-text-muted hover:bg-surface-2")}
          >
            {t.label}
            {t.id === "activity" && openAlerts.length > 0 && <span className="ml-1.5 text-xs text-dropped-fg">●</span>}
          </button>
        ))}
      </div>

      {!ready ? (
        !error && <p className="text-sm text-text-faint">Loading the VPS status…</p>
      ) : tab === "overview" ? (
        <VpsOverviewTab data={ready} canPower={canPower} busy={Boolean(busy)} runAction={runAction} />
      ) : tab === "services" ? (
        <VpsServicesTab data={ready} canManage={canManage} busy={Boolean(busy)} runAction={runAction} showLogs={showLogs} />
      ) : tab === "sites" ? (
        <VpsSitesTab data={ready} canManage={canManage} busy={Boolean(busy)} runAction={runAction} showLogs={showLogs} />
      ) : tab === "logs" ? (
        <VpsLogsTab sites={(ready.sites ?? []).map((s) => s.domain)} focus={logFocus} />
      ) : tab === "security" ? (
        <VpsSecurityTab canManage={canManage} busy={Boolean(busy)} runAction={runAction} />
      ) : (
        <VpsActivityTab alerts={ready.alerts} />
      )}
    </div>
  );
}
