"use client";

import { useEffect, useMemo, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { usePermissions } from "@/hooks/usePermissions";
import { subscribeLeadsTicks } from "@/lib/realtime/leadsTicks";
import { TICK_REFETCH_DELAY_MS, TICK_REFETCH_JITTER_MS } from "@/hooks/useTickRefetch";
import { VIEW_HITLIST_LEADS } from "@/lib/hitlist/permission";
import type { Lead } from "@/lib/leads/types";
import type { FollowUpLive } from "@/lib/leads/liveSource";

/**
 * The Dashboard keeps counting a person's HitList leads after they stop being
 * able to see them ("View HitList Leads", migration 0105): the database hands
 * back the same leads, follow-ups and tickets as anonymous rows — no name,
 * email or address, the phone cut to its area code, ids replaced by stand-ins
 * — which the Dashboard adds to its numbers and nowhere else.
 */

export type HiddenTicket = { status: string; due_date: string | null; created_at: string; resolved_at: string | null; lead_id: string };
export type HiddenHitlistStats = { leads: Lead[]; followUps: FollowUpLive[]; tickets: HiddenTicket[] };

type Raw = { leads?: Partial<Lead>[]; follow_ups?: FollowUpLive[]; tickets?: HiddenTicket[] } | null;

export const NO_HIDDEN_STATS: HiddenHitlistStats = { leads: [], followUps: [], tickets: [] };

/** A stand-in lead: every field the Dashboard does not use is blank. */
function asLead(row: Partial<Lead>): Lead {
  return { business_name: "", business_email: null, owner_name: null, tag_ids: [], ...row } as unknown as Lead;
}

export function toHiddenStats(raw: Raw): HiddenHitlistStats {
  if (!raw) return NO_HIDDEN_STATS;
  return {
    leads: (raw.leads ?? []).map(asLead),
    followUps: raw.follow_ups ?? [],
    tickets: raw.tickets ?? [],
  };
}

/** Ticks that can change the numbers: a lead (incl. on/off the HitList), a follow-up, a ticket. */
const TABLES = new Set(["leads", "lead_follow_ups", "lead_tickets"]);

async function load(): Promise<Raw> {
  const { data, error } = await createClient().rpc("my_hidden_hitlist_stats");
  // Before migration 0105 the function doesn't exist: nothing to add.
  if (error) throw new Error(error.message);
  return data as Raw;
}

export function useHiddenHitlistStats(): HiddenHitlistStats {
  const { has } = usePermissions();
  const needed = !has(VIEW_HITLIST_LEADS);
  const [raw, setRaw] = useState<Raw>(null);

  useEffect(() => {
    if (!needed) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let pending = false;
    const visible = () => document.visibilityState === "visible";
    const run = async () => {
      timer = null;
      if (!visible()) {
        pending = true;
        return;
      }
      pending = false;
      try {
        const next = await load();
        if (!cancelled) setRaw(next);
      } catch {
        /* keep what we have; the next tick tries again */
      }
    };
    const schedule = () => {
      if (!timer) timer = setTimeout(() => void run(), TICK_REFETCH_DELAY_MS + Math.random() * TICK_REFETCH_JITTER_MS);
    };
    void run();
    const unsubscribe = subscribeLeadsTicks(
      (_kind, table) => {
        if (TABLES.has(table)) schedule();
      },
      schedule,
    );
    const onVisible = () => {
      if (visible() && pending) schedule();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [needed]);

  return useMemo(() => (needed ? toHiddenStats(raw) : NO_HIDDEN_STATS), [needed, raw]);
}
