import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Bot, ShieldAlert } from "lucide-react";
import { btnPrimary, btnSecondary } from "@/components/common/buttons";
import { Panel } from "@/components/common/Panel";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkMcpAccess } from "@/lib/mcp/gate";
import { parseAuthorizeParams } from "@/lib/mcp/oauth/authorizeParams";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connect Claude", robots: { index: false } };

/** The page Claude opens: a signed-in Tech member decides whether it may connect. */
export default async function ConnectClaudePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(await searchParams)) if (typeof v === "string") params.set(k, v);

  const { data } = await (await createClient()).auth.getUser();
  if (!data.user) redirect(`/login?next=${encodeURIComponent(`/mcp/connect?${params}`)}`);

  const admin = createAdminClient();
  const [parsed, access] = await Promise.all([parseAuthorizeParams(admin, params), checkMcpAccess(admin, data.user.id)]);

  if (!parsed.ok || !access.allowed) {
    return (
      <Shell>
        <Panel icon={ShieldAlert} title="Claude can't connect">
          <p className="text-sm leading-relaxed text-text">{parsed.ok ? (access.allowed ? "" : access.reason) : parsed.message}</p>
        </Panel>
      </Shell>
    );
  }

  const { value, client } = parsed;
  const fields: Record<string, string> = {
    response_type: "code",
    client_id: value.clientId,
    redirect_uri: value.redirectUri,
    code_challenge: value.codeChallenge,
    code_challenge_method: "S256",
    resource: value.resource,
    scope: value.scope,
    ...(value.state !== null ? { state: value.state } : {}),
  };
  const host = new URL(value.redirectUri).hostname;
  const place = host === "localhost" || host === "127.0.0.1" ? "on this computer" : `at ${host}`;

  return (
    <Shell>
      <form method="post" action="/api/mcp/oauth/authorize">
        {Object.entries(fields).map(([name, v]) => (
          <input key={name} type="hidden" name={name} value={v} />
        ))}
        <Panel
          icon={Bot}
          title="Claude wants full control of SED LMS"
          footer={
            <>
              <button type="submit" name="decision" value="deny" className={btnSecondary}>
                Deny
              </button>
              <button type="submit" name="decision" value="allow" className={btnPrimary}>
                Allow
              </button>
            </>
          }
        >
          <div className="space-y-3 text-sm leading-relaxed text-text">
            <p>
              Signed in as <strong>{access.displayName}</strong>. Claude will be able to read everything in the LMS and make any change. Changes are made by
              Claude (MCP) on your behalf and recorded under your name.
            </p>
            <p className="text-text-muted">
              Asked for by {client.name}, {place}. Only allow this if you started it yourself just now.
            </p>
          </div>
        </Panel>
      </form>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-screen place-items-center bg-bg px-4">
      <div className="w-full max-w-md">{children}</div>
    </main>
  );
}
