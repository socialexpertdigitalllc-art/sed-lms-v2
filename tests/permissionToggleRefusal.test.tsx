import { describe, it, expect, vi, beforeEach } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

/** A refused grant must not look granted: the tick goes back and the reason is shown. */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {}, push: () => {} }) }));

import { ToastProvider } from "@/components/common/Toast";
import { PermissionToggleGrid } from "@/components/admin/PermissionToggleGrid";
import { UserManager } from "@/components/admin/UserManager";

const REASON = "Connect Claude (MCP) can only be given to members of the Tech department.";
const MCP = { key: "mcp.access", name: "Connect Claude (MCP)", category: "assistant" };
const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));

beforeEach(() => vi.unstubAllGlobals());

describe("department permissions", () => {
  const grid = () =>
    render(
      <ToastProvider>
        <PermissionToggleGrid deptId="d-sales" permissions={[MCP]} granted={[]} />
      </ToastProvider>,
    );

  it("unticks a refused permission and says why", async () => {
    answer(422, { error: REASON });
    grid();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(await screen.findByText(REASON)).toBeTruthy();
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
  });

  it("keeps the tick when it was saved", async () => {
    answer(200, { ok: true });
    grid();
    fireEvent.click(screen.getByRole("checkbox"));
    await waitFor(() => expect((screen.getByRole("checkbox") as HTMLInputElement).disabled).toBe(false));
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(true);
  });
});

describe("a person's overrides", () => {
  it("takes back a refused grant and says why", async () => {
    answer(422, { error: REASON });
    render(
      <ToastProvider>
        <UserManager
          userId="seller"
          email="s@x"
          username="sal"
          isSelf={false}
          isActive
          allDepartments={[]}
          currentDeptIds={[]}
          allPermissions={[MCP]}
          deptGranted={[]}
          overrides={[]}
          effective={[]}
        />
      </ToastProvider>,
    );
    const before = document.body.innerHTML;
    fireEvent.click(screen.getByRole("button", { name: /^grant$/i }));
    expect(await screen.findByText(REASON)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /dismiss|close/i }));
    await waitFor(() => expect(document.body.innerHTML).toBe(before));
  });
});
