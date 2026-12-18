// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeConnectionsCard } from "@/components/account/ClaudeConnectionsCard";

/** A person sees where Claude is connected, and can end it. */

const calls: string[] = [];
let connections: object[] = [];
let deleteStatus = 200;
const ONE = { familyId: "fam-1", clientName: "Claude Code", createdAt: "2026-12-18T10:00:00Z", lastUsedAt: null, expiresAt: "2027-01-18T10:00:00Z" };

beforeEach(() => {
  calls.length = 0;
  connections = [ONE];
  deleteStatus = 200;
  vi.stubGlobal("confirm", () => true);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    return init?.method === "DELETE" ? Response.json({}, { status: deleteStatus }) : Response.json({ connections });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ClaudeConnectionsCard", () => {
  it("lists the connections, and takes one off when it is revoked", async () => {
    render(<ClaudeConnectionsCard serverUrl="https://lms.test/api/mcp" />);
    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText(/Not used yet/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(screen.queryByText("Claude Code")).not.toBeInTheDocument());
    expect(calls).toEqual(["GET /api/mcp/connections", "DELETE /api/mcp/connections?familyId=fam-1"]);
  });

  it("keeps it when ending it failed, and does nothing when the person says no", async () => {
    deleteStatus = 500;
    render(<ClaudeConnectionsCard serverUrl="https://lms.test/api/mcp" />);
    const revoke = await screen.findByRole("button", { name: "Revoke" });
    await userEvent.click(revoke);
    await waitFor(() => expect(revoke).toBeEnabled());
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    vi.stubGlobal("confirm", () => false);
    await userEvent.click(revoke);
    expect(calls.filter((c) => c.startsWith("DELETE"))).toHaveLength(1);
  });

  it("with none, says where to connect; for an admin, asks about that person", async () => {
    connections = [];
    render(<ClaudeConnectionsCard serverUrl="https://lms.test/api/mcp" />);
    expect(await screen.findByText("https://lms.test/api/mcp")).toBeInTheDocument();
    cleanup();
    render(<ClaudeConnectionsCard serverUrl="https://lms.test/api/mcp" userId="u 1" admin />);
    expect(await screen.findByText("No Claude connections.")).toBeInTheDocument();
    expect(screen.queryByText("https://lms.test/api/mcp")).not.toBeInTheDocument();
    expect(calls.at(-1)).toBe("GET /api/mcp/connections?userId=u%201");
  });
});
