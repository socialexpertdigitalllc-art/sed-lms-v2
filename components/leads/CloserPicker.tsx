"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, UserRound, UserX } from "lucide-react";
import type { Closer } from "@/lib/hitlist/closers";

/**
 * The HitList's assigned closer on a row. Admins: one click opens the
 * closers, one click assigns (or "Unassign"). Everyone else: the name.
 */
export function CloserPicker({
  closerId,
  closerName,
  closers,
  canAssign,
  businessName,
  onAssign,
}: {
  closerId: string | null;
  closerName: string | null;
  closers: Closer[];
  canAssign: boolean;
  businessName: string;
  onAssign: (closerId: string | null, name?: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = closerName ?? (closerId ? "Unknown closer" : null);
  if (!canAssign) {
    return label ? (
      <span data-testid="closer-name" className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-text">
        <UserRound size={12} className="text-text-faint" /> {label}
      </span>
    ) : (
      <span className="text-text-faint">—</span>
    );
  }
  return (
    <span ref={ref} className="relative inline-block" onClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label ? `${businessName}: assigned to ${label} — change` : `Assign ${businessName} to a closer`}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex max-w-[11rem] items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium transition-colors ${
          label ? "border-accent/40 bg-accent-soft text-accent-ink hover:bg-accent-soft/70" : "border-dashed border-border text-text-faint hover:border-accent hover:text-accent-ink"
        }`}
      >
        <UserRound size={12} className="shrink-0" />
        <span className="truncate">{label ?? "Assign"}</span>
        <ChevronDown size={11} className="shrink-0 opacity-70" />
      </button>
      {open && (
        <div
          role="listbox"
          aria-label={`Closers for ${businessName}`}
          className="absolute left-0 top-full z-30 mt-1 max-h-72 w-52 overflow-auto rounded-md border border-border bg-surface p-1 shadow-xl"
        >
          {closers.length === 0 && <div className="px-2 py-1.5 text-xs text-text-faint">No one is in the Closing department.</div>}
          {closers.map((c) => (
            <button
              key={c.id}
              type="button"
              role="option"
              aria-selected={c.id === closerId}
              onClick={() => {
                setOpen(false);
                if (c.id !== closerId) onAssign(c.id, c.name);
              }}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm text-text hover:bg-surface-2"
            >
              <span className="flex-1 truncate">{c.name}</span>
              {c.id === closerId && <Check size={14} className="text-accent-ink" />}
            </button>
          ))}
          {closerId && (
            <button
              type="button"
              role="option"
              aria-selected={false}
              onClick={() => {
                setOpen(false);
                onAssign(null);
              }}
              className="mt-1 flex w-full items-center gap-2 rounded border-t border-border-subtle px-2 py-1.5 text-left text-sm text-dropped-fg hover:bg-surface-2"
            >
              <UserX size={14} /> Unassign
            </button>
          )}
        </div>
      )}
    </span>
  );
}
