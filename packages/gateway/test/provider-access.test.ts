import { expect, it, vi } from "vitest";
import { ModelService } from "@pi-lead-child/model-service";
import { createServer as httpServer } from "node:http";
import { ProviderRegistry } from "../src/provider-registry.js";
import { rpc } from "../src/provider-client.js";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb } from "@pi-lead-child/store";
import { startPairedServer } from "../src/paired-server.js";
import { createControlPlaneService } from "../src/control-plane.js";

it("pairs a capability provider without a session, persists, routes only authorized searches and survives revocation", async () => {
  const data = tempDir("plc-phone-");
  const db = openDb(join(data, "plc.db"));
  const runtime = () => ({ model: "stub/model", sessionId: "stub", busy: false, runningItemIds: [], aish: null });
  const shell = "a".repeat(64);
  const start = () =>
    startPairedServer(
      {
        db,
        notesMemory: {
          search: vi.fn(async (query: string) => ({
            backend: "fts",
            notes: [{ kind: "note", title: "Note", content: query }],
          })),
          save: () => 1,
        } as any,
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
  const server = await start();
  const admin = async (body: object, key = shell) => {
    const origin = "http://127.0.0.1:" + server.port;
    return fetch(origin + "/v1/local/phones", {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-bytezard-shell-pairing": key },
      body: JSON.stringify(body),
    });
  };
  try {
    const invite = await admin({ op: "invite", endpoint, name: "Work", grants: ["memory:read"] });
    expect(invite.status).toBe(200);
    const { id, uri } = await invite.json();

    const root = tempDir("plc-client-");
    const registry = new ProviderRegistry(root);
    const { code } = await registry.manage({ op: "pair", uri, name: "Personal", grants: ["memory:read"] });
    expect(code).toMatch(/^\d{6}$/);
    expect((await admin({ op: "approve", id, code })).ok).toBe(true);
    await registry.manage({ op: "finish", code });
    const client = new ProviderRegistry(root);
    const [peer] = client.list();
    expect(peer.mode).toBe("manual");
    expect(JSON.stringify(peer)).not.toMatch(/PRIVATE|token|secret/);
    expect((await client.recall("private")).notes).toEqual([]);
    const key = peer.id;
    const file = join(root, "gateway-providers", "credentials.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const [{ identity }] = JSON.parse(readFileSync(file, "utf8"));
    for (const path of ["/v1/provider/models", "/v1/host", "/v1/paired/ws-ticket", "/v1/memory/notes/append"]) {
      await expect(
        rpc(identity, path, path.includes("ticket") || path.includes("append") ? {} : undefined),
      ).rejects.toThrow();
    }
    await expect(client.manage({ op: "configure", id: key, models: true })).rejects.toThrow();
    await expect(
      client.manage({ op: "append", id: key, title: "test", content: "test", confirmed: true }),
    ).rejects.toThrow();
    await client.manage({ op: "configure", id: key, mode: "ask" });
    expect((await client.recall("draft")).pending).toBe(true);
    await expect(client.manage({ op: "approve", id: key, query: "changed" })).rejects.toThrow();
    await client.manage({ op: "approve", id: key, query: "draft" });
    expect((await client.recall("draft")).notes[0].content).toBe("draft");
    expect((await client.recall("draft")).pending).toBe(true);
    await client.manage({ op: "configure", id: key, mode: "auto" });
    const restored = new ProviderRegistry(root);
    expect((await restored.recall("example")).notes[0].content).toBe("example");
    const binding = (await admin({ op: "status" }).then((r) => r.json())).devices[0];
    expect((await admin({ op: "revoke", bindingId: binding.id })).ok).toBe(true);
    expect((await restored.recall("example")).notes).toEqual([]);
    await restored.manage({ op: "remove", id: key });
    expect(new ProviderRegistry(root).list()).toEqual([]);
  } finally {
    await server.close();
    db.close();
  }
}, 20000);

it("keeps the model key upstream and routes only explicitly enabled models across two Gateways", async () => {
  const received: string[] = [];
  const upstream = httpServer((req, res) => {
    received.push(req.headers.authorization ?? "");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: done\n\n");
  }).listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const source = tempDir("plc-share-"),
    client = tempDir("plc-consume-");
  const a = openDb(join(source, "plc.db")),
    b = openDb(join(client, "plc.db"));
  const providers = new ProviderRegistry(client);
  const shell = "b".repeat(64);
  const runtime = () => ({
    model: "example/small",
    sessionId: "stub",
    busy: false,
    runningItemIds: [],
    aish: null,
  });
  const base = (db: typeof a) => ({
    db,
    hello: runtime,
    controlPlane: createControlPlaneService(db, { runtime }),
    chat: () => "started" as const,
    addClient: () => () => {},
    log: () => {},
  });
  const settings = { host: "127.0.0.1", port: 0, sshShellKey: shell };
  const origin = (s: { port: number }) => "http://127.0.0.1:" + s.port;
  const shared = await startPairedServer(
    {
      ...base(a),
      uiActionServices: {
        leadModels: {
          catalog: async () => ({
            models: [{ provider: "example", id: "small", model: "example/small", image: false }],
          }),
        } as any,
      },
    },
    {
      ...settings,
      webRoot: source,
      phoneDataDir: source,
      workerModels: new ModelService((spec) =>
        spec === "example/small"
          ? {
              api: "openai-completions",
              baseUrl: origin(upstream.address() as { port: number }),
              model: "small",
              apiKey: "test-upstream-key",
            }
          : undefined,
      ),
    },
  );
  const local = await startPairedServer(base(b), { ...settings, webRoot: client, providers });
  const run = async (body: object, remote = false, key = shell) => {
    const host = origin(remote ? shared : local);
    const result = await fetch(host + (remote ? "/v1/local/phones" : "/v1/local/providers"), {
      method: "POST",
      headers: { origin: host, "content-type": "application/json", "x-bytezard-shell-pairing": key },
      body: JSON.stringify(body),
    });
    if (!result.ok) throw Error(String(result.status));
    return result.json();
  };
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const endpoint = "https://127.0.0.1:" + (free.address() as { port: number }).port;
  free.close();
  await once(free, "close");
  try {
    await expect(run({ op: "status" }, false, "wrong")).rejects.toThrow("403");
    const grants = ["models:use", "memory:append"];
    const { id, uri } = await run({ op: "invite", name: "Home", endpoint, grants }, true);
    const pair = { op: "pair", uri, name: "Remote", grants };
    await expect(run({ ...pair, uri: uri.replace(/pin=[a-f0-9]+/, "pin=" + "0".repeat(64)) })).rejects.toThrow(
      "400",
    );
    const { code } = await run(pair);
    await run({ op: "approve", id, code }, true);
    const result = await run({ op: "finish", code });
    const peer = result.providers[0];
    expect(peer.online).toBe(true);
    expect(providers.routes.options()).toEqual([]);
    await expect(run({ op: "append", id: peer.id, title: "Plan", content: "Lunch" })).rejects.toThrow("400");
    await run({ op: "append", id: peer.id, title: "Plan", content: "Lunch", confirmed: true });
    await expect(run({ op: "search", id: peer.id, query: "Lunch" })).rejects.toThrow("400");
    const enabled = await run({ op: "configure", id: peer.id, models: true });
    expect(JSON.stringify(enabled)).not.toContain("test-upstream-key");
    const [option] = providers.routes.options();
    const config = providers.routes.config(option.provider, local.port)!;
    const infer = (model: string, key = config.apiKey.value) =>
      fetch(config.baseUrl + "/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer " + key, "content-type": "application/json" },
        body: JSON.stringify({ model, stream: true }),
      });
    expect((await infer("small", "bad")).status).toBe(403);
    expect((await infer("other")).status).toBe(502);
    const answer = await infer("small");
    expect(await answer.text()).toBe("data: done\n\n");
    await run({ op: "configure", id: peer.id, models: false });
    expect((await infer("small")).status).toBe(502);
    expect(received).toEqual(["Bearer test-upstream-key"]);
  } finally {
    await local.close();
    await shared.close();
    a.close();
    b.close();
    upstream.close();
  }
}, 20000);
