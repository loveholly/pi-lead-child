import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createPairing, openDb } from "@pi-lead-child/store";
import { discoverHost } from "@pi-lead-child/client";
import { createControlPlaneService, startPairedServer } from "@pi-lead-child/gateway";

it("preserves v2 shapes, discovers the protocol and binds identity to durable state", async () => {
  const path = join(tempDir("plc-hosts-"), "plc.db");
  async function boot() {
    const db = openDb(path);
    const runtime = () => ({ model: "stub", sessionId: "session", busy: false, runningItemIds: [], aish: null });
    const server = await startPairedServer({
      db, controlPlane: createControlPlaneService(db, { runtime }), hello: runtime,
      chat: () => "started", addClient: () => () => {}, log: () => {},
    }, { port: 0 });
    const url = "http://127.0.0.1:" + server.port;
    try {
      expect(await (await fetch(url + "/v1/health")).json()).toEqual({ ok: true, protocolVersion: 2 });
      expect(await discoverHost(url)).toMatchObject({ protocol: 2, legacy: false });
      expect((await fetch(url + "/v1/host")).status).toBe(401);
      const { code } = createPairing(db, { name: "phone", kind: "companion" });
      const result = await fetch(url + "/v1/paired/redeem", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pairing_code: code }),
      });
      const { access_token } = await result.json() as { access_token: string };
      const info = await fetch(url + "/v1/host", { headers: { authorization: "Bearer " + access_token } });
      expect(info.status).toBe(200);
      const host = await info.json() as { instanceId: string };
      expect(host.instanceId).toMatch(/^[a-f0-9-]{36}$/);
      return host.instanceId;
    } finally {
      await server.close();
      db.close();
    }
  }
  expect(await boot()).toBe(await boot());
});

it("only uses legacy health for a missing discovery route", async () => {
  const base = "https://host.example.com";
  const legacy = (status: number) => async (url: string) => url.endsWith("/health")
    ? Response.json({ ok: true, protocolVersion: 2 }) : new Response(null, { status });
  expect(await discoverHost(base, legacy(404))).toEqual({ protocol: 2, legacy: true });
  await expect(discoverHost(base, legacy(401))).rejects.toThrow();
  await expect(discoverHost(base, async () => Response.json({ protocols: [3] }))).rejects.toThrow("protocol");
  await expect(discoverHost(base, async () => Response.json({ protocols: ["2"] }))).rejects.toThrow();
});
