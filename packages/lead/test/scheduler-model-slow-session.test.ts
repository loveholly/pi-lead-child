// 模型回复慢（lead-scheduler spec D7、D11，P3 的 S8c）：真实的 createLeadSession，模型接到本机的 OpenAI 兼容桩上。
// 桩回了响应头以后过很久才给第一段输出。核对：过了阈值记一条 stage.slow stage=B（不算卡死），通知界面「模型回复慢」，
// 有了第一段输出以后撤掉；这一步不被中止，回答照常到。
// #594：桩回了 200 以后一个字都不回（2026-11-28 夜里 DarkWake 期间的样子）。核对：醒着等过首字门槛，调度器以 stage_timeout
// 中止这一步，不走红线。
import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb } from "@pi-lead-child/store";
import { createLeadSession } from "../src/session.js";
import { LeadSchedulerRuntime } from "../src/scheduler/runtime.js";

let server: Server | null = null;
afterEach(async () => {
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
  server = null;
  vi.unstubAllEnvs();
});

// delayMs 为 null 时：回了响应头以后再也不写。
async function slowFirstToken(delayMs: number | null): Promise<string> {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
      const chunk = (value: object) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", ...value })}\n\n`);
      if (delayMs === null) return;
      setTimeout(() => {
        chunk({ choices: [{ index: 0, delta: { role: "assistant", content: "终于想好了。" }, finish_reason: null }] });
        chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        res.end("data: [DONE]\n\n");
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}/v1`;
}

describe("a slow model in a real Lead session (D7, S8c)", () => {
  it("logs the slow stage, shows it, clears it at the first output, and does not stop the step", async () => {
    vi.stubEnv("PLC_LEAD_MODEL_SLOW_MS", "300");
    const baseUrl = await slowFirstToken(1_200);
    const dataDir = tempDir("plc-lead-model-slow-");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      lead: {
        providers: { stub: { api: "openai-completions", baseUrl, apiKey: { value: "test" }, discover: false, models: [{ id: "m", contextWindow: 64_000, maxTokens: 2_000 }] } },
        models: ["stub/m"],
      },
    }));
    const db = openDb(join(dataDir, "plc.db"));
    const logs: string[] = [];
    const statuses: Array<string | null> = [];
    const lead = await createLeadSession({
      dataDir, dbPath: join(dataDir, "plc.db"), db, schedulerLog: (line) => logs.push(line),
      schedulerHooks: { stepStatus: (status) => statuses.push(status?.kind ?? null) },
    });
    const session = lead.session as unknown as { prompt(text: string): Promise<void>; subscribe(listener: (event: any) => void): () => void; dispose(): void };
    const ends: string[] = [];
    session.subscribe((event) => { if (event.type === "message_end" && event.message?.role === "assistant") ends.push(event.message.stopReason); });
    try {
      await session.prompt("想一想再回答");
      expect(ends).toEqual(["stop"]);
      expect(statuses).toEqual(["model_slow", null]);
      const slow = logs.find((line) => line.startsWith("[sched] stage.slow stage=B"))!;
      expect(slow).toContain("model_slow=true stall=false");
      expect(slow).toContain("thresholdMs=300");
      expect(logs.some((line) => line.startsWith("[sched] stage.over stage=B"))).toBe(true);
      expect(logs.some((line) => line.includes("abort"))).toBe(false);
    } finally {
      session.dispose();
      db.close();
    }
  }, 60_000);
});

describe("a model that sends 200 and then nothing, in a real Lead session (#594)", () => {
  it("stops the step with stage_timeout after the first-output threshold, without the red line", async () => {
    vi.stubEnv("PLC_LEAD_MODEL_SLOW_MS", "200");
    vi.stubEnv("PLC_LEAD_FIRST_OUTPUT_TIMEOUT_MS", "600");
    const baseUrl = await slowFirstToken(null);
    const dataDir = tempDir("plc-lead-model-silent-");
    writeFileSync(join(dataDir, "config.json"), JSON.stringify({
      lead: {
        providers: { stub: { api: "openai-completions", baseUrl, apiKey: { value: "test" }, discover: false, models: [{ id: "m", contextWindow: 64_000, maxTokens: 2_000 }] } },
        models: ["stub/m"],
      },
    }));
    const db = openDb(join(dataDir, "plc.db"));
    const logs: string[] = [];
    let stop: () => unknown = () => {};
    const sched = new LeadSchedulerRuntime({ log: (line) => logs.push(line), stopExecution: () => stop(), clockGap: { expectedMs: 3_000 } });
    const lead = await createLeadSession({
      dataDir, dbPath: join(dataDir, "plc.db"), db, schedulerLog: (line) => logs.push(line), scheduler: sched,
    });
    const session = lead.session as unknown as { prompt(text: string): Promise<void>; abort(): Promise<void>; subscribe(listener: (event: any) => void): () => void; dispose(): void };
    stop = () => session.abort();
    const ends: string[] = [];
    session.subscribe((event) => { if (event.type === "message_end" && event.message?.role === "assistant") ends.push(event.message.stopReason); });
    sched.openUnit({ source: "system", lane: 2, origin: "system:blocker", turnId: null });
    sched.dispatch({ type: "unit.begin" });
    try {
      const started = Date.now();
      await session.prompt("这条请求的模型会一直不出字");
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(ends).toEqual(["aborted"]);
      expect(sched.unit?.aborts).toEqual([expect.objectContaining({ kind: "stage_timeout", stage: "B2" })]);
      expect(sched.unit?.redLine).toBeNull();
      expect(logs.some((line) => /^\[sched\] stage\.timeout stage=B2 .*thresholdMs=600$/u.test(line))).toBe(true);
      expect(logs.some((line) => /^\[sched\] abort .*reason=stage_timeout:B2/u.test(line))).toBe(true);
    } finally {
      session.dispose();
      db.close();
    }
  }, 60_000);
});
