import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { safeNext } from "@/lib/auth/safeNext";
import { SIGNED_PREVIEW_PATH } from "@/lib/preview/signedPath";

/** Reject rather than let a stalled auth call hold the request open forever. */
function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("auth verification timed out")), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value)
          );
          response = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options)
          );
        },
      },
    }
  );

  // Gate on locally-verified JWT claims rather than getUser(). getUser() is a
  // network round-trip to GoTrue (two DB queries) on EVERY request that reaches
  // this matcher — prefetches, RSC payloads and API calls included. Under load
  // that round-trip was taking 10-50s, and because middleware blocks the whole
  // request, the gateway hit its ~60s ceiling and returned 504 for the entire
  // site. getClaims() verifies the ES256 signature against the project's cached
  // JWKS with no network call at all, so a struggling database can no longer
  // stall page delivery. It still calls getSession() internally, so expired
  // tokens are refreshed and the rotated cookies are written through setAll().
  //
  // This is a gate, not the authorisation itself: routes and pages still call
  // getUser() (now deduped per request) for anything that acts on the user.
  let claims: unknown = null;
  try {
    const { data } = await withTimeout(supabase.auth.getClaims(), 5_000);
    claims = data?.claims ?? null;
  } catch {
    // Verification unavailable (auth server unreachable or too slow). Fail
    // closed: treat as signed out rather than hanging the request open.
    claims = null;
  }
  const user = claims;

  const path = request.nextUrl.pathname;

  // Public routes — the marketing site + docs + login are reachable without auth.
  // The WGE processor authenticates itself via the x-wge-secret header (it's
  // called server-to-server by the enqueue kick + the instrumentation poller,
  // which have no user session), so it must bypass the auth redirect.
  const isPublic =
    path === "/" ||
    path === "/login" ||
    path.startsWith("/docs") ||
    // PWA plumbing for the /verify mini-app. Both are static, contain nothing
    // user-specific, and must resolve as JS / JSON rather than an HTML redirect
    // or Chrome will neither register the worker nor offer "Install".
    path === "/sw.js" ||
    // The push service worker: browsers re-fetch it in the background to
    // check for updates, and a 307 to /login there would break push.
    path === "/push-sw.js" ||
    path === "/manifest.webmanifest" ||
    // The server's clock (lib/time/companyTime.ts): the login page keeps
    // company time too, so it must answer JSON, not redirect.
    path === "/api/time" ||
    path === "/api/ai-tools/wge/process" ||
    path === "/api/template-engine/process" ||
    path === "/api/notifications/generate" ||
    path === "/api/tickets/maintenance" ||
    // Same contract as the WGE processor above: secret-header auth, called by
    // the instrumentation poller with no user session. Discovered missing in
    // LIVE deploy verification — a 307-to-login here silently kills the
    // background processor, and no route test can catch it (they import the
    // handler directly, bypassing middleware entirely).
    path === "/api/site-builder/process" ||
    // Ticket Agent processor: x-wge-secret auth, enabled only where
    // AGENT_WORKER_ENABLED=1 (the operator's worker box).
    path === "/api/site-agent/process" ||
    path === "/api/site-agent/minimax/process" ||
    // Push dispatcher: x-wge-secret, called by the instrumentation poller.
    path === "/api/push/dispatch" ||
    // Form Relay: the PUBLIC ingest for client websites (access_key auth +
    // CORS, see app/api/forms/submit/route.ts) and its secret-header retry
    // sweep called by the instrumentation poller. Neither has a session.
    path === "/api/forms/submit" ||
    path === "/api/forms/deliver" ||
    // Customer reviews: the public read-only feed a client site renders, and
    // the Publish / Don't publish page the client opens from the review email.
    // The feed is keyed by the endpoint's public access_key; the page by a
    // signed per-review token (lib/forms/review.ts). Neither has a session.
    path === "/api/forms/reviews" ||
    path.startsWith("/api/forms/reviews/") ||
    // Domain pipeline sweep (buy → DNS → hosting → SSL → go live): secret-
    // header auth, called by the instrumentation poller with no session.
    path === "/api/domains/process" ||
    // VPS Monitor alert sweep (disk, memory, services, SSL, reachability):
    // x-wge-secret auth, called by the instrumentation poller every 5 minutes.
    path === "/api/admin/vps/check" ||
    path === "/api/domains/sweep" ||
    // SED AI's scheduler (reminders, handover returns, standing rules):
    // x-wge-secret auth, called by the instrumentation poller every minute.
    path === "/api/assistant/scheduler" ||
    // SED AI's background tasks (long jobs that carry on by themselves):
    // x-wge-secret auth, called by the instrumentation poller every 30s.
    path === "/api/assistant/tasks/process" ||
    // SED AI on the phone: Telegram and Meta call these with no session. Each
    // proves itself — Telegram's secret token header, WhatsApp's HMAC
    // signature (see lib/assistant/channels/verify.ts) — before anything runs.
    path === "/api/assistant/channels/telegram" ||
    path === "/api/assistant/channels/whatsapp" ||
    // Website CMS public content API: read-only, served to the agency
    // website server-to-server, gated by website_settings.api_key
    // (see lib/website-cms/public.ts). No session ever exists here.
    path.startsWith("/api/public/") ||
    // SED CMS's internal endpoints: called server to server by the CMS with
    // no session. Every request carries an HMAC signature with a timestamp,
    // which each route verifies before anything else (lib/sedcms/
    // signature.ts). Pinned by tests/sedcmsMiddleware.test.ts.
    path.startsWith("/api/internal/sedcms/") ||
    // The MCP server Claude connects to, its sign-in endpoints, and the two
    // documents that say where they are: Claude calls these with no session.
    // /api/mcp checks a bearer token on every request (lib/mcp/authenticate.ts)
    // and the Allow endpoint its own session. /mcp/connect, where a person
    // decides, stays behind the login.
    path === "/api/mcp" ||
    path.startsWith("/api/mcp/oauth/") ||
    path === "/.well-known/oauth-protected-resource" ||
    path === "/.well-known/oauth-protected-resource/api/mcp" ||
    path === "/.well-known/oauth-authorization-server" ||
    // Signed site previews: the sandboxed preview page has no cookie to send
    // with its own page and asset requests, so they carry a signed path
    // segment instead, which the preview route verifies (lib/preview/
    // signedPreview.ts). A login redirect here would put the LMS login page
    // inside the preview frame.
    SIGNED_PREVIEW_PATH.test(path);

  if (!user && !isPublic) {
    const login = new URL("/login", request.url);
    // A page remembers where the person was going (Claude's connect page needs
    // it); an API call or a form post has nowhere to go back to.
    const next = request.method === "GET" && !path.startsWith("/api/") ? safeNext(path + request.nextUrl.search) : null;
    if (next) login.searchParams.set("next", next);
    return NextResponse.redirect(login);
  }
  // Signed-in users skip the login form, but may still browse the marketing site.
  if (user && path === "/login") {
    return NextResponse.redirect(new URL(safeNext(request.nextUrl.searchParams.get("next")) ?? "/dashboard", request.url));
  }

  return response;
}
