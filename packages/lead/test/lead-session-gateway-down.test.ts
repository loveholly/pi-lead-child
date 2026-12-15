// Regression (2026-12-15), end to end: a real createLeadSession while the model gateway is not running yet.
// After a restart of the Mac the local gateway (magpie on 127.0.0.1:3425) had not started. Its provider has
// discover:true and no models in config.json. Listing the models failed with "fetch failed", createLeadSession threw,
// and the daemon exited at every start (the supervisor gave up: "daemon pid … exited before it answered status").
// Now the session starts with the chosen model, and the first request after the gateway comes up gets an answer.
import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb } from "@pi-lead-child/store";
import { createLeadSession } from "../src/session.js";

let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
});

/** A port with nothing listening on it: listen, read the port, close. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

/** The gateway comes up on that port: an OpenAI-compatible stub that answers every chat request. */
async function gatewayUp(port: number): Promise<{ requests: string[] }> {
  const requests: string[] = [];
  server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (value: object) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", ...value })}\n\n`);
      chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "back" }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
  return { requests };
}

type TestSession = {
  model: { provider: string; id: string } | undefined;
  prompt(text: string): Promise<void>;
  dispose(): void;
};

describe("Lead when the model gateway is down at start", () => {
  it("starts with the chosen model, and answers once the gateway is up", async () => {
    const port = await freePort();
    const dataDir = tempDir("plc-lead-gateway-down-");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      lead: {
        providers: {
          gateway: { api: "openai-completions", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: { value: "test" }, discover: true },
        },
        models: ["gateway/m"],
      },
    }));
    const db = openDb(join(dataDir, "plc.db"));
    const lead = await createLeadSession({ dataDir, dbPath: join(dataDir, "plc.db"), db });
    const session = lead.session as unknown as TestSession;
    try {
      expect(session.model).toMatchObject({ provider: "gateway", id: "m" });
      const gateway = await gatewayUp(port);
      await session.prompt("hello");
      expect(gateway.requests).toContain("POST /v1/chat/completions");
    } finally {
      session.dispose();
      db.close();
    }
  });
});
