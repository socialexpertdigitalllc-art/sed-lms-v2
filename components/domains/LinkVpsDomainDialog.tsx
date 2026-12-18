"use client";

import { useCallback, useEffect, useState } from "react";
import { Check, CheckCircle2, Copy, Globe, Loader2, RefreshCw, Search, User, XCircle } from "lucide-react";
import { useToast } from "@/components/common/Toast";
import { btnSecondarySm } from "@/components/common/buttons";
import { inputCls } from "@/components/forms/Field";
import { SslPill } from "@/components/domains/VpsBits";
import { cn } from "@/lib/utils";
import type { DnsHost, LeadForLink, LinkedLead, VpsDnsCheck } from "@/lib/vps/linking";

type CheckResult = {
  domain: string;
  ip: string;
  vpsUnreachable: boolean;
  site: { label: string; isStatic: boolean; ssl: { type: string; expires_at: string | null } } | null;
  dns: VpsDnsCheck;
  host: DnsHost;
  leads: LinkedLead[];
  canLink: boolean;
};

type Mode = "publish" | "record";

const hostOf = (url: string | null) => (url ?? "").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");

/** The domain as the server will read it, to tell whether a check is still about what's typed. */
const bare = (raw: string) =>
  raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/\.$/, "")
    .replace(/^www\./, "");

function CopyValue({ value }: { value: string }) {
  const { toast } = useToast();
  return (
    <button
      type="button"
      title="Copy"
      aria-label={`Copy ${value}`}
      className="ml-1 inline-flex text-text-faint hover:text-text"
      onClick={() =>
        void navigator.clipboard
          .writeText(value)
          .then(() => toast({ kind: "success", title: `Copied ${value}` }))
          .catch(() => toast({ kind: "error", title: "Could not copy — select it instead" }))
      }
    >
      <Copy className="h-3.5 w-3.5" />
    </button>
  );
}

