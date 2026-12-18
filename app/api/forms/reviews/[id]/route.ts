// app/api/forms/reviews/[id]/route.ts
import { createAdminClient } from "@/lib/supabase/admin";
import { escapeHtml } from "@/lib/forms/email";
import { decideReview, publicName, reviewFields, verifyReviewToken, type ReviewChoice } from "@/lib/forms/review";
import type { FormReviewStatus, PayloadField } from "@/lib/forms/types";

export const runtime = "nodejs";

/**
 * The page a client opens from a review email's Publish / Don't publish button
 * (lib/forms/review.ts). GET only SHOWS the review and its status. The decision
 * is a POST from the page's own buttons, because mail scanners GET every link
 * in a message, and a GET that published would let them approve reviews.
 * Authenticated by the signed per-review token in ?t=, no session.
 * Allowlisted in lib/supabase/middleware.ts.
 */

type Ctx = { params: Promise<{ id: string }> };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const NAVY = "#0f1e3d";
const CRIMSON = "#e62249";
const INK = "#1a2540";
const MUTED = "#6b7280";

const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // the token is in this page's URL: never send it anywhere
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex, nofollow",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
};

function page(status: number, title: string, body: string): Response {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#eef0f4;font-family:Arial,Helvetica,sans-serif;color:${INK}}
.wrap{max-width:560px;margin:0 auto;padding:32px 14px}
.head{background:${NAVY};border-radius:10px 10px 0 0;padding:16px 24px;color:#fff;font-weight:bold;font-size:16px}
.head span{color:${CRIMSON}}.bar{height:3px;background:${CRIMSON}}
.card{background:#fff;border-radius:0 0 10px 10px;padding:26px 24px 28px}
h1{margin:0 0 6px;font-family:Georgia,'Times New Roman',serif;font-size:24px;color:${NAVY}}
.muted{color:${MUTED};font-size:14px;line-height:1.5;margin:0 0 18px}
.review{border:1px solid #edeff3;border-radius:8px;padding:16px 18px;margin:0 0 20px;background:#fafbfc}
.stars{color:#f5a623;font-size:20px;letter-spacing:2px}.stars i{color:#d5d9e2;font-style:normal}
.text{font-size:16px;line-height:1.6;margin:8px 0 12px;white-space:pre-wrap}
.who{font-size:13px;color:${MUTED}}.who b{color:${INK}}
.pill{display:inline-block;font-size:12px;font-weight:bold;padding:4px 10px;border-radius:999px;margin-bottom:16px}
.pending{background:#fff4e0;color:#8a5a00}.published{background:#e3f5e8;color:#17602f}.declined{background:#eef0f4;color:#4b5563}
.done{background:#e3f5e8;border:1px solid #b9e2c4;color:#17602f;border-radius:8px;padding:12px 14px;font-size:14px;margin:0 0 18px}
form{display:flex;flex-wrap:wrap;gap:10px}
button{font:inherit;font-size:15px;font-weight:bold;border-radius:6px;padding:12px 20px;cursor:pointer;border:1px solid ${NAVY}}
.primary{background:${CRIMSON};border-color:${CRIMSON};color:#fff}.secondary{background:#fff;color:${NAVY}}
button:focus-visible{outline:3px solid #f5a623;outline-offset:2px}
.foot{color:#9aa3b5;font-size:12px;text-align:center;margin-top:16px;line-height:1.6}
</style></head><body><div class="wrap"><div class="head">Social<span>Expert</span>Digital</div><div class="bar"></div><div class="card">${body}</div>
<p class="foot">Reviews from your website, sent by SED LMS. Questions? Contact your SED team.</p></div></body></html>`;
  return new Response(html, { status, headers: HEADERS });
}

const linkProblem = () =>
  page(403, "Link expired", `<h1>This link doesn't work anymore</h1><p class="muted">The buttons in a review email work for 120 days. Ask your SED team and they can publish or remove the review for you.</p>`);

const notFound = () => page(404, "Review not found", `<h1>Review not found</h1><p class="muted">This review may have been deleted. Your SED team can help if you expected to see it.</p>`);

type Loaded = {
  id: string;
  payload: PayloadField[];
  submitter_name: string | null;
  review_status: FormReviewStatus | null;
  review_text: string | null;
  is_spam: boolean;
  endpoint_id: string;
};

async function load(id: string): Promise<{ row: Loaded; site: string } | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("form_submissions")
    .select("id, payload, submitter_name, review_status, review_text, is_spam, endpoint_id")
    .eq("id", id)
    .maybeSingle();
  if (!data || !data.review_status) return null;
  const { data: ep } = await admin.from("form_endpoints").select("name").eq("id", data.endpoint_id).maybeSingle();
  return { row: data as Loaded, site: (ep?.name as string | undefined) ?? "your website" };
}

function stars(n: number | null): string {
  if (!n) return "";
  return `<div class="stars" aria-label="${n} out of 5 stars">${"&#9733;".repeat(n)}<i>${"&#9733;".repeat(5 - n)}</i></div>`;
}

export async function GET(req: Request, { params }: Ctx) {
  const { id } = await params;
  const url = new URL(req.url);
  const token = url.searchParams.get("t");
  if (!UUID_RE.test(id) || !verifyReviewToken(id, token)) return linkProblem();
  const found = await load(id);
  if (!found) return notFound();
  const { row, site } = found;

  const f = reviewFields(row.payload ?? []);
  const text = row.review_text?.trim() || f.text;
  const shownAs = publicName(row.submitter_name);
  const detail = [f.service, f.town].filter(Boolean).map((s) => escapeHtml(s)).join(" &middot; ");
  const choice = url.searchParams.get("do");
  const done = url.searchParams.get("done");

  const label: Record<FormReviewStatus, string> = { pending: "Waiting for your decision", published: "Live on your website", declined: "Not published" };
  const status = row.review_status as FormReviewStatus;
  const doneMsg =
    done === "published" ? "Published. It shows on your reviews page within a minute." :
    done === "declined" && status === "declined" ? "Done. This review won't be published." : "";

  const button = (c: ReviewChoice, cls: string, words: string, focus: boolean) =>
    `<button type="submit" name="decision" value="${c}" class="${cls}"${focus ? " autofocus" : ""}>${words}</button>`;
  let actions = "";
  if (row.is_spam) {
    actions = `<p class="muted">This review was flagged as spam, so it can't be published. Your SED team can look at it.</p>`;
  } else if (status === "pending") {
    actions = button("publish", choice === "decline" ? "secondary" : "primary", "Publish on my website", choice !== "decline")
      + button("decline", choice === "decline" ? "primary" : "secondary", "Don't publish", choice === "decline");
  } else if (status === "published") {
    actions = button("decline", "secondary", "Take it down", false);
  } else {
    actions = button("publish", "secondary", "Publish it after all", false);
  }
  const form = row.is_spam ? actions : `<form method="post"><input type="hidden" name="t" value="${escapeHtml(token ?? "")}">${actions}</form>`;

  return page(200, "Review for your website", `
<h1>A review for ${escapeHtml(site)}</h1>
<p class="muted">Published reviews show on your website with the customer's first name and last initial. Their email and phone are never shown.</p>
${doneMsg ? `<div class="done" role="status">${escapeHtml(doneMsg)}</div>` : ""}
<span class="pill ${status}">${label[status]}</span>
<div class="review">${stars(f.rating)}<div class="text">${escapeHtml(text || "(no text)")}</div>
<div class="who">Shown as <b>${escapeHtml(shownAs)}</b>${detail ? ` &middot; ${detail}` : ""}</div></div>
${form}`);
}

export async function POST(req: Request, { params }: Ctx) {
  const { id } = await params;
  const body = await req.formData().catch(() => null);
  const token = (body?.get("t") as string | null) ?? null;
  const decision = body?.get("decision");
  if (!UUID_RE.test(id) || !verifyReviewToken(id, token)) return linkProblem();
  if (decision !== "publish" && decision !== "decline") return page(400, "Choose an option", `<h1>Choose Publish or Don't publish</h1><p class="muted">Go back and press one of the buttons.</p>`);

  const result = await decideReview(createAdminClient(), id, decision, { via: "email", by: null });
  if (!result.ok) {
    if (result.status === 404) return notFound();
    return page(result.status, "Couldn't save", `<h1>That didn't go through</h1><p class="muted">${escapeHtml(result.message)}. Try again in a minute, or ask your SED team.</p>`);
  }
  // Post/redirect/get: a refresh shows the page again instead of re-posting.
  // Relative Location: behind the hosting proxy req.url can carry the internal host.
  const q = new URLSearchParams({ t: token as string, done: result.status });
  return new Response(null, { status: 303, headers: { Location: `/api/forms/reviews/${id}?${q.toString()}`, "Cache-Control": "no-store" } });
}
