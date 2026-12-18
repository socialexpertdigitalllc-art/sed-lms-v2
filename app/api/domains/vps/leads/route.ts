import { NextResponse } from "next/server";
import { requireDomains, domainsAuthError } from "@/lib/domains/guard";
import { searchLeadsForLink } from "@/lib/vps/linking";

export const runtime = "nodejs";

/**
 * GET /api/domains/vps/leads?q= — leads to link a VPS domain to, by business
 * name (up to 25; the most recently changed without a search), each with the
 * staging website a link would copy onto the domain.
 */
export async function GET(req: Request) {
  const auth = await requireDomains("manage");
  if ("error" in auth) return domainsAuthError(auth.error);
  const q = new URL(req.url).searchParams.get("q") ?? "";
  return NextResponse.json({ leads: await searchLeadsForLink(auth.admin, q) });
}
