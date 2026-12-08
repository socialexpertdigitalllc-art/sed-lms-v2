"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { VpsLogs, VpsLogSource } from "@/lib/vps/monitorTypes";
import { formatBytes, timeAgo } from "@/lib/vps/format";
import type { LogFocus } from "./VpsMonitor";
import { Btn, Card, ErrorNote } from "./ui";

const LINE_CHOICES = [100, 200, 500, 1000];
const BAD = /\b(error|failed|failure|fatal|crit(ical)?|emerg|alert|denied|ban)\b|" 5\d\d /i;
const WARN = /\b(warn(ing)?|notice|invalid user)\b|" 4\d\d /i;

export function VpsLogsTab({ sites, focus }: { sites: string[]; focus: LogFocus | null }) {
  const [sources, setSources] = useState<VpsLogSource[] | null>(null);
  const [source, setSource] = useState(focus?.source ?? "auth");
  const [site, setSite] = useState(focus?.site ?? sites[0] ?? "");
  const [lines, setLines] = useState(200);
  const [q, setQ] = useState("");
  const [follow, setFollow] = useState(false);
  const [data, setData] = useState<VpsLogs | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const box = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (focus) {
      setSource(focus.source);
      if (focus.site) setSite(focus.site);
    }
  }, [focus]);

  useEffect(() => {
    fetch("/api/admin/vps/logs", { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => setSources(Array.isArray(j?.sources) ? j.sources : []))
      .catch(() => setSources([]));
  }, []);

  const current = sources?.find((s) => s.id === source);
  const perSite = current?.per_site ?? source.startsWith("site-");

  const load = useCallback(async () => {
    if (perSite && !site) return;
    setLoading(true);
    const qs = new URLSearchParams({ source, lines: String(lines) });
    if (perSite) qs.set("site", site);
    if (q.trim()) qs.set("q", q.trim());
    try {
      const res = await fetch(`/api/admin/vps/logs?${qs.toString()}`, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
      setData(json as VpsLogs);
      setError(null);
    } catch (e) {
      setData(null);
      setError(e instanceof Error ? e.message : "Could not read the log");
    } finally {
      setLoading(false);
    }
  }, [source, site, lines, q, perSite]);

  // reload when the choice changes (the search waits for Enter / the button)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => void load(), [source, site, lines]);

  useEffect(() => {
    if (!follow) return;
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, 10_000);
    return () => clearInterval(t);
  }, [follow, load]);

  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [data]);

  const serverSources = (sources ?? []).filter((s) => !s.per_site);
  const siteSources = (sources ?? []).filter((s) => s.per_site);

  return (
    <Card>
      <div className="flex flex-wrap gap-2 items-center mb-3">
        <select value={source} onChange={(e) => setSource(e.target.value)} className="px-2 py-1.5 rounded-md border border-border bg-surface text-sm">
          {!sources && <option value={source}>{source}</option>}
          {serverSources.length > 0 && (
            <optgroup label="Server">
              {serverSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </optgroup>
          )}
          {siteSources.length > 0 && (
            <optgroup label="One site">
              {siteSources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        {perSite && (
          <select value={site} onChange={(e) => setSite(e.target.value)} className="px-2 py-1.5 rounded-md border border-border bg-surface text-sm">
            {sites.length === 0 && <option value="">No sites</option>}
            {sites.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        )}
        <select value={lines} onChange={(e) => setLines(Number(e.target.value))} className="px-2 py-1.5 rounded-md border border-border bg-surface text-sm">
          {LINE_CHOICES.map((n) => (
            <option key={n} value={n}>
              last {n} lines
            </option>
          ))}
        </select>
        <form
          className="flex gap-2 flex-1 min-w-[220px]"
          onSubmit={(e) => {
            e.preventDefault();
            void load();
          }}
        >
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Only lines containing… (Enter)"
            className="flex-1 px-3 py-1.5 rounded-md border border-border bg-surface text-sm outline-none focus:ring-2 focus:ring-accent"
          />
          <Btn onClick={() => void load()} disabled={loading}>
            {loading ? "Loading…" : "Show"}
          </Btn>
        </form>
        <label className="flex items-center gap-1.5 text-xs text-text-muted">
          <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> follow (every 10 s)
        </label>
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      {data && (
        <>
          <div className="text-[11px] text-text-faint mb-1 flex flex-wrap gap-x-3">
            <span className="font-mono">{data.file}</span>
            {data.size !== undefined && <span>{formatBytes(data.size)}</span>}
            {data.modified && <span>written {timeAgo(data.modified)}</span>}
            <span>
              {data.lines.length} of {data.matched.toLocaleString()} {q.trim() ? "matching " : ""}lines
              {data.truncated ? " (from the end of a large file)" : ""}
            </span>
            {data.rotated_from && <span>today&apos;s file is empty: showing {data.rotated_from}</span>}
          </div>
          <pre
            ref={box}
            className="text-[11.5px] leading-[1.45] font-mono bg-surface-2 rounded-md p-3 max-h-[60vh] overflow-auto whitespace-pre-wrap break-all"
          >
            {data.lines.length === 0 ? (
              <span className="text-text-faint">Nothing here{q.trim() ? " matches" : " yet"}.</span>
            ) : (
              data.lines.map((l, i) => (
                <div key={i} className={BAD.test(l) ? "text-dropped-fg" : WARN.test(l) ? "text-notready-fg" : "text-text"}>
                  {l}
                </div>
              ))
            )}
          </pre>
          <p className="text-[11px] text-text-faint mt-1">Passwords, tokens and keys in log lines are masked on the server before they reach the LMS.</p>
        </>
      )}
    </Card>
  );
}
