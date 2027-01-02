import { describe, expect, it, vi } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@pi-lead-child/core/testing";
import { ProviderRegistry } from "../src/provider-registry.js";
import { rpc } from "../src/provider-client.js";
vi.mock("../src/provider-client.js", () => ({ rpc: vi.fn() }));

describe("multi-Gateway recall", () => {
  it("isolates manual and offline hosts, interleaves ranks and never sends history", async () => {
    const root = tempDir("plc-providers-");
    mkdirSync(join(root, "gateway-providers"));
    const peers = ["A", "B", "Offline", "Manual"].map((name, index) => ({
      name,
      identity: { endpoint: "https://" + name.toLowerCase() + ".example.com:47443" },
      id: String(index).repeat(32),
      grants: ["memory:read"],
      catalog: [],
      mode: index === 3 ? "manual" : "auto",
      models: false,
    }));
    writeFileSync(join(root, "gateway-providers", "credentials.json"), JSON.stringify(peers));
    vi.mocked(rpc).mockImplementation(async (host, path, body) => {
      expect(path).toBe("/v1/memory/notes/search");
      expect(body).toEqual({ query: "review" });
      const idx = peers.findIndex((p) => p.identity.endpoint === host.endpoint);
      if (idx === 2) throw Error("offline");
      return {
        notes: [
          { title: "Hit", content: peers[idx].name },
          { title: "Dup", content: "same" },
        ],
      };
    });
    const registry = new ProviderRegistry(root);
    const result = await registry.recall("review");
    expect(result.notes.map((n) => n.content)).toEqual(["A", "B", "same"]);
    expect(result.failed).toBe(true);
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(registry.list()[2].online).toBe(false);
    expect(registry.list()[3].online).toBeUndefined();
  });
});
