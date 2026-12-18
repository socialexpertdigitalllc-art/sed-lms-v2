"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ExternalLink, Link2, Loader2, RefreshCw, Search, Server } from "lucide-react";
import { EmptyPanel, PageHeader } from "@/components/common/Panel";
import { btnGhostSm, btnPrimary, btnSecondary } from "@/components/common/buttons";
import { inputCls } from "@/components/forms/Field";
import { LinkVpsDomainDialog } from "@/components/domains/LinkVpsDomainDialog";
import { DnsPill, SslPill } from "@/components/domains/VpsBits";
import { cn } from "@/lib/utils";
import type { LinkedLead, VpsDnsCheck } from "@/lib/vps/linking";

type SiteRow = {
  domain: string;
  label: string;
  isStatic: boolean;
  ssl: { type: string; expires_at: string | null };
  dns: VpsDnsCheck;
  leads: LinkedLead[];
};

type ListState = { configured: boolean; ip: string; canManage: boolean; sites: SiteRow[] };

/**
 * Domains → On the VPS: every client site on the InterServer VPS, whether its
 * DNS reaches the VPS, its certificate and the website (lead) it serves — and
 * linking a domain to a client's website, with the DNS records it needs.
 */
export function VpsDomainsBoard() {
  const [state, setState] = useState<ListState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [query, setQuery] = useState("");
  const [linking, setLinking] = useState<{ domain: string } | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/domains/vps");
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(j.error ?? "Could not load the VPS's sites");
        setState((s) => s ?? { configured: true, ip: "", canManage: false, sites: [] });
        return;
      }
      setError(null);
      setState(j as ListState);
    } catch {
      setError("Could not load the VPS's sites — check your connection.");
      setState((s) => s ?? { configured: true, ip: "", canManage: false, sites: [] });
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load(), 0);
    return () => clearTimeout(t);
  }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sites = state?.sites ?? [];
    if (!q) return sites;
    return sites.filter((s) => s.domain.includes(q) || s.leads.some((l) => l.business_name.toLowerCase().includes(q)));
  }, [state, query]);

  const unlinked = (state?.sites ?? []).filter((s) => s.leads.length === 0).length;
  const notPointed = (state?.sites ?? []).filter((s) => !s.dns.ready).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Domains on the VPS"
        description={
          <>
            Client sites on the InterServer VPS{state?.ip ? ` (${state.ip})` : ""}. Link a domain to a client&apos;s website: the site is
            created on the VPS, the staging website copied onto it and SSL issued. A domain whose DNS is elsewhere (Squarespace, GoDaddy…)
            gets two records added there first — the link shows which.
          </>
        }
        action={
          <div className="flex gap-2">
            <button type="button" className={btnSecondary} onClick={() => void load()} disabled={refreshing}>
              {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />} Refresh
            </button>
            {state?.canManage && state.configured ? (
              <button type="button" className={btnPrimary} onClick={() => setLinking({ domain: "" })}>
                <Link2 className="h-4 w-4" /> Link a domain
              </button>
            ) : null}
          </div>
        }
      />

      {state && !state.configured ? (
        <p className="rounded-md border border-notready-fg/30 bg-notready-bg p-3 text-sm text-notready-fg">
          The VPS is not configured on this server (VPS_AGENT_URL / VPS_AGENT_TOKEN).
        </p>
      ) : null}
      {error ? (
        <p className="flex items-center gap-2 rounded-md border border-dropped-fg/30 bg-dropped-bg p-3 text-sm text-dropped-fg">
          <AlertTriangle className="h-4 w-4 shrink-0" /> {error}
          <button type="button" className="underline" onClick={() => void load()}>
            Try again
          </button>
        </p>
      ) : null}
      {state?.configured && !error && (unlinked || notPointed) ? (
        <p className="text-sm text-text-muted">
          {[
            unlinked ? `${unlinked} site${unlinked === 1 ? " isn't" : "s aren't"} linked to a client's website` : null,
            notPointed ? `${notPointed} domain${notPointed === 1 ? "'s" : "s'"} DNS doesn't fully reach the VPS` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          .
        </p>
      ) : null}

      <div className="flex items-center">
        <div className="relative ml-auto w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-faint" />
          <input className={cn(inputCls, "pl-8")} placeholder="Domain or client…" aria-label="Search the VPS's domains" value={query} onChange={(e) => setQuery(e.target.value)} />
        </div>
      </div>

      {state === null ? (
        <div className="grid place-items-center p-12 text-text-faint">
          <Loader2 className="h-6 w-6 animate-spin" />
        </div>
      ) : visible.length === 0 ? (
        <EmptyPanel
          icon={Server}
          title={state.sites.length === 0 ? "No client sites on the VPS yet" : "Nothing matches"}
          hint={state.sites.length === 0 ? "Link a domain to a client's website to put it on the VPS." : "Try another search."}
        />
      ) : (
        <div className="overflow-x-auto rounded-lg border border-border bg-surface">
          <table className="w-full text-sm">
            <thead className="border-b border-border text-left text-xs text-text-muted">
              <tr>
                <th className="px-3 py-2">Domain</th>
                <th className="px-3 py-2">Website of</th>
                <th className="px-3 py-2">DNS</th>
                <th className="px-3 py-2">SSL</th>
                <th className="px-3 py-2">Site</th>
                <th className="px-3 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((s) => (
                <tr key={s.domain} className="border-b border-border-subtle last:border-0 hover:bg-surface-2">
                  <td className="px-3 py-2">
                    <a href={`https://${s.domain}`} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 font-medium text-accent-ink hover:underline">
                      {s.domain} <ExternalLink className="h-3.5 w-3.5 text-text-faint" />
                    </a>
                  </td>
                  <td className="px-3 py-2">
                    {s.leads.length ? (
                      <span className="flex flex-col">
                        {s.leads.map((l) => (
                          <Link key={l.id} href={`/leads/${l.id}`} className="text-text hover:underline">
                            {l.business_name}
                          </Link>
                        ))}
                      </span>
                    ) : (
                      <span className="text-text-faint">Not linked</span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    <DnsPill dns={s.dns} />
                  </td>
                  <td className="px-3 py-2">
                    <SslPill ssl={s.ssl} />
                  </td>
                  <td className="px-3 py-2 text-text-muted">{s.label}</td>
                  <td className="px-3 py-2 text-right">
                    {state.canManage && s.leads.length === 0 ? (
                      <button type="button" className={btnGhostSm} onClick={() => setLinking({ domain: s.domain })}>
                        <Link2 className="h-3.5 w-3.5" /> Link website
                      </button>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {linking ? (
        <LinkVpsDomainDialog
          initialDomain={linking.domain}
          onClose={() => setLinking(null)}
          onLinked={() => void load()}
        />
      ) : null}
    </div>
  );
}
