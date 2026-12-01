// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/middleware";

/**
 * Customer reviews are opened with no LMS session: client websites read the
 * published-reviews feed, and the client opens the Publish / Don't publish page
 * from an email. A 307 to /login on either silently breaks reviews (route tests
 * import the handlers directly and can't catch it), so the real middleware runs
 * here with a signed-out session.
 */

vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({ auth: { getClaims: async () => ({ data: null }) } }),
}));

const signedOut = (path: string, method = "GET") =>
  updateSession(new NextRequest(`https://lms.sedsolutions.online${path}`, { method }));
const isLoginRedirect = (res: Response) =>
  res.status === 307 && new URL(res.headers.get("location") ?? "", "https://x").pathname === "/login";

describe("the session middleware and the public review paths", () => {
  it("lets the feed and the decision page through without a session", async () => {
    for (const [path, method] of [
      ["/api/forms/reviews?key=K", "GET"],
      ["/api/forms/reviews", "OPTIONS"],
      ["/api/forms/reviews/2b0f2a8e-6a0c-4a8e-9c3b-6c1d2e3f4a5b?t=x.y", "GET"],
      ["/api/forms/reviews/2b0f2a8e-6a0c-4a8e-9c3b-6c1d2e3f4a5b", "POST"],
    ] as const) {
      expect(isLoginRedirect(await signedOut(path, method)), `${method} ${path}`).toBe(false);
    }
  });

  it("still guards the staff submissions API and neighbouring paths", async () => {
    for (const path of ["/api/forms/submissions", "/api/forms/submissions/x", "/api/forms/reviewsx", "/api/forms/endpoints", "/forms"]) {
      expect(isLoginRedirect(await signedOut(path)), path).toBe(true);
    }
  });
});
