// tests/formsReview.test.ts
// @vitest-environment node
import { describe, it, expect, beforeEach } from "vitest";
import {
  decideReview, isReviewKind, mintReviewToken, parseRating, publicName, reviewDecisionUrl, reviewFields,
  toPublicReview, verifyReviewToken, REVIEW_LINK_TTL_MS,
} from "@/lib/forms/review";
import { fieldsToSubmission } from "@/lib/forms/parse";
import { buildFormEmail } from "@/lib/forms/email";

const ID = "2b0f2a8e-6a0c-4a8e-9c3b-6c1d2e3f4a5b";

beforeEach(() => {
  process.env.REVIEW_LINK_SECRET = "test-secret";
});

describe("review link tokens", () => {
  it("verifies its own token for the same submission only", () => {
    const t = mintReviewToken(ID)!;
    expect(verifyReviewToken(ID, t)).toBe(true);
    expect(verifyReviewToken("3b0f2a8e-6a0c-4a8e-9c3b-6c1d2e3f4a5b", t)).toBe(false);
  });
  it("rejects tampered, malformed, missing and expired tokens", () => {
    const t = mintReviewToken(ID)!;
    expect(verifyReviewToken(ID, t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"))).toBe(false);
    expect(verifyReviewToken(ID, "nope")).toBe(false);
    expect(verifyReviewToken(ID, null)).toBe(false);
    const now = Date.now();
    const old = mintReviewToken(ID, now - REVIEW_LINK_TTL_MS - 1000)!;
    expect(verifyReviewToken(ID, old, now)).toBe(false);
  });
  it("fails closed without a secret", () => {
    const t = mintReviewToken(ID)!;
    delete process.env.REVIEW_LINK_SECRET;
    const savedSr = process.env.SUPABASE_SERVICE_ROLE_KEY;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(mintReviewToken(ID)).toBeNull();
    expect(verifyReviewToken(ID, t)).toBe(false);
    if (savedSr) process.env.SUPABASE_SERVICE_ROLE_KEY = savedSr;
  });
  it("builds decision URLs on the LMS origin", () => {
    const u = new URL(reviewDecisionUrl(ID, "abc.def", "publish"));
    expect(u.pathname).toBe(`/api/forms/reviews/${ID}`);
    expect(u.searchParams.get("t")).toBe("abc.def");
    expect(u.searchParams.get("do")).toBe("publish");
  });
});

describe("reading a review", () => {
  it("maps the site's review form fields", () => {
    const f = reviewFields([
      { key: "name", value: "Mark Davis" }, { key: "address", value: "Cameron, NC" }, { key: "service", value: "Roofing" },
      { key: "rating", value: "4 stars" }, { key: "message", value: "  Fixed the leak in a day. " },
    ]);
    expect(f).toEqual({ text: "Fixed the leak in a day.", rating: 4, service: "Roofing", town: "Cameron, NC" });
  });
  it("parses ratings", () => {
    expect(parseRating("5 stars")).toBe(5);
    expect(parseRating("★★★")).toBe(3);
    expect(parseRating("4.5")).toBe(4);
    expect(parseRating("great")).toBeNull();
    expect(parseRating("9")).toBeNull();
  });
  it("names reviewers by first name and last initial", () => {
    expect(publicName("mark davis")).toBe("Mark D.");
    expect(publicName("Ana María de la Cruz")).toBe("Ana C.");
    expect(publicName("Justin")).toBe("Justin");
    expect(publicName("  ")).toBe("A customer");
    expect(publicName(null)).toBe("A customer");
    expect(publicName("<script>x</script> Smith")).not.toMatch(/[<>/]/);
  });
  it("serves only public fields, preferring the staff typo fix", () => {
    const r = toPublicReview({
      id: ID, submitter_name: "Mark Davis", review_text: "Fixed the leak in one day.", review_decided_at: "2026-12-02T10:00:00Z", created_at: "2026-12-01T10:00:00Z",
      payload: [{ key: "email", value: "mark@example.com" }, { key: "phone", value: "555" }, { key: "rating", value: "5" }, { key: "message", value: "Fixd the leak in one day." }],
    });
    expect(r).toEqual({ id: ID, name: "Mark D.", rating: 5, text: "Fixed the leak in one day.", service: null, town: null, date: "2026-12-02T10:00:00Z" });
    expect(JSON.stringify(r)).not.toContain("mark@example.com");
  });
});

describe("form_kind", () => {
  it("is reserved: never part of the payload", () => {
    const r = fieldsToSubmission([["access_key", "K"], ["form_kind", "review"], ["name", "Ann"]]);
    expect(r.ok && r.value.reserved.form_kind).toBe("review");
    expect(r.ok && r.value.payload).toEqual([{ key: "name", value: "Ann" }]);
  });
  it("recognises review submissions", () => {
    expect(isReviewKind("review")).toBe(true);
    expect(isReviewKind(" Review ")).toBe(true);
    expect(isReviewKind("")).toBe(false);
    expect(isReviewKind("contact")).toBe(false);
  });
});

describe("decideReview", () => {
  function fakeAdmin(row: Record<string, unknown> | null) {
    const updates: Record<string, unknown>[] = [];
    return {
      updates,
      from: () => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row, error: null }) }) }),
        update: (u: Record<string, unknown>) => { updates.push(u); return { eq: async () => ({ error: null }) }; },
      }),
    };
  }
  it("publishes a pending review and records how", async () => {
    const admin = fakeAdmin({ id: ID, review_status: "pending", is_spam: false });
    expect(await decideReview(admin, ID, "publish", { via: "email", by: null })).toEqual({ ok: true, status: "published" });
    expect(admin.updates[0]).toMatchObject({ review_status: "published", review_decided_via: "email", review_decided_by: null });
  });
  it("takes a published review down", async () => {
    const admin = fakeAdmin({ id: ID, review_status: "published", is_spam: false });
    expect(await decideReview(admin, ID, "decline", { via: "lms", by: "u1" })).toEqual({ ok: true, status: "declined" });
    expect(admin.updates[0]).toMatchObject({ review_status: "declined", review_decided_via: "lms", review_decided_by: "u1" });
  });
  it("never publishes spam", async () => {
    const admin = fakeAdmin({ id: ID, review_status: "pending", is_spam: true });
    expect(await decideReview(admin, ID, "publish", { via: "email", by: null })).toMatchObject({ ok: false, status: 409 });
    expect(admin.updates).toHaveLength(0);
  });
  it("refuses non-reviews and is a no-op when nothing changes", async () => {
    expect(await decideReview(fakeAdmin({ id: ID, review_status: null, is_spam: false }), ID, "publish", { via: "lms", by: "u1" })).toMatchObject({ ok: false, status: 404 });
    const same = fakeAdmin({ id: ID, review_status: "published", is_spam: false });
    expect(await decideReview(same, ID, "publish", { via: "lms", by: "u1" })).toEqual({ ok: true, status: "published" });
    expect(same.updates).toHaveLength(0);
  });
});

