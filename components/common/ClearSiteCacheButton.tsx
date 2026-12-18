"use client";

import { useState } from "react";
import { BrushCleaning, Loader2 } from "lucide-react";
import { useToast } from "@/components/common/Toast";
import { iconBtn } from "@/components/common/buttons";

/**
 * Clear Cloudflare's cached copy of a website (POST
 * /api/site-studio/deployments/clear-cache) so its current files show at
 * once. Deploys clear it by themselves; this is for anything else. Icon
 * button by default, a labelled one with `label`.
 */
export function ClearSiteCacheButton({
  site,
  className = iconBtn,
  iconSize = 16,
  label,
  disabled = false,
}: {
  /** Site URL or hostname, e.g. the lead's website_link. */
  site: string;
  className?: string;
  iconSize?: number;
  /** Text next to the icon; none = icon only. */
  label?: string;
  disabled?: boolean;
}) {
  const { toast } = useToast();
  const [busy, setBusy] = useState(false);

  async function clear() {
    setBusy(true);
    try {
      const res = await fetch(`/api/site-studio/deployments/clear-cache?site=${encodeURIComponent(site)}`, { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { error?: string; cleared?: boolean; message?: string };
      if (!res.ok) {
        toast({ kind: "error", title: "Cache not cleared", body: body.error ?? `Failed (${res.status})` });
        return;
      }
      toast(
        body.cleared
          ? { kind: "success", title: "Cache cleared", body: `${body.message ?? ""} Reload the site to see the latest version.`.trim() }
          : { kind: "info", title: "Nothing to clear", body: body.message ?? "This site isn't cached." },
      );
    } catch {
      toast({ kind: "error", title: "Cache not cleared", body: "Network error" });
    } finally {
      setBusy(false);
    }
  }

  const host = site.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const icon = busy ? (
    <Loader2 style={{ width: iconSize, height: iconSize }} className="animate-spin" />
  ) : (
    <BrushCleaning style={{ width: iconSize, height: iconSize }} />
  );
  return (
    <button
      type="button"
      className={className}
      title="Clear the website's cache so the latest version shows"
      aria-label={`Clear the cache of ${host}`}
      disabled={disabled || busy}
      onClick={() => void clear()}
    >
      {icon}
      {label ? <span>{label}</span> : null}
    </button>
  );
}
