import { join } from "node:path";
import { mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { it, expect } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { serveInstalledClient } from "../src/client-only.js";

it("serves the installed host screen but never a local daemon or a file outside the UI", async () => {
  const root = tempDir("plc-ui-");
  const web = join(root, "web");
  mkdirSync(join(web, "settings"), { recursive: true });
  writeFileSync(join(web, "settings/hosts.html"), "settings");
  mkdirSync(join(web, "ticket"));
  writeFileSync(join(web, "ticket/[id].html"), "ticket");
  writeFileSync(join(root, "private.json"), "hidden");
  symlinkSync(join(root, "private.json"), join(web, "escape.json"));
  const client = await serveInstalledClient(web, 0);
  try {
    expect(await (await fetch(client.origin + "/settings/hosts")).text()).toBe("settings");
    expect(await (await fetch(client.origin + "/ticket/42")).text()).toBe("ticket");
    expect((await fetch(client.origin + "/ticket/not-an-id")).status).toBe(404);
    expect((await fetch(client.origin + "/escape.json")).status).toBe(404);
    expect((await fetch(client.origin + "/v1/health")).status).toBe(404);
    expect((await fetch(client.origin + "/v1/paired/loopback", { method: "POST" })).status).toBe(404);
  } finally { client.close(); }
});

it("forwards Gateway requests over a private socket while keeping documents local", async () => {
  const { createServer } = await import("node:http");
  const { once } = await import("node:events");
  const root = tempDir("plc-link-");
  const socket = join(root, "gateway");
  const web = join(root, "web");
  mkdirSync(join(web, "settings"), { recursive: true });
  writeFileSync(join(web, "settings/hosts.html"), "installed");
  const seen: string[] = [];
  const upstream = createServer((req, res) => {
    seen.push(req.url!);
    res.end("remote");
  });
  upstream.listen(socket);
  await once(upstream, "listening");
  const client = await serveInstalledClient(web, 0, socket);
  try {
    const response = await fetch(client.origin + "/v1/health");
    expect(await response.text()).toBe("remote");
    expect(response.headers.get("content-security-policy")).toContain("sandbox");
    expect(await (await fetch(client.origin + "/settings/hosts")).text()).toBe("installed");
    const { get } = await import("node:http");
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(client.origin + "/v1/health", {headers: {"sec-fetch-mode":"navigate"}}, res => {
        res.resume();
        resolve(res.statusCode);
      }).on("error",reject);
    });
    expect(status).toBe(404);
    expect(seen).toEqual(["/v1/health"]);
  } finally { client.close(); upstream.close(); }
});
