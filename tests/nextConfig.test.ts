// @vitest-environment node
import { describe, it, expect } from "vitest";
import { existsSync } from "node:fs";
import { OPTIMIZED_IMAGE_HOSTS } from "@/lib/images/hosts";

/**
 * next.config is plain JavaScript (Hostinger's build host falls back to
 * Next's WebAssembly compiler, which cannot load a TypeScript config — see
 * docs/sops/deploying.md). It carries the image-host list as a literal.
 */
describe("next.config.mjs", () => {
  it("is the only Next config (no next.config.ts to fail on Hostinger)", () => {
    expect(existsSync("next.config.mjs")).toBe(true);
    expect(existsSync("next.config.ts")).toBe(false);
  });

  it("allows exactly the image hosts lib/images/hosts.ts lists", async () => {
    const { default: config } = await import("../next.config.mjs");
    const hosts = (config.images?.remotePatterns ?? []).map((p: { hostname: string }) => p.hostname);
    expect(hosts).toEqual([...OPTIMIZED_IMAGE_HOSTS]);
  });

  it("the page that connects Claude can't be shown inside another page", async () => {
    const { default: config } = await import("../next.config.mjs");
    const rule = (await config.headers!()).find((r: { source: string }) => r.source === "/mcp/connect");
    expect(rule?.headers).toEqual([
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      { key: "X-Frame-Options", value: "DENY" },
    ]);
  });

  it("keeps the settings the app relies on", async () => {
    const { default: config } = await import("../next.config.mjs");
    expect(config.experimental).toMatchObject({ proxyClientMaxBodySize: "64mb", staleTimes: { dynamic: 300, static: 300 }, cpus: 4 });
    expect(config.images).toMatchObject({ formats: ["image/webp"], qualities: [70, 75] });
  });
});
