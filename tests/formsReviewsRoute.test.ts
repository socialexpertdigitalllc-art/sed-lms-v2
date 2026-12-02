// tests/formsReviewsRoute.test.ts
// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

const ID = "2b0f2a8e-6a0c-4a8e-9c3b-6c1d2e3f4a5b";

const holder = vi.hoisted(() => ({
  endpoint: null as Record<string, unknown> | null,
  rows: [] as Record<string, unknown>[],
  row: null as Record<string, unknown> | null,
  filters: [] as [string, unknown][],
  updates: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      if (table === "form_endpoints") {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: holder.endpoint, error: null }) }) }) };
      }
      const chain: Record<string, unknown> = {};
      chain.select = () => chain;
      chain.eq = (col: string, val: unknown) => { holder.filters.push([col, val]); return chain; };
      chain.order = () => chain;
      chain.limit = async () => ({ data: holder.rows, error: null });
      chain.maybeSingle = async () => ({ data: holder.row, error: null });
      chain.update = (u: Record<string, unknown>) => { holder.updates.push(u); return { eq: async () => ({ error: null }) }; };
      return chain;
    },
  }),
}));

import { GET as FEED, OPTIONS } from "@/app/api/forms/reviews/route";
import { GET as PAGE, POST as DECIDE } from "@/app/api/forms/reviews/[id]/route";
import { mintReviewToken } from "@/lib/forms/review";

const ctx = { params: Promise.resolve({ id: ID }) };

beforeEach(() => {
  process.env.REVIEW_LINK_SECRET = "test-secret";
  holder.endpoint = { id: "e1", name: "Just in Time" };
  holder.rows = [];
  holder.row = null;
  holder.filters = [];
  holder.updates = [];
});

describe("GET /api/forms/reviews (public feed)", () => {
  it("answers CORS preflight for any site", async () => {
    const res = await OPTIONS();
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
  it("needs a key and a known endpoint", async () => {
    expect((await FEED(new Request("http://t/api/forms/reviews"))).status).toBe(400);
    holder.endpoint = null;
    expect((await FEED(new Request("http://t/api/forms/reviews?key=NOPE"))).status).toBe(404);
  });
  it("serves only published, non-spam reviews with public fields", async () => {
    holder.rows = [
      { id: "r1", submitter_name: "Mark Davis", review_text: null, review_decided_at: "2026-12-02T10:00:00Z", created_at: "2026-12-01T10:00:00Z",
        payload: [{ key: "email", value: "mark@example.com" }, { key: "rating", value: "5 stars" }, { key: "message", value: "Great roof" }, { key: "service", value: "Roofing" }] },
    ];
    const res = await FEED(new Request("http://t/api/forms/reviews?key=KEY"));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("cache-control")).toContain("max-age=60");
    const body = await res.json();
    expect(body.reviews).toEqual([{ id: "r1", name: "Mark D.", rating: 5, text: "Great roof", service: "Roofing", town: null, date: "2026-12-02T10:00:00Z" }]);
    expect(JSON.stringify(body)).not.toContain("mark@example.com");
    expect(holder.filters).toEqual(expect.arrayContaining([["endpoint_id", "e1"], ["review_status", "published"], ["is_spam", false]]));
  });
});

describe("/api/forms/reviews/[id] (the client's decision page)", () => {
  const pending = { id: ID, endpoint_id: "e1", submitter_name: "Mark Davis", review_status: "pending", review_text: null, is_spam: false, payload: [{ key: "rating", value: "4" }, { key: "message", value: "Fast & tidy <work>" }] };

  it("refuses a bad or missing token", async () => {
    holder.row = pending;
    expect((await PAGE(new Request(`http://t/api/forms/reviews/${ID}?t=bad`), ctx)).status).toBe(403);
    expect((await PAGE(new Request(`http://t/api/forms/reviews/${ID}`), ctx)).status).toBe(403);
  });
  it("GET only shows the review and never decides (mail scanners open links)", async () => {
    holder.row = pending;
    const t = mintReviewToken(ID)!;
    const res = await PAGE(new Request(`http://t/api/forms/reviews/${ID}?t=${t}&do=publish`), ctx);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Publish on my website");
    expect(html).toContain("Fast &amp; tidy &lt;work&gt;");
    expect(html).toContain("Mark D.");
    expect(holder.updates).toHaveLength(0);
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });
  it("POST publishes, then redirects back to the page", async () => {
    holder.row = pending;
    const t = mintReviewToken(ID)!;
    const res = await DECIDE(new Request(`http://t/api/forms/reviews/${ID}`, { method: "POST", body: new URLSearchParams({ t, decision: "publish" }) }), ctx);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toMatch(new RegExp(`^/api/forms/reviews/${ID}\\?t=.+&done=published$`));
    expect(holder.updates[0]).toMatchObject({ review_status: "published", review_decided_via: "email" });
  });
  it("POST needs a valid token and a real choice", async () => {
    holder.row = pending;
    const t = mintReviewToken(ID)!;
    expect((await DECIDE(new Request(`http://t/api/forms/reviews/${ID}`, { method: "POST", body: new URLSearchParams({ t: "x.y", decision: "publish" }) }), ctx)).status).toBe(403);
    expect((await DECIDE(new Request(`http://t/api/forms/reviews/${ID}`, { method: "POST", body: new URLSearchParams({ t, decision: "maybe" }) }), ctx)).status).toBe(400);
    expect(holder.updates).toHaveLength(0);
  });
  it("won't publish spam", async () => {
    holder.row = { ...pending, is_spam: true };
    const t = mintReviewToken(ID)!;
    const page = await (await PAGE(new Request(`http://t/api/forms/reviews/${ID}?t=${t}`), ctx)).text();
    expect(page).toContain("flagged as spam");
    expect(page).not.toContain('value="publish"');
    const res = await DECIDE(new Request(`http://t/api/forms/reviews/${ID}`, { method: "POST", body: new URLSearchParams({ t, decision: "publish" }) }), ctx);
    expect(res.status).toBe(409);
    expect(holder.updates).toHaveLength(0);
  });
});
