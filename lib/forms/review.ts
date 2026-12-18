// lib/forms/review.ts
/**
 * Customer reviews from client websites, published on approval.
 *
 * A client site's review form posts to the Form Relay with the reserved field
 * `form_kind=review`. The submission is stored as usual with review_status
 * 'pending' (migration 0104). The notification email carries Publish / Don't
 * publish links. Each opens a confirmation page (app/api/forms/reviews/[id]),
 * and the decision only happens on that page's POST, because mail scanners
 * (Outlook Safe Links and others) GET every link in a message and must never
 * publish a review by "clicking" it. Staff can decide from the Forms inbox
 * too. Published, non-spam reviews are served read-only by
 * GET /api/forms/reviews?key=<access_key> for the client's site to render.
 *
 * A link token is a capability for ONE submission: anyone holding the email
 * can publish, decline or take down that review, nothing else. It is an HMAC
 * of the submission id and an expiry (lib/preview/signedPreview.ts has the
 * same shape), valid for REVIEW_LINK_TTL_MS.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { relaySubmitUrl } from "@/lib/forms/snippet";
import type { FormReviewStatus } from "@/lib/forms/types";

// The browser-safe half (field mapping, public names) lives in reviewFields.ts so the Forms
// inbox can use it: this module loads node:crypto, which a client bundle cannot include.
export { REVIEW_FORM_KIND, isReviewKind, parseRating, reviewFields, publicName, toPublicReview } from "@/lib/forms/reviewFields";
export type { ReviewFields, PublicReview } from "@/lib/forms/reviewFields";

/** How long the email's Publish / Don't publish links keep working. */
export const REVIEW_LINK_TTL_MS = 120 * 24 * 60 * 60_000;

const SIG_CHARS = 32; // base64url, 192 bits

function signingKey(): Buffer | null {
  const secret = process.env.REVIEW_LINK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) return null;
  // Derived, never the raw secret, so a token can't be used to probe it.
  return createHmac("sha256", secret).update("sed-lms:review-decision:v1").digest();
}

function sign(key: Buffer, id: string, exp: string): string {
  return createHmac("sha256", key).update(`${id}|${exp}`).digest("base64url").slice(0, SIG_CHARS);
}

/** A decision token for submission `id`, or null when the server has no secret. */
export function mintReviewToken(id: string, now: number = Date.now()): string | null {
  const key = signingKey();
  if (!key) return null;
  const exp = (now + REVIEW_LINK_TTL_MS).toString(36);
  return `${exp}.${sign(key, id, exp)}`;
}

export function verifyReviewToken(id: string, token: string | null | undefined, now: number = Date.now()): boolean {
  const key = signingKey();
  if (!key || !token) return false;
  const m = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]+)$/.exec(token);
  if (!m) return false;
  const exp = parseInt(m[1], 36);
  // Expired, or dated further out than any token this server mints.
  if (!Number.isFinite(exp) || exp <= now || exp > now + REVIEW_LINK_TTL_MS + 60_000) return false;
  const expected = Buffer.from(sign(key, id, m[1]));
  const given = Buffer.from(m[2]);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** The LMS's public origin, for links in emails (the relay URL's origin; FORM_RELAY_PUBLIC_URL in dev). */
export function lmsOrigin(): string {
  try {
    return new URL(relaySubmitUrl()).origin;
  } catch {
    return "https://lms.sedsolutions.online";
  }
}

export type ReviewChoice = "publish" | "decline";

/** The confirmation page for one review; `choice` only highlights a button. */
export function reviewDecisionUrl(id: string, token: string, choice?: ReviewChoice): string {
  const q = new URLSearchParams({ t: token });
  if (choice) q.set("do", choice);
  return `${lmsOrigin()}/api/forms/reviews/${encodeURIComponent(id)}?${q.toString()}`;
}

// ---- deciding --------------------------------------------------------------------------------------

type AdminLike = {
  from: (table: string) => any; // eslint-disable-line @typescript-eslint/no-explicit-any
};

export type DecisionResult =
  | { ok: true; status: FormReviewStatus }
  | { ok: false; status: 404 | 409 | 500; message: string };

/**
 * Publish or decline one review. Spam can never be published. Deciding again
 * is allowed (take a review down, or publish one that was declined), and the
 * same decision twice is a no-op that still reports success.
 */
export async function decideReview(
  admin: AdminLike,
  id: string,
  choice: ReviewChoice,
  who: { via: "email" | "lms"; by: string | null },
): Promise<DecisionResult> {
  const { data: row, error } = await admin
    .from("form_submissions")
    .select("id, review_status, is_spam")
    .eq("id", id)
    .maybeSingle();
  if (error) return { ok: false, status: 500, message: "Could not load the review" };
  if (!row || !row.review_status) return { ok: false, status: 404, message: "Review not found" };
  if (choice === "publish" && row.is_spam) return { ok: false, status: 409, message: "This review was marked as spam, so it can't be published" };
  const status: FormReviewStatus = choice === "publish" ? "published" : "declined";
  if (row.review_status === status) return { ok: true, status };
  const { error: upError } = await admin
    .from("form_submissions")
    .update({ review_status: status, review_decided_at: new Date().toISOString(), review_decided_via: who.via, review_decided_by: who.by })
    .eq("id", id);
  if (upError) return { ok: false, status: 500, message: "Could not save the decision" };
  return { ok: true, status };
}
