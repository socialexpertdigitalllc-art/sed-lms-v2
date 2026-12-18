"use client";

import { useCallback, useMemo, useState } from "react";
import { useToast } from "@/components/common/Toast";
import type { HitlistAssignees } from "@/lib/hitlist/closers";

type Override = { closer: string | null; pending: boolean };

/**
 * Who each HitList lead is assigned to, as the table shows it: the server's
 * map plus this tab's optimistic assignments. A click shows at once and saves
 * behind it (one lead → PUT /api/hitlist/:id/closer, several → POST
 * /api/hitlist/assign); a failure puts the old closer back and says why.
 * Settled changes drop off when fresh server data arrives (live refresh).
 */
export function useHitlistClosers(server: HitlistAssignees | undefined) {
  const { toast } = useToast();
  const [overrides, setOverrides] = useState<Record<string, Override>>({});
  const [seen, setSeen] = useState(server);
  if (seen !== server) {
    setSeen(server);
    setOverrides((o) => {
      const keep: Record<string, Override> = {};
      for (const [id, v] of Object.entries(o)) if (v.pending) keep[id] = v;
      return keep;
    });
  }

  const map = useMemo<HitlistAssignees>(() => {
    const m: HitlistAssignees = { ...(server ?? {}) };
    for (const [id, v] of Object.entries(overrides)) {
      if (v.closer) m[id] = v.closer;
      else delete m[id];
    }
    return m;
  }, [server, overrides]);

  const assign = useCallback(
    async (leadIds: string[], closer: string | null, closerName?: string): Promise<boolean> => {
      if (!leadIds.length) return false;
      setOverrides((o) => {
        const n = { ...o };
        for (const id of leadIds) n[id] = { closer, pending: true };
        return n;
      });
      try {
        const res =
          leadIds.length === 1
            ? await fetch(`/api/hitlist/${leadIds[0]}/closer`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ closer_id: closer }),
              })
            : await fetch("/api/hitlist/assign", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ lead_ids: leadIds, closer_id: closer }),
              });
        const body = (await res.json().catch(() => null)) as { error?: string; assigned?: number; skipped?: number } | null;
        if (!res.ok) throw new Error(body?.error ?? `Request failed (${res.status})`);
        setOverrides((o) => {
          const n = { ...o };
          for (const id of leadIds) if (n[id]?.closer === closer) n[id] = { closer, pending: false };
          return n;
        });
        if (leadIds.length > 1) {
          const done = body?.assigned ?? leadIds.length;
          toast({
            kind: "success",
            title: closer ? `${done} lead${done === 1 ? "" : "s"} assigned to ${closerName ?? "the closer"}` : `${done} lead${done === 1 ? "" : "s"} unassigned`,
            ...(body?.skipped ? { body: `${body.skipped} not on the HitList were skipped.` } : {}),
          });
        }
        return true;
      } catch (e) {
        setOverrides((o) => {
          const n = { ...o };
          for (const id of leadIds) if (n[id]?.closer === closer) delete n[id];
          return n;
        });
        toast({ kind: "error", title: closer ? "Couldn't assign the closer" : "Couldn't unassign", body: e instanceof Error ? e.message : String(e) });
        return false;
      }
    },
    [toast],
  );

  return { map, assign };
}
