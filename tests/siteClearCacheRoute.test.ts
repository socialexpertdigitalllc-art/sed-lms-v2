// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * POST /api/site-studio/deployments/clear-cache?site= — the Clear cache
 * button on the lead, ticket and deployments screens and the AI Developer's
 * "Deployed" box. It changes no files, so it admits whoever may download them.
 */

const holder = vi.hoisted(() => ({
  user: { id: "u1" } as { id: string } | null,
  perms: new Set<string>(["leads.view"]),
  clearSiteCache: vi.fn(async (..._args: unknown[]) => ({ ok: true, cleared: true, message: "Cleared Cloudflare's cache of acme.dmviral.com." })),
}));

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: holder.user } }) } }),
}));
vi.mock("@/lib/permissions/resolver", () => ({ getUserPermissions: async () => holder.perms }));
vi.mock("@/lib/cloudflare/siteCache", () => ({ clearSiteCache: holder.clearSiteCache }));

import { POST } from "@/app/api/site-studio/deployments/clear-cache/route";

const call = (site: string) => POST(new Request(`http://lms.local/api/site-studio/deployments/clear-cache?site=${encodeURIComponent(site)}`, { method: "POST" }));

beforeEach(() => {
  holder.user = { id: "u1" };
  holder.perms = new Set(["leads.view"]);
  holder.clearSiteCache.mockClear();
});

describe("clear-cache route", () => {
  it("clears the cache of the site's host name, whatever form the link is in", async () => {
    const res = await call("https://Acme.dmviral.com/about.html");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, host: "acme.dmviral.com", cleared: true });
    expect(holder.clearSiteCache).toHaveBeenCalledWith("acme.dmviral.com", expect.anything());
  });

  it("a site Cloudflare doesn't front is an answer, not an error", async () => {
    holder.clearSiteCache.mockResolvedValueOnce({ ok: true, cleared: false, message: "elsewhere.net isn't on SED's Cloudflare" });
    const res = await call("elsewhere.net");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ cleared: false, message: expect.stringContaining("isn't on SED's Cloudflare") });
  });

  it("Cloudflare refusing is a 502 with why", async () => {
    holder.clearSiteCache.mockResolvedValueOnce({ ok: false, cleared: false, message: "Cloudflare couldn't be reached" });
    const res = await call("acme.dmviral.com");
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Cloudflare couldn't be reached" });
  });

  it("signed in, allowed, and a real address — or nothing is cleared", async () => {
    holder.user = null;
    expect((await call("acme.dmviral.com")).status).toBe(401);
    holder.user = { id: "u1" };
    holder.perms = new Set(["tasks.view"]);
    expect((await call("acme.dmviral.com")).status).toBe(403);
    holder.perms = new Set(["tickets.resolve"]);
    expect((await call("not a site")).status).toBe(422);
    expect(holder.clearSiteCache).not.toHaveBeenCalled();
  });
});
