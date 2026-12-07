// @vitest-environment node
import { describe, it, expect } from "vitest";
import { deleteVpsSite, ensureVpsSite, findVpsSite } from "@/lib/vps/client";
import { fetchLiveSiteZip, overrideLiveSite } from "@/lib/site-studio/deploy/liveFiles";
import { siteFilesFor } from "@/lib/sedcms/files";
import { unzipToMap, zipFromMap } from "@/lib/template-engine/zip";

/**
 * LIVE check against the real VPS agent — skipped unless VPS_LIVE=1 with
 * VPS_AGENT_URL and VPS_AGENT_TOKEN set (and no DA_DOMAIN / HOSTINGER token, so
 * the throwaway domain is routed to the VPS). Creates, edits and deletes one
 * throwaway static site; touches nothing else.
 */
const LIVE = process.env.VPS_LIVE === "1";
const DOMAIN = process.env.VPS_LIVE_DOMAIN ?? "lms-e2e-check.dmviral.com";
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

describe.skipIf(!LIVE)("live: LMS features on a real VPS site", () => {
  it("go-live hosting, AI Developer zips and CMS single files all work, then the site is removed", async () => {
    const made = await ensureVpsSite(DOMAIN);
    expect(made).toMatchObject({ ok: true, created: true });
    try {
      // AI Developer / board upload: replace the whole site
      const zip = zipFromMap({ "index.html": enc("<h1>v1</h1>"), "css/site.css": enc("body{}") });
      expect(await overrideLiveSite(`https://${DOMAIN}/`, zip, 2)).toMatchObject({ ok: true, hosting: "vps", settled: true });

      // download the live files
      const got = await fetchLiveSiteZip(DOMAIN);
      expect(got).toMatchObject({ ok: true, hosting: "vps" });
      if (got.ok) expect(Object.keys(unzipToMap(got.zip)).sort()).toEqual(["css/site.css", "index.html"]);

      // SED CMS: one file at a time, atomic
      const site = await siteFilesFor(DOMAIN);
      expect(site).toMatchObject({ ok: true, kind: "custom", key: `custom:${DOMAIN}` });
      if (!site.ok) return;
      await site.files.write("index.html", enc("<h1>v2</h1>"));
      await site.files.write("cms-media/a/b/note.txt", enc("deep"));
      expect(dec((await site.files.read("index.html", 10_000))!)).toBe("<h1>v2</h1>");
      expect((await site.files.list(5, 100)).files.map((f) => f.path)).toEqual(["cms-media/a/b/note.txt", "css/site.css", "index.html"]);
    } finally {
      expect(await deleteVpsSite(DOMAIN)).toEqual({ ok: true });
      expect(await findVpsSite(DOMAIN)).toBeNull();
    }
  }, 120_000);
});
