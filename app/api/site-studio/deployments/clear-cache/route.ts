import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { getUserPermissions } from "@/lib/permissions/resolver";
import { siteHostFrom } from "@/lib/site-studio/deploy/liveFiles";
import { clearSiteCache } from "@/lib/cloudflare/siteCache";

export const runtime = "nodejs";
export const maxDuration = 60;

/** Clearing a cache changes no files: whoever may download a site's files may
 *  clear its cache (the download sibling's set). */
const ALLOWED_PERMS = ["studio.manage", "tickets.resolve", "leads.view", "leads.view_all"];

/**
 * POST /api/site-studio/deployments/clear-cache?site=<url|host> — drop
 * Cloudflare's cached copy of a website so its current files show at once.
 * Deploys already do this by themselves (lib/cloudflare/siteCache.ts); this is
 * the button for anything else — a file changed outside the LMS, or a check
 * after a deploy. A site Cloudflare doesn't front answers cleared: false with
 * why, not an error.
 */
export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const perms = await getUserPermissions(user.id);
  if (!ALLOWED_PERMS.some((p) => perms.has(p))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const host = siteHostFrom(new URL(req.url).searchParams.get("site") ?? "");
  if (!host) return NextResponse.json({ error: "That is not a valid website address." }, { status: 422 });

  const r = await clearSiteCache(host, { signal: AbortSignal.timeout(45000) });
  if (!r.ok) return NextResponse.json({ error: r.message }, { status: 502 });
  return NextResponse.json({ ok: true, host, cleared: r.cleared, message: r.message });
}
