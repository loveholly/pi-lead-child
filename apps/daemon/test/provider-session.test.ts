import { it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { openDb, createLoopbackBinding, saveNote } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { startDaemon } from "../src/server.js";
import { fakePiLead } from "./fake-pi-session.js";

it("leaves chat on the local daemon through pairing, restart and loss of a memory provider", async () => {
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const endpoint = "https://127.0.0.1:" + (free.address() as AddressInfo).port;
  free.close();
  await once(free, "close");
  const local = tempDir("plc-work-"),
    remote = tempDir("plc-home-");
  const work = openDb(join(local, "plc.db")),
    home = openDb(join(remote, "plc.db"));
  const { accessToken } = createLoopbackBinding(work, { name: "Desktop" });
  saveNote(home, { title: "Cooking", content: "Saffron rice", tags: [] });
  const start = async (dataDir: string) => {
    let recall!: (query: string) => Promise<{ notes: { content: string }[]; failed: boolean }>;
    const session = fakePiLead(() => ({ say: "Local reply" }));
    const daemon = await startDaemon({
      dataDir,
      dbPath: join(dataDir, "plc.db"),
      gatewayPort: 0,
      webRoot: dataDir,
      sessionFactory: (async (args: any) => {
        recall = args.providerRecall;
        return session.factory(args);
      }) as never,
      notifyDesktop: () => {},
      log: () => {},
    });
    const origin = "http://127.0.0.1:" + daemon.pairedPort;
    const call = async (path: string, body: object) => {
      const res = await fetch(origin + "/v1/" + path, {
        method: "POST",
        headers: {
          origin,
          ...(dataDir === local ? { authorization: "Bearer " + accessToken } : {}),
          "content-type": "application/json",
          "x-bytezard-shell-pairing": readFileSync(join(dataDir, "shell-pairing.key"), "utf8").trim(),
        },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
      return res.json();
    };
    return { call, recall, close: daemon.close };
  };
  let provider: Awaited<ReturnType<typeof start>> | undefined, primary: typeof provider;
  try {
    primary = await start(local);
    provider = await start(remote);
    const grants = ["memory:read"];
    const { id, uri } = await provider.call("local/phones", { op: "invite", name: "Office", endpoint, grants });
    const { code } = await primary.call("local/providers", { op: "pair", uri, name: "Library", grants });
    await provider.call("local/phones", { op: "approve", code, id });
    const { providers } = await primary.call("local/providers", { op: "finish", code });
    expect((await primary.recall("saffron")).notes).toEqual([]);
    await primary.call("local/providers", { op: "configure", id: providers[0].id, mode: "auto" });
    await primary.close();
    primary = undefined;
    primary = await start(local);
    expect((await primary.recall("saffron")).notes[0].content).toBe("Saffron rice");
    expect(work.prepare("SELECT 1 FROM notes WHERE content='Saffron rice'").get()).toBeUndefined();
    const first = await primary.call("chat/send", { id: "before", message: "Private agenda" });
    const state = work.prepare("SELECT state FROM channel_turns WHERE id=?").pluck();
    await vi.waitFor(() => expect(state.get(first.turnId)).toBe("completed"));
    expect(home.prepare("SELECT 1 FROM channel_turns WHERE user_text='Private agenda'").get()).toBeUndefined();
    await provider.close();
    provider = undefined;
    expect((await primary.recall("saffron")).failed).toBe(true);
    const next = await primary.call("chat/send", { id: "after", message: "Local followup" });
    await vi.waitFor(() => expect(state.get(next.turnId)).toBe("completed"));
  } finally {
    await provider?.close();
    await primary?.close();
    work.close();
    home.close();
  }
}, 30000);
