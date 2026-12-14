import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { ToastProvider } from "@/components/common/Toast";
import { VpsDomainsBoard } from "@/components/domains/VpsDomainsBoard";
import { LinkVpsDomainDialog } from "@/components/domains/LinkVpsDomainDialog";

/**
 * Domains → On the VPS: the list says, per client site on the VPS, whether its
 * DNS reaches the VPS, its certificate and whose website it is; the link
 * dialog shows the records a domain still needs (ticked off live) and only
 * lets a link through once they're in place.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }), usePathname: () => "/domains/vps" }));
afterEach(() => vi.unstubAllGlobals());

const IP = "162.35.104.34";
const D = "builttobuildremodeling.com";
const records = (apex: string[], www: string[]) => [
  { type: "A", host: "@", value: IP, ok: apex.length > 0 && apex.every((x) => x === IP), current: apex },
  { type: "CNAME", host: "www", value: D, ok: www.length > 0 && www.every((x) => x === IP), current: www },
];
const dns = (apex: string[], www: string[]) => {
  const r = records(apex, www);
  return { records: r, remove: [], ready: r.every((x) => x.ok) };
};
const leads = [
  { id: "11111111-2222-3333-4444-555555555555", business_name: "Built To Build Remodeling", status: "Closed", website_link: "https://built-to-build-remodeling.dmviral.com", staging: "https://built-to-build-remodeling.dmviral.com" },
  { id: "22222222-2222-3333-4444-555555555555", business_name: "Hand Made Co", status: "Closed", website_link: null, staging: null },
];
const squarespace = { managedBy: null, nameservers: ["ns01.squarespacedns.com", "dns1.p01.nsone.net"], provider: "Squarespace" };

type Call = { url: string; body?: Record<string, unknown> };

function stub(handler: (url: string, body?: Record<string, unknown>) => Response | undefined): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, body });
      const res = handler(url, body);
      if (!res) throw new Error(`unexpected ${url}`);
      return res;
    }),
  );
  return calls;
}

describe("VpsDomainsBoard", () => {
  it("lists the VPS's client sites with DNS, SSL and the website they serve; an unlinked one can be linked", async () => {
    const calls = stub((url) => {
      if (url === "/api/domains/vps") {
        return Response.json({
          configured: true,
          ip: IP,
          canManage: true,
          sites: [
            {
              domain: "reliableadjustersllc.com",
              label: "static",
              isStatic: true,
              ssl: { type: "letsencrypt", expires_at: "2027-03-01T00:00:00Z" },
              dns: dns([IP], [IP]),
              leads: [{ id: "l1", business_name: "Reliable Adjusters" }],
            },
            { domain: D, label: "static", isStatic: true, ssl: { type: "none", expires_at: null }, dns: dns([], []), leads: [] },
          ],
        });
      }
      if (url === "/api/domains/vps/check") return Response.json({ domain: D, ip: IP, vpsUnreachable: false, site: null, dns: dns([], []), host: squarespace, leads: [], canLink: false });
      if (url.startsWith("/api/domains/vps/leads")) return Response.json({ leads });
      return undefined;
    });
    render(
      <ToastProvider>
        <VpsDomainsBoard />
      </ToastProvider>,
    );

    const linked = (await screen.findByText("reliableadjustersllc.com")).closest("tr")!;
    expect(within(linked).getByText("Reliable Adjusters")).toHaveAttribute("href", "/leads/l1");
    expect(within(linked).getByText("Points here")).toBeInTheDocument();
    expect(within(linked).getByText(/SSL · until/)).toBeInTheDocument();
    expect(within(linked).queryByRole("button", { name: /Link website/ })).toBeNull();

    const unlinked = screen.getByText(D).closest("tr")!;
    expect(within(unlinked).getByText("Not linked")).toBeInTheDocument();
    expect(within(unlinked).getByText("No A record")).toBeInTheDocument();
    expect(within(unlinked).getByText("No certificate")).toBeInTheDocument();

    fireEvent.click(within(unlinked).getByRole("button", { name: /Link website/ }));
    const dialog = await screen.findByRole("dialog", { name: "Link a domain to a website" });
    // opened from the list: checked straight away
    await within(dialog).findByText("Squarespace");
    expect(calls.find((c) => c.url === "/api/domains/vps/check")?.body).toEqual({ domain: D });
  });

  it("says so when the VPS isn't configured, and offers no link", async () => {
    stub((url) => (url === "/api/domains/vps" ? Response.json({ configured: false, ip: IP, canManage: true, sites: [] }) : undefined));
    render(
      <ToastProvider>
        <VpsDomainsBoard />
      </ToastProvider>,
    );
    expect(await screen.findByText(/The VPS is not configured/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Link a domain/ })).toBeNull();
  });
});

describe("LinkVpsDomainDialog", () => {
  it("shows the records to add at Squarespace, waits for them, then copies the staging site onto the domain", async () => {
    let pointed = false;
    const calls = stub((url) => {
      if (url === "/api/domains/vps/check") {
        return Response.json({
          domain: D,
          ip: IP,
          vpsUnreachable: false,
          site: null,
          dns: pointed ? dns([IP], [IP]) : dns([], []),
          host: squarespace,
          leads: [],
          canLink: pointed,
        });
      }
      if (url.startsWith("/api/domains/vps/leads")) return Response.json({ leads });
      if (url === "/api/domains/vps/link") return Response.json({ mode: "publish", url: `https://${D}`, provisioning: false, subdomainDeleted: true, ssl: "active" });
      return undefined;
    });
    const onLinked = vi.fn();
    const onClose = vi.fn();
    render(
      <ToastProvider>
        <LinkVpsDomainDialog initialDomain="" onClose={onClose} onLinked={onLinked} />
      </ToastProvider>,
    );

    fireEvent.change(screen.getByLabelText("1. Domain"), { target: { value: `https://www.${D}/` } });
    fireEvent.click(screen.getByRole("button", { name: "Check" }));
    await screen.findByText("Squarespace");
    // the domain as the server read it
    expect(screen.getByLabelText("1. Domain")).toHaveValue(D);
    expect(screen.getAllByText("Missing")).toHaveLength(2);
    expect(screen.getAllByText(IP).length).toBeGreaterThan(0);
    expect(screen.getByText(/Leave the MX and TXT records/)).toBeInTheDocument();
    expect(screen.getByText("Not on the VPS yet — linking creates the site.")).toBeInTheDocument();

    fireEvent.click(await screen.findByText("Built To Build Remodeling"));
    expect(screen.getByText("Add the records above at the domain's DNS, then check again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Link" })).toBeDisabled();

    pointed = true;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.getAllByText("In place")).toHaveLength(2));
    expect(screen.getByRole("button", { name: "Link" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    await waitFor(() => expect(onLinked).toHaveBeenCalled());
    expect(onClose).toHaveBeenCalled();
    expect(calls.find((c) => c.url === "/api/domains/vps/link")?.body).toEqual({ domain: D, leadId: leads[0].id, mode: "publish" });
  });

  it("a site already on the VPS can be linked as it is — the only way for a lead with no staging site", async () => {
    const calls = stub((url) => {
      if (url === "/api/domains/vps/check") {
        return Response.json({
          domain: D,
          ip: IP,
          vpsUnreachable: false,
          site: { label: "static", isStatic: true, ssl: { type: "letsencrypt", expires_at: null } },
          dns: dns([IP], [IP]),
          host: squarespace,
          leads: [],
          canLink: true,
        });
      }
      if (url.startsWith("/api/domains/vps/leads")) return Response.json({ leads });
      if (url === "/api/domains/vps/link") return Response.json({ mode: "record", url: `https://${D}`, ssl: "active" });
      return undefined;
    });
    const onLinked = vi.fn();
    render(
      <ToastProvider>
        <LinkVpsDomainDialog initialDomain={D} onClose={() => {}} onLinked={onLinked} />
      </ToastProvider>,
    );
    await screen.findByText(/Already on the VPS/);
    fireEvent.click(await screen.findByText("Hand Made Co"));
    expect(screen.getByText(/has no staging website to copy — if the website is already on the domain/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Link" })).toBeDisabled();

    fireEvent.click(screen.getByLabelText(/It's already on the domain/));
    fireEvent.click(screen.getByRole("button", { name: "Link" }));
    await waitFor(() => expect(onLinked).toHaveBeenCalled());
    expect(calls.find((c) => c.url === "/api/domains/vps/link")?.body).toEqual({ domain: D, leadId: leads[1].id, mode: "record" });
  });

  it("a domain that is already another client's website can't be linked to someone else", async () => {
    stub((url) => {
      if (url === "/api/domains/vps/check") {
        return Response.json({
          domain: D,
          ip: IP,
          vpsUnreachable: false,
          site: { label: "static", isStatic: true, ssl: { type: "letsencrypt", expires_at: null } },
          dns: dns([IP], [IP]),
          host: squarespace,
          leads: [{ id: "someone", business_name: "Someone Else" }],
          canLink: true,
        });
      }
      if (url.startsWith("/api/domains/vps/leads")) return Response.json({ leads });
      return undefined;
    });
    render(
      <ToastProvider>
        <LinkVpsDomainDialog initialDomain={D} onClose={() => {}} onLinked={() => {}} />
      </ToastProvider>,
    );
    fireEvent.click(await screen.findByText("Built To Build Remodeling"));
    expect(await screen.findByText(`${D} is already the website of Someone Else.`)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Link" })).toBeDisabled();
  });
});
