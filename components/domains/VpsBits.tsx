import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Pill } from "@/components/common/Panel";
import type { VpsDnsCheck } from "@/lib/vps/linking";

/** Where the domain's DNS sends visitors, in one pill. */
export function DnsPill({ dns }: { dns: VpsDnsCheck }) {
  const [apex, www] = dns.records;
  const title = dns.records.map((r) => `${r.host === "@" ? "domain" : "www"}: ${r.current?.length ? r.current.join(", ") : "no record"}`).join(" · ");
  if (dns.ready) return <Pill tone="ready" className="normal-case">Points here</Pill>;
  if (apex.ok && !www.ok) {
    return <span title={title}><Pill tone="notready" className="normal-case">www not pointed</Pill></span>;
  }
  if (apex.current === null) return <Pill tone="neutral" className="normal-case">Couldn&apos;t check</Pill>;
  return (
    <span title={title}>
      <Pill tone="dropped" className="normal-case">{apex.current.length ? "Points elsewhere" : "No A record"}</Pill>
    </span>
  );
}

export function SslPill({ ssl }: { ssl: { type: string; expires_at: string | null } }) {
  if (ssl.type === "letsencrypt") {
    const until = ssl.expires_at ? new Date(ssl.expires_at).toLocaleDateString() : null;
    return (
      <Pill tone="ready" icon={ShieldCheck} className="normal-case">
        SSL{until ? ` · until ${until}` : ""}
      </Pill>
    );
  }
  return <Pill tone="notready" icon={ShieldAlert} className="normal-case">No certificate</Pill>;
}
