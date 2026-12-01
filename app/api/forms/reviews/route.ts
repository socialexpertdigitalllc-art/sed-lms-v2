// app/api/forms/reviews/route.ts
import { createAdminClient } from "@/lib/supabase/admin";
import { toPublicReview, type PublicReview } from "@/lib/forms/review";
import type { FormSubmissionRow } from "@/lib/forms/types";

export const runtime = "nodejs";

/**
 * PUBLIC, read-only: one client site's PUBLISHED customer reviews, for the site
 * to render on its testimonials page (lib/forms/review.ts). Keyed by the form
 * endpoint's access_key, which is public anyway (it sits in the site's HTML).
 * Serves only what the client chose to publish, and only the public fields:
 * first name + last initial, rating, text, service, town, date. Never the
 * reviewer's email, phone or IP. Allowlisted in lib/supabase/middleware.ts.
 */

const MAX_REVIEWS = 100;

function withCors(res: Response): Response {
  res.headers.set("Access-Control-Allow-Origin", "*");
  res.headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.headers.set("Access-Control-Allow-Headers", "Content-Type, Accept");
  res.headers.set("Access-Control-Max-Age", "86400");
  return res;
}

function json(status: number, body: unknown, cache = "no-store"): Response {
  return withCors(Response.json(body, { status, headers: { "Cache-Control": cache } }));
}

export async function OPTIONS() {
  return withCors(new Response(null, { status: 204 }));
}

export async function GET(req: Request) {
  const key = new URL(req.url).searchParams.get("key")?.trim() ?? "";
  if (!key || key.length > 200) return json(400, { error: "key is required" });

  const admin = createAdminClient();
  const { data: ep, error: epError } = await admin.from("form_endpoints").select("id").eq("access_key", key).maybeSingle();
  if (epError) return json(503, { error: "Reviews unavailable" });
  if (!ep) return json(404, { error: "Unknown key" });

  const { data, error } = await admin
    .from("form_submissions")
    .select("id, payload, submitter_name, review_text, review_decided_at, created_at")
    .eq("endpoint_id", ep.id)
    .eq("review_status", "published")
    .eq("is_spam", false)
    .order("review_decided_at", { ascending: false })
    .limit(MAX_REVIEWS);
  if (error) return json(503, { error: "Reviews unavailable" });

  const reviews: PublicReview[] = ((data ?? []) as FormSubmissionRow[]).map(toPublicReview).filter((r) => r.text);
  // A minute of shared caching keeps a busy site off the database; a newly
  // published review still shows within about a minute.
  return json(200, { reviews }, "public, max-age=60, stale-while-revalidate=300");
}
