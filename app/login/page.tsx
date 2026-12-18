import { getBranding } from "@/lib/settings/appSettings";
import { safeNext } from "@/lib/auth/safeNext";
import { LoginForm } from "./LoginForm";
import { ClearLeadsCache } from "@/components/leads/ClearLeadsCache";

// Branding is admin-editable at any time (company name / logo); without this,
// getBranding() (no cookies()/headers() touch) lets Next statically prerender
// this page at build time, freezing the brand shown here until the next deploy.
export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ next?: string | string[] }> }) {
  const [branding, { next }] = await Promise.all([getBranding(), searchParams]);
  return (
    <>
      <ClearLeadsCache />
      <LoginForm branding={branding} next={safeNext(next)} />
    </>
  );
}
