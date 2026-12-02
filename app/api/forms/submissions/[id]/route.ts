import { NextResponse } from "next/server";
import { z } from "zod";
import { requireForms, formsAuthError } from "@/lib/forms/guard";
import { loadVisibleSubmission } from "@/lib/forms/load";
import { deliverSubmission } from "@/lib/forms/deliver";
import { decideReview } from "@/lib/forms/review";

type Ctx = { params: Promise<{ id: string }> };

const patchSchema = z.object({
  read: z.boolean().optional(),
  spam: z.boolean().optional(),
  // Customer reviews (lib/forms/review.ts): publish / decline (or take down), and a
  // typo fix to the published wording. null or "" puts back the submitted text.
  review: z.enum(["publish", "decline"]).optional(),
  reviewText: z.string().max(5000).nullable().optional(),
});

export async function PATCH(req: Request, { params }: Ctx) {
  const { id } = await params;
  const auth = await requireForms("view");
  if ("error" in auth) return formsAuthError(auth.error);
  const sub = await loadVisibleSubmission(auth, id);
  if (!sub) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const parsed = patchSchema.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return NextResponse.json({ error: "Invalid patch" }, { status: 422 });
  const { read, spam, review, reviewText } = parsed.data;

  const manages = auth.perms.has("forms.manage");
  if ((spam !== undefined || review !== undefined || reviewText !== undefined) && !manages) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  if ((review !== undefined || reviewText !== undefined) && !sub.review_status) return NextResponse.json({ error: "Not a review" }, { status: 422 });

  if (reviewText !== undefined) {
    const t = (reviewText ?? "").trim();
    const { error } = await auth.admin.from("form_submissions").update({ review_text: t || null }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (review !== undefined) {
    const result = await decideReview(auth.admin, id, review, { via: "lms", by: auth.userId });
    if (!result.ok) return NextResponse.json({ error: result.message }, { status: result.status });
  }

  if (read !== undefined) {
    const { error } = await auth.admin.from("form_submissions").update({ read_at: read ? new Date().toISOString() : null }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (spam === true) {
    const { error } = await auth.admin.from("form_submissions").update({ is_spam: true, spam_reason: "manual", delivery_status: "skipped" }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  }
  if (spam === false) {
    // Not spam after all → re-queue and deliver now.
    const { error } = await auth.admin.from("form_submissions").update({ is_spam: false, spam_reason: null, delivery_status: "pending", delivery_attempts: 0, last_error: null }).eq("id", id);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    await deliverSubmission(id);
  }
  return NextResponse.json({ ok: true });
}

export async function DELETE(_req: Request, { params }: Ctx) {
  const { id } = await params;
  const auth = await requireForms("manage");
  if ("error" in auth) return formsAuthError(auth.error);
  const sub = await loadVisibleSubmission(auth, id);
  if (!sub) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const { error } = await auth.admin.from("form_submissions").delete().eq("id", id);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ ok: true });
}
