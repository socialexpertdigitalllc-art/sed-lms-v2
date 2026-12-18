import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { Lead } from "@/lib/leads/types";

/** Assigning HitList leads to closers: one click, in bulk, and the Closer filter. */

const perms = vi.hoisted(() => ({ set: new Set<string>() }));
vi.mock("@/hooks/usePermissions", () => ({
  usePermissions: () => ({ has: (k: string) => perms.set.has(k), hasAny: (ks: string[]) => ks.some((k) => perms.set.has(k)), all: perms.set }),
}));
vi.mock("@/hooks/useRealtimeRefresh", () => ({ useRealtimeRefresh: () => {} }));
vi.mock("@/hooks/useLiveLeads", () => ({ syncLeadsNow: vi.fn() }));
vi.mock("@/providers/UiPrefsProvider", () => ({
  useUiPrefs: () => ({ density: "comfortable", columns: {}, setTableColumns: () => {} }),
}));
const router = vi.hoisted(() => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), back: vi.fn(), forward: vi.fn() }));
const nav = vi.hoisted(() => ({ path: "/hitlist", search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => nav.path,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

import { LeadsTable } from "@/components/leads/LeadsTable";
import { ToastProvider } from "@/components/common/Toast";

const lead = (id: string, name: string): Lead =>
  ({
    id, business_name: name, business_email: null, business_phone: null, status: "Ready", agent_id: null,
    created_at: "2026-10-20T10:00:00Z", updated_at: "2026-10-20T10:00:00Z", site_type: null, platform: null,
    last_followup_status: null, no_pickup_streak: 0, follow_up_time: null, rating: null, price_quoted: null,
    website_link: null, tag_ids: [],
  }) as unknown as Lead;

const LEADS = [lead("a", "Alpha Roofing"), lead("b", "Bravo Plumbing"), lead("c", "Charlie Electric")];
const HIT = { a: 5, b: 4, c: 3 };
const CLOSERS = [
  { id: "closer-1", name: "Cleo Closer" },
  { id: "closer-2", name: "Dan Deals" },
];
const ADMIN = ["leads.view", "leads.cat_view.ready", "hitlist.view", "hitlist.manage"];
const CLOSER = ["leads.view", "leads.cat_view.ready", "hitlist.view"];

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  sessionStorage.clear();
  nav.path = "/hitlist";
  nav.search = "";
  fetchMock = vi.fn(async (url: RequestInfo | URL) =>
    String(url).startsWith("/api/me/views") ? new Response(JSON.stringify({ views: [] })) : new Response(JSON.stringify({ ok: true, assigned: 2, skipped: 0 })),
  );
  vi.stubGlobal("fetch", fetchMock);
});

function mount(p: { perms: string[]; assignees?: Record<string, string>; manage?: boolean }) {
  perms.set = new Set(p.perms);
  return render(
    <ToastProvider>
      <LeadsTable
        leads={LEADS}
        agentNameById={{ "closer-1": "Cleo Closer", "closer-2": "Dan Deals" }}
        salesAgents={[]}
        tags={[]}
        canViewTags={false}
        canManageTags={false}
        canShareTags={false}
        currentUserId="me"
        hitlist={HIT}
        canManageHitlist={p.manage ?? true}
        mode="hitlist"
        hitlistAssignees={p.assignees ?? { b: "closer-2" }}
        closers={p.manage === false ? [] : CLOSERS}
      />
    </ToastProvider>,
  );
}
const rowOf = (name: string) => screen.getByText(name).closest("tr")!;
const calls = (prefix: string) => fetchMock.mock.calls.filter(([u]) => String(u).startsWith(prefix));

describe("one-click closer on the HitList (admin)", () => {
  it("shows each lead's closer in its own column", () => {
    mount({ perms: ADMIN });
    expect(screen.getByRole("columnheader", { name: "Closer" })).toBeTruthy();
    expect(within(rowOf("Bravo Plumbing")).getByRole("button", { name: /assigned to dan deals/i })).toBeTruthy();
    expect(within(rowOf("Alpha Roofing")).getByRole("button", { name: /assign alpha roofing to a closer/i })).toBeTruthy();
  });

  it("click, pick a closer: assigned at once and saved behind it", async () => {
    mount({ perms: ADMIN });
    fireEvent.click(within(rowOf("Alpha Roofing")).getByRole("button", { name: /assign alpha roofing to a closer/i }));
    fireEvent.click(within(screen.getByRole("listbox", { name: /closers for alpha roofing/i })).getByRole("option", { name: "Cleo Closer" }));
    expect(within(rowOf("Alpha Roofing")).getByRole("button", { name: /assigned to cleo closer/i })).toBeTruthy();
    await waitFor(() =>
      expect(calls("/api/hitlist/a/closer")[0]).toEqual(["/api/hitlist/a/closer", expect.objectContaining({ method: "PUT", body: JSON.stringify({ closer_id: "closer-1" }) })]),
    );
  });

  it("Unassign takes the closer off", async () => {
    mount({ perms: ADMIN });
    fireEvent.click(within(rowOf("Bravo Plumbing")).getByRole("button", { name: /assigned to dan deals/i }));
    fireEvent.click(screen.getByRole("option", { name: /unassign/i }));
    await waitFor(() => expect(calls("/api/hitlist/b/closer")[0][1]).toMatchObject({ body: JSON.stringify({ closer_id: null }) }));
    expect(within(rowOf("Bravo Plumbing")).getByRole("button", { name: /assign bravo plumbing to a closer/i })).toBeTruthy();
  });

  it("a refused assignment puts the old closer back and says why", async () => {
    fetchMock.mockImplementation(async (url: RequestInfo | URL) =>
      String(url).includes("/closer") ? new Response(JSON.stringify({ error: "That person isn't a closer (Closing department)." }), { status: 422 }) : new Response(JSON.stringify({ views: [] })),
    );
    mount({ perms: ADMIN });
    fireEvent.click(within(rowOf("Bravo Plumbing")).getByRole("button", { name: /assigned to dan deals/i }));
    fireEvent.click(screen.getByRole("option", { name: "Cleo Closer" }));
    await waitFor(() => expect(screen.getByText(/isn't a closer/i)).toBeTruthy());
    expect(within(rowOf("Bravo Plumbing")).getByRole("button", { name: /assigned to dan deals/i })).toBeTruthy();
  });
});

describe("bulk assign (admin)", () => {
  it("tick several leads, pick a closer in the bar: all assigned in one request", async () => {
    mount({ perms: ADMIN });
    fireEvent.click(within(rowOf("Alpha Roofing")).getByRole("checkbox"));
    fireEvent.click(within(rowOf("Charlie Electric")).getByRole("checkbox"));
    fireEvent.change(screen.getByRole("combobox", { name: /assign the selected leads to a closer/i }), { target: { value: "closer-1" } });
    await waitFor(() => expect(calls("/api/hitlist/assign")).toHaveLength(1));
    const body = JSON.parse(String((calls("/api/hitlist/assign")[0][1] as RequestInit).body));
    expect(body.closer_id).toBe("closer-1");
    expect([...body.lead_ids].sort()).toEqual(["a", "c"]);
    await waitFor(() => expect(within(rowOf("Charlie Electric")).getByRole("button", { name: /assigned to cleo closer/i })).toBeTruthy());
  });
});

describe("Closer filter", () => {
  it("lists only closers who have HitList leads, plus Unassigned", () => {
    mount({ perms: ADMIN });
    fireEvent.click(screen.getByRole("button", { name: /^closer/i }));
    expect(screen.getByRole("checkbox", { name: /dan deals/i })).toBeTruthy();
    expect(screen.getByRole("checkbox", { name: /unassigned/i })).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /cleo closer/i })).toBeNull();
  });

  it("shows one closer's leads", () => {
    nav.search = "closer=closer-2";
    mount({ perms: ADMIN });
    expect(screen.queryByText("Bravo Plumbing")).toBeTruthy();
    expect(screen.queryByText("Alpha Roofing")).toBeNull();
  });

  it("…or the unassigned ones", () => {
    nav.search = "closer=__none";
    mount({ perms: ADMIN });
    expect(screen.queryByText("Alpha Roofing")).toBeTruthy();
    expect(screen.queryByText("Charlie Electric")).toBeTruthy();
    expect(screen.queryByText("Bravo Plumbing")).toBeNull();
  });
});

describe("closers (view only)", () => {
  it("see who each lead is assigned to, but can't change it", () => {
    mount({ perms: CLOSER, manage: false });
    expect(within(rowOf("Bravo Plumbing")).getByTestId("closer-name").textContent).toContain("Dan Deals");
    expect(within(rowOf("Alpha Roofing")).queryByRole("button", { name: /assign/i })).toBeNull();
  });
});
