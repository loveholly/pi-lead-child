import { expect, it, vi } from "vitest";
import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { request } from "node:https";
import { createServer } from "node:net";
import { once } from "node:events";
import WebSocket from "ws";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb } from "@pi-lead-child/store";
import { startPairedServer } from "../src/paired-server.js";
import { createControlPlaneService } from "../src/control-plane.js";

it("issues a phone certificate only after approval, survives restart and revokes live sockets", async () => {
  const data = tempDir("plc-phone-");
  const db = openDb(join(data, "plc.db"));
  const runtime = () => ({ model: "stub/model", sessionId: "stub", busy: false, runningItemIds: [], aish: null });
  const shell = "a".repeat(64);
  const start = () =>
    startPairedServer(
      {
        db,
        controlPlane: createControlPlaneService(db, { runtime }),
        hello: runtime,
        chat: () => "started",
        addClient: () => () => {},
        log: () => {},
      },
      { host: "127.0.0.1", port: 0, sshShellKey: shell, webRoot: data, phoneDataDir: data },
    );
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const port = (free.address() as { port: number }).port;
  free.close();
  await once(free, "close");
  const endpoint = "https://127.0.0.1:" + port;
  let server = await start();
  const admin = async (body: object, key = shell) => {
    const origin = "http://127.0.0.1:" + server.port;
    return fetch(origin + "/v1/local/phones", {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-bytezard-shell-pairing": key },
      body: JSON.stringify(body),
    });
  };
  try {
    expect((await admin({ op: "invite", endpoint }, "wrong")).status).toBe(403);
    const res = await admin({ op: "invite", endpoint, name: "Demo" });
    expect(res.status).toBe(200);
    const { id, uri } = await res.json();
    expect(statSync(join(data, "phone-access", "authority.json")).mode & 0o777).toBe(0o600);
    const ca = JSON.parse(readFileSync(join(data, "phone-access", "authority.json"), "utf8")).ca;
    expect(new URL(uri).searchParams.get("pin")).toBe(
      new X509Certificate(ca).fingerprint256.replaceAll(":", "").toLowerCase(),
    );
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const key = privateKey.export({ type: "pkcs8", format: "pem" });
    const secret = new URL(uri).searchParams.get("secret");
    const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const proof = sign("sha256", Buffer.from(["plc-device-v1", id, secret, pub].join("\n")), privateKey).toString(
      "base64",
    );
    const claim = { id, secret, pub, proof };
    const call = (path: string, body?: object, cert?: string, token?: string) =>
      new Promise<{ status: number; value: any }>((resolve, reject) => {
        const req = request(
          endpoint + path,
          {
            ca,
            key,
            cert,
            agent: false,
            method: body ? "POST" : "GET",
            headers: { "content-type": "application/json", authorization: "Bearer " + token },
          },
          (r) => {
            let data = "";
            r.on("data", (s) => (data += s)).on("end", () =>
              resolve({ status: r.statusCode!, value: data ? JSON.parse(data) : null }),
            );
          },
        );
        req.on("error", reject);
        req.end(body ? JSON.stringify(body) : undefined);
      });
    const status = async () => (await admin({ op: "status" })).json();
    expect((await status()).pending.qr.rows.length).toBeGreaterThan(0);
    const enroll = "/v1/mobile/enroll";
    expect((await call(enroll, { ...claim, proof: "bad" })).status).toBe(403);
    const pending = await call(enroll, claim);
    expect(pending.status).toBe(202);
    expect(pending.value.cert).toBeUndefined();
    expect((await status()).pending.qr).toBeUndefined();
    expect((await admin({ op: "approve", id, code: "000000" })).status).not.toBe(200);
    expect((await admin({ op: "approve", id, code: pending.value.code })).status).toBe(200);
    const {
      value: { cert, token, binding },
    } = await call(enroll, claim);
    expect(new X509Certificate(cert).checkPrivateKey(privateKey)).toBe(true);
    expect(binding.scopes).toContain("approvals:respond");
    expect(binding.scopes).not.toContain("admin");
    expect((await call(enroll, claim)).status).toBe(403);
    const me = "/v1/paired/me";
    expect((await call(me, undefined, undefined, token)).status).toBe(401);
    expect((await call(me, undefined, cert, "wrong")).status).toBe(401);
    expect((await status()).devices[0]).toMatchObject({ id: binding.id, seen: null });
    expect((await call("/v1/local/phones", {}, cert, token)).status).toBe(403);
    expect(
      (await fetch("http://127.0.0.1:" + server.port + me, { headers: { authorization: "Bearer " + token } }))
        .status,
    ).toBe(401);
    await server.close();
    server = await start();
    expect((await call(me, undefined, cert, token)).value.binding.id).toBe(binding.id);
    expect((await status()).devices[0]).toMatchObject({ id: binding.id, seen: expect.any(String) });
    const renew = "/v1/mobile/renew";
    expect((await call(renew, {}, cert, token)).value.cert).toBeUndefined();
    const later = Date.now() + 61 * 86_400_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      const renewed = new X509Certificate((await call(renew, {}, cert, token)).value.cert);
      expect(renewed.checkPrivateKey(privateKey)).toBe(true);
      expect(Date.parse(renewed.validTo)).toBeGreaterThan(Date.parse(new X509Certificate(cert).validTo));
    } finally {
      clock.mockRestore();
    }
    const downgradeTicket = (await call("/v1/paired/ws-ticket", {}, cert, token)).value.ws_ticket;
    const plain = new WebSocket(
      "ws://127.0.0.1:" + server.port + "/v1/paired/events?protocol=2&ticket=" + downgradeTicket,
    );
    const [refused] = await once(plain, "error");
    expect(refused.message).toMatch(/401/);
    const ticket = (await call("/v1/paired/ws-ticket", {}, cert, token)).value.ws_ticket;
    const ws = new WebSocket(
      endpoint.replace("https:", "wss:") + "/v1/paired/events?protocol=2&ticket=" + ticket,
      { ca, cert, key },
    );
    await once(ws, "open");
    const closed = once(ws, "close");
    expect((await admin({ op: "revoke", bindingId: binding.id })).status).toBe(200);
    await closed;
    expect((await call(me, undefined, cert, token)).status).toBe(401);
    const fresh = await (await admin({ op: "invite", endpoint, name: "Next" })).json();
    expect((await admin({ op: "cancel", id: fresh.id })).status).toBe(200);
    expect((await status()).pending).toBeUndefined();
    expect((await call(enroll, claim)).status).toBe(403);
    expect((await admin({ op: "disable" })).status).toBe(200);
    await server.close();
    server = await start();
    expect((await (await admin({ op: "status" })).json()).enabled).toBe(false);
    await expect(call(me, undefined, cert, token)).rejects.toThrow();
  } finally {
    await server.close();
    db.close();
  }
}, 25000);