/** The records a domain needs for the VPS, each ticked off once the world sees it. */
function RecordsTable({ check }: { check: CheckResult }) {
  const { dns, host } = check;
  return (
    <div className="space-y-2">
      {host.managedBy ? (
        <p className="text-xs text-text-muted">
          SED runs this domain&apos;s DNS ({host.managedBy === "cloudflare" ? "Cloudflare" : "Hostinger"}) — these records are set when you link.
        </p>
      ) : (
        <p className="text-xs text-text-muted">
          DNS is at <span className="font-medium text-text">{host.provider ?? "another provider"}</span>
          {host.nameservers?.length ? <span className="text-text-faint"> ({host.nameservers.slice(0, 2).join(", ")}{host.nameservers.length > 2 ? ", …" : ""})</span> : null}
          {" "}— add these records there:
        </p>
      )}
      <table className="w-full text-xs">
        <thead className="text-left text-text-faint">
          <tr>
            <th className="py-1 pr-2 font-normal">Type</th>
            <th className="py-1 pr-2 font-normal">Host</th>
            <th className="py-1 pr-2 font-normal">Value</th>
            <th className="py-1 font-normal">Now</th>
          </tr>
        </thead>
        <tbody className="font-mono">
          {dns.records.map((r) => (
            <tr key={r.host} className="border-t border-border-subtle">
              <td className="py-1.5 pr-2">{r.type}</td>
              <td className="py-1.5 pr-2">
                {r.host}
                <CopyValue value={r.host} />
              </td>
              <td className="py-1.5 pr-2">
                {r.value}
                <CopyValue value={r.value} />
              </td>
              <td className="py-1.5 font-sans">
                {r.ok ? (
                  <span className="inline-flex items-center gap-1 text-ready-fg"><CheckCircle2 className="h-3.5 w-3.5" /> In place</span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-dropped-fg" title={r.current?.join(", ")}>
                    <XCircle className="h-3.5 w-3.5" />
                    {r.current === null ? "Couldn't check" : r.current.length ? `Goes to ${r.current.join(", ")}` : "Missing"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {dns.remove.length ? (
        <p className="text-xs text-dropped-fg">
          Delete {dns.remove.length === 1 ? "this IPv6 record" : "these IPv6 records"}:{" "}
          <span className="font-mono">{dns.remove.map((r) => `AAAA ${r.host} ${r.value}`).join(", ")}</span> — it sends some visitors to
          another server.
        </p>
      ) : null}
      {!host.managedBy ? (
        <p className="text-xs text-text-faint">
          {dns.records.some((r) => !r.ok) ? "Delete any other A or CNAME record on @ or www. " : ""}Leave the MX and TXT records (email) as they
          are. New records usually show up within a few minutes.
        </p>
      ) : null}
    </div>
  );
}

/**
 * Link a domain to a client's website on the VPS: check the domain (its DNS
 * records, ticked off live), pick the lead, then either copy its staging site
 * onto the domain or — when the website is already on the domain's VPS site —
 * just link it (POST /api/domains/vps/link).
 */
export function LinkVpsDomainDialog({
  initialDomain,
  onClose,
  onLinked,
}: {
  initialDomain: string;
  onClose: () => void;
  onLinked: () => void;
}) {
  const { toast } = useToast();
  const [domain, setDomain] = useState(initialDomain);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkErr, setCheckErr] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [leads, setLeads] = useState<LeadForLink[] | null>(null);
  const [picked, setPicked] = useState<LeadForLink | null>(null);
  const [mode, setMode] = useState<Mode>("publish");
  const [linking, setLinking] = useState(false);

  const runCheck = useCallback(async (raw: string) => {
    if (!raw.trim()) return;
    setChecking(true);
    setCheckErr(null);
    try {
      const res = await fetch("/api/domains/vps/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: raw }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) {
        setCheck(null);
        setCheckErr(j.error ?? "Could not check the domain");
        return;
      }
      const result = j as CheckResult;
      setCheck(result);
      setDomain(result.domain);
      if (!result.site) setMode("publish");
    } catch {
      setCheckErr("Could not check the domain — check your connection.");
    } finally {
      setChecking(false);
    }
  }, []);

  // a domain opened from the list is checked straight away
  useEffect(() => {
    if (!initialDomain) return;
    const t = setTimeout(() => void runCheck(initialDomain), 0);
    return () => clearTimeout(t);
  }, [initialDomain, runCheck]);

  // leads by business name, as typed
  useEffect(() => {
    let live = true;
    const t = setTimeout(async () => {
      try {
        const res = await fetch(`/api/domains/vps/leads?q=${encodeURIComponent(query.trim())}`);
        const j = await res.json().catch(() => ({}));
        if (live) setLeads(res.ok ? ((j.leads ?? []) as LeadForLink[]) : []);
      } catch {
        if (live) setLeads([]);
      }
    }, 250);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [query]);

  const current = check && check.domain === bare(domain) ? check : null;
  const otherLead = current?.leads.find((l) => l.id !== picked?.id) ?? null;
  const ready =
    current !== null &&
    current.canLink &&
    picked !== null &&
    !otherLead &&
    (mode === "record" ? current.site !== null : picked.staging !== null);

  let blocker: string | null = null;
  if (!current) blocker = checking ? null : "Check the domain first.";
  else if (!current.canLink) blocker = "Add the records above at the domain's DNS, then check again.";
  else if (!picked) blocker = "Pick the client whose website this is.";
  else if (otherLead) blocker = `${current.domain} is already the website of ${otherLead.business_name}.`;
  else if (mode === "publish" && !picked.staging) {
    blocker = current.site
      ? `${picked.business_name} has no staging website to copy — if the website is already on the domain, choose "It's already on the domain".`
      : `${picked.business_name} has no staging website to copy.`;
  }

  async function link() {
    if (!current || !picked || !ready) return;
    setLinking(true);
    try {
      const res = await fetch("/api/domains/vps/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: current.domain, leadId: picked.id, mode }),
      });
      const j = await res.json().catch(() => null);
      if (!j) {
        toast({ kind: "info", title: "Linking is taking longer than usual", body: "It may still finish on the server — refresh in a minute before trying again." });
        onLinked();
        onClose();
        return;
      }
      if (!res.ok) {
        toast({ kind: j.pending ? "info" : "error", title: j.pending ? "Still being set up" : "Not linked", body: j.error ?? "Try again" });
        if (j.dns) void runCheck(current.domain);
        return;
      }
      const notes: string[] = [];
      if (mode === "record") notes.push(`${picked.business_name}'s website is now ${j.url}.`);
      else {
        notes.push(j.provisioning ? `${j.url} — the site is in place; it can take a minute to load.` : `${j.url} is live.`);
        if (j.subdomainDeleted) notes.push("The staging subdomain was removed.");
        if (j.snapshot) notes.push("What the domain served before was saved to its file history.");
      }
      if (j.ssl === "active") notes.push("SSL is active.");
      else notes.push("SSL is being issued — the VPS keeps trying every 2 minutes until it's done.");
      toast({ kind: "success", title: `${current.domain} linked to ${picked.business_name}`, body: notes.join(" ") });
      onLinked();
      onClose();
    } catch {
      toast({ kind: "error", title: "Not linked", body: "Network error — try again" });
    } finally {
      setLinking(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Link a domain to a website">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-lg">
        <div className="border-b border-border-subtle p-5">
          <h3 className="text-sm font-semibold text-text">Link a domain to a client&apos;s website</h3>
          <p className="mt-1 text-xs text-text-muted">
            The website goes on the InterServer VPS: the site is created there if needed, the files copied and SSL issued.
          </p>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto p-5">
          <section className="space-y-2">
            <label htmlFor="vps-link-domain" className="text-xs font-medium text-text">
              1. Domain
            </label>
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void runCheck(domain);
              }}
            >
              <input
                id="vps-link-domain"
                className={inputCls}
                placeholder="clientdomain.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                autoFocus={!initialDomain}
                spellCheck={false}
              />
              <button type="submit" className={cn(btnSecondarySm, "shrink-0")} disabled={checking || !domain.trim()}>
                {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : current ? <RefreshCw className="h-3.5 w-3.5" /> : <Search className="h-3.5 w-3.5" />}
                {current ? "Check again" : "Check"}
              </button>
            </form>
            {checkErr ? <p className="text-xs text-dropped-fg">{checkErr}</p> : null}
            {current ? (
              <div className="space-y-3 rounded-md border border-border-subtle bg-surface-2 p-3">
                <p className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                  {current.vpsUnreachable ? (
                    <span className="text-dropped-fg">The VPS could not be reached to see whether it hosts {current.domain}.</span>
                  ) : current.site ? (
                    <>
                      <span>
                        Already on the VPS — {current.site.label} site.
                      </span>
                      <SslPill ssl={current.site.ssl} />
                    </>
                  ) : (
                    <span>Not on the VPS yet — linking creates the site.</span>
                  )}
                </p>
                {current.leads.length ? (
                  <p className="text-xs text-text-muted">
                    Now the website of <span className="font-medium text-text">{current.leads.map((l) => l.business_name).join(", ")}</span>.
                  </p>
                ) : null}
                <RecordsTable check={current} />
              </div>
            ) : null}
          </section>

          <section className="space-y-2">
            <p className="text-xs font-medium text-text">2. Client&apos;s website</p>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-text-faint" />
              <input className={cn(inputCls, "pl-8")} placeholder="Search clients by business name…" aria-label="Search clients" value={query} onChange={(e) => setQuery(e.target.value)} />
            </div>
            <div className="max-h-52 overflow-y-auto rounded-md border border-border-subtle">
              {leads === null ? (
                <div className="grid place-items-center p-6 text-text-faint"><Loader2 className="h-5 w-5 animate-spin" /></div>
              ) : leads.length === 0 ? (
                <p className="p-3 text-sm text-text-faint">No matching clients.</p>
              ) : (
                <ul className="p-1">
                  {leads.map((l) => (
                    <li key={l.id}>
                      <button
                        type="button"
                        onClick={() => setPicked(l)}
                        className={cn("flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-sm", picked?.id === l.id ? "bg-accent-soft text-accent-ink" : "text-text hover:bg-surface-2")}
                      >
                        <User className="h-4 w-4 shrink-0 text-text-faint" />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">{l.business_name}</span>
                          <span className="block truncate text-xs text-text-faint">
                            {l.staging ? `Staging: ${hostOf(l.staging)}` : l.website_link ? `Website: ${hostOf(l.website_link)}` : "No website yet"}
                          </span>
                        </span>
                        {l.status ? <span className="shrink-0 text-xs text-text-faint">{l.status}</span> : null}
                        {picked?.id === l.id ? <Check className="h-4 w-4 shrink-0 text-accent-ink" /> : null}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          {current?.site ? (
            <fieldset className="space-y-2">
              <legend className="text-xs font-medium text-text">3. What to do with the domain&apos;s site</legend>
              <label className="flex items-start gap-2 text-sm text-text">
                <input type="radio" name="vps-link-mode" className="mt-1" checked={mode === "publish"} onChange={() => setMode("publish")} />
                <span>
                  Copy the staging website onto it
                  <span className="block text-xs text-text-muted">What the domain shows now is saved to its file history first, then replaced.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm text-text">
                <input type="radio" name="vps-link-mode" className="mt-1" checked={mode === "record"} onChange={() => setMode("record")} />
                <span>
                  It&apos;s already on the domain — just link it
                  <span className="block text-xs text-text-muted">Nothing is copied: the client&apos;s website link becomes the domain.</span>
                </span>
              </label>
            </fieldset>
          ) : null}
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-border-subtle p-4">
          {blocker ? <p className="mr-auto text-xs text-text-muted">{blocker}</p> : null}
          <button type="button" onClick={onClose} disabled={linking} className="rounded-md border border-border px-3 py-2 text-sm text-text-muted hover:text-text disabled:opacity-50">
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void link()}
            disabled={!ready || linking}
            className="inline-flex items-center gap-2 rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-ink disabled:opacity-60"
          >
            {linking ? <Loader2 className="h-4 w-4 animate-spin" /> : <Globe className="h-4 w-4" />}
            {linking ? "Linking…" : "Link"}
          </button>
        </div>
      </div>
    </div>
  );
}
