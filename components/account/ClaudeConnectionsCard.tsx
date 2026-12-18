"use client";

import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { btnSecondarySm } from "@/components/common/buttons";
import { Panel } from "@/components/common/Panel";
import { useToast } from "@/components/common/Toast";
import { formatDateTime } from "@/lib/leads/format";
import type { McpConnection } from "@/lib/mcp/oauth/tokens";

/** The Claude apps connected to the LMS as this person, each with a way to end it. */
export function ClaudeConnectionsCard({ serverUrl, userId, admin = false }: { serverUrl: string; userId?: string; admin?: boolean }) {
  const { toast } = useToast();
  const [connections, setConnections] = useState<McpConnection[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [ending, setEnding] = useState<string | null>(null);
  const query = userId ? `?userId=${encodeURIComponent(userId)}` : "";

  useEffect(() => {
    let stale = false;
    fetch(`/api/mcp/connections${query}`)
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const body = (await res.json()) as { connections: McpConnection[] };
        if (!stale) setConnections(body.connections);
      })
      .catch(() => !stale && setFailed(true));
    return () => {
      stale = true;
    };
  }, [query]);

  async function revoke(c: McpConnection) {
    if (!confirm(`End the ${c.clientName} connection? It stops working at once and has to be connected again.`)) return;
    setEnding(c.familyId);
    try {
      const res = await fetch(`/api/mcp/connections?familyId=${c.familyId}`, { method: "DELETE" });
      // Already gone counts as ended.
      if (!res.ok && res.status !== 404) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast({ kind: "error", title: "Could not end the connection", body: body.error });
        return;
      }
      setConnections((all) => (all ?? []).filter((x) => x.familyId !== c.familyId));
      toast({ kind: "success", title: "Connection ended" });
    } catch {
      toast({ kind: "error", title: "Could not end the connection", body: "Check your internet and try again." });
    } finally {
      setEnding(null);
    }
  }

  return (
    <Panel
      icon={Bot}
      title="Claude connections"
      count={connections?.length}
      description={admin ? "Where Claude can work in the LMS for this person." : "Where Claude can read and change the LMS for you."}
      flush
    >
      {failed ? (
        <p className="p-4 text-sm text-text-muted">Could not load the connections. Reload the page to try again.</p>
      ) : connections === null ? (
        <p className="p-4 text-sm text-text-faint">Loading…</p>
      ) : connections.length === 0 ? (
        <p className="p-4 text-sm text-text-muted">
          No Claude connections.{" "}
          {admin ? null : (
            <>
              Add <code className="break-all rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-text">{serverUrl}</code> in Claude Code to connect.
            </>
          )}
        </p>
      ) : (
        <ul className="divide-y divide-border-subtle">
          {connections.map((c) => (
            <li key={c.familyId} className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-text">{c.clientName}</p>
                <p className="text-xs text-text-muted">
                  Connected {formatDateTime(c.createdAt)} · {c.lastUsedAt ? `Last used ${formatDateTime(c.lastUsedAt)}` : "Not used yet"}
                </p>
              </div>
              <button type="button" onClick={() => void revoke(c)} disabled={ending !== null} className={btnSecondarySm}>
                {ending === c.familyId ? "Ending…" : "Revoke"}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
