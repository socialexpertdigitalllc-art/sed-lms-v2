// lib/forms/reviewFields.ts
/**
 * The browser-safe half of customer reviews (lib/forms/review.ts has the signed links
 * and decisions, server only): which submissions are reviews, what a review says, and
 * how a reviewer is named in public. No Node.js imports: the Forms inbox (a client
 * component) uses it.
 */
import type { FormSubmissionRow, PayloadField } from "@/lib/forms/types";

/** The reserved form_kind value that makes a submission a review. */
export const REVIEW_FORM_KIND = "review";

export function isReviewKind(formKind: string | null | undefined): boolean {
  return (formKind ?? "").trim().toLowerCase() === REVIEW_FORM_KIND;
}

// ---- what a review says ------------------------------------------------------------------------

const TEXT_KEYS = ["review", "message", "testimonial", "feedback", "comments", "comment", "details"];
const RATING_KEYS = ["rating", "stars", "score"];
const SERVICE_KEYS = ["service", "service_type", "job", "project"];
const TOWN_KEYS = ["town", "city", "location", "address"];

function firstOf(payload: PayloadField[], keys: string[]): string {
  const byKey = new Map(payload.map((f) => [f.key.toLowerCase(), f.value.trim()]));
  for (const k of keys) {
    const v = byKey.get(k);
    if (v) return v;
  }
  return "";
}

/** "5 stars", "4", "★★★★" → 1–5; anything else → null. */
export function parseRating(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  const stars = (s.match(/★/g) ?? []).length;
  if (stars >= 1 && stars <= 5) return stars;
  const m = /([1-5])(?:\.\d+)?/.exec(s);
  return m ? Number(m[1]) : null;
}

export type ReviewFields = { text: string; rating: number | null; service: string; town: string };

export function reviewFields(payload: PayloadField[]): ReviewFields {
  return {
    text: firstOf(payload, TEXT_KEYS),
    rating: parseRating(firstOf(payload, RATING_KEYS)),
    service: firstOf(payload, SERVICE_KEYS).slice(0, 80),
    town: firstOf(payload, TOWN_KEYS).slice(0, 80),
  };
}

/** How a reviewer is named in public: first name and last initial ("Mark Davis" → "Mark D."). */
export function publicName(name: string | null | undefined): string {
  const parts = (name ?? "").replace(/[^\p{L}\p{M}' .-]/gu, " ").trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "A customer";
  const cap = (w: string) => w.charAt(0).toLocaleUpperCase() + w.slice(1);
  const first = cap(parts[0]).slice(0, 40);
  if (parts.length === 1) return first;
  const last = parts[parts.length - 1].replace(/[^\p{L}]/gu, "");
  return last ? `${first} ${last.charAt(0).toLocaleUpperCase()}.` : first;
}

/** What the public feed serves. Never the email, phone, IP or full surname. */
export type PublicReview = {
  id: string;
  name: string;
  rating: number | null;
  text: string;
  service: string | null;
  town: string | null;
  date: string;
};

type ReviewRowLike = Pick<FormSubmissionRow, "id" | "payload" | "submitter_name" | "review_text" | "review_decided_at" | "created_at">;

export function toPublicReview(row: ReviewRowLike): PublicReview {
  const f = reviewFields(row.payload ?? []);
  return {
    id: row.id,
    name: publicName(row.submitter_name),
    rating: f.rating,
    text: (row.review_text?.trim() || f.text).slice(0, 5000),
    service: f.service || null,
    town: f.town || null,
    date: row.review_decided_at ?? row.created_at,
  };
}