describe("review email", () => {
  const base = { endpointName: "Just in Time", subject: "New review from Mark D.", payload: [{ key: "message", value: "Great work" }], origin: "justintime.example", createdAt: "2026-12-02T10:00:00Z" };
  it("leads with Publish / Don't publish for a review", () => {
    const e = buildFormEmail({ ...base, review: { publishUrl: "https://lms.test/p?a=1&b=2", declineUrl: "https://lms.test/d", rating: 4 } });
    expect(e.html).toContain("NEW REVIEW");
    expect(e.html).toContain("Publish on my website");
    expect(e.html).toContain("https://lms.test/p?a=1&amp;b=2");
    expect(e.html).toContain("Don&#39;t publish");
    expect(e.text).toContain("Publish on my website: https://lms.test/p?a=1&b=2");
  });
  it("is unchanged for ordinary submissions", () => {
    const e = buildFormEmail(base);
    expect(e.html).toContain("NEW LEAD");
    expect(e.html).not.toContain("Publish on my website");
  });
});

describe("bundling", () => {
  // The Forms inbox is a client component. review.ts loads node:crypto (signed links),
  // which webpack cannot bundle for the browser: the c6f0572 deploy failed on exactly this.
  it("keeps the inbox on the browser-safe module", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["components/form-relay/SubmissionDrawer.tsx", "components/form-relay/SubmissionsInbox.tsx"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/from "@\/lib\/forms\/review"/);
    }
    expect(readFileSync("lib/forms/reviewFields.ts", "utf8")).not.toMatch(/from "node:|require\("node:/);
  });
});
