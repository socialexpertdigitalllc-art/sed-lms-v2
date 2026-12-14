import { redirect } from "next/navigation";
import { requireDomains } from "@/lib/domains/guard";
import { VpsDomainsBoard } from "@/components/domains/VpsDomainsBoard";

export default async function VpsDomainsPage() {
  const auth = await requireDomains("view");
  if ("error" in auth) redirect(auth.error === 401 ? "/login" : "/dashboard");
  return <VpsDomainsBoard />;
}
