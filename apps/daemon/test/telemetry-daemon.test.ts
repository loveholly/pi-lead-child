// Local telemetry through the real daemon (docs/telemetry-design.md section 9, step 2): a user's message starts a Lead
// turn; the session events of that turn become a trace in <data dir>/telemetry/. The Lead session is a stub that emits
// pi 1.9.1's event shapes. Checked here:
//   - one OTLP JSON line per turn, in a file named by the local date, the root plc.lead.turn with the turn's origin;
//   - a pi.ai.request span per assistant message (model, tokens, response.id) and a plc.tool span per tool call;
//   - neither the user's words, the reply, the tool arguments nor the tool result reach the file;
//   - with the switch off nothing is written.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeTraceLine } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { DEFAULT_TELEMETRY_SETTINGS } from "@pi-lead-child/protocol";
import { createPairing, openDb, redeemPairing, writeTelemetrySettings, type Db } from "@pi-lead-child/store";
import { startDaemon } from "../src/server.js";

let dir: string;
let dbPath: string;
let db: Db;
let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;

beforeEach(() => {
  dir = tempDir("plc-telemetry-daemon-");
  dbPath = join(dir, "plc.db");
  db = openDb(dbPath);
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  db.close();
});

const SECRET = "PRIVATE-WORDS-7f3a";

// A Lead that calls one tool and answers.
function toolUsingLead() {
  const listeners: Array<(event: any) => void> = [];
  const emit = (event: unknown) => { for (const listener of listeners) listener(event); };
  const factory = async () => ({
    modelName: "stub/model",
    session: {
      sessionId: "stub-session",
      subscribe(listener: (event: any) => void) { listeners.push(listener); return () => {}; },
      async prompt() {
        const started = Date.now();
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: SECRET } });
        emit({
          type: "message_end", message: {
            role: "assistant", stopReason: "toolUse", provider: "stub", api: "stub-api", model: "model-a", responseId: "resp_42",
            timestamp: started, durationMs: 120, content: [{ type: "text", text: SECRET }],
            usage: { input: 30, output: 7, cacheRead: 900, cacheWrite: 0, cost: { total: 0.003 } },
          },
        });
        emit({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: { path: SECRET } });
        emit({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: SECRET }, isError: false, durationMs: 15 });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "OK" } });
        emit({
          type: "message_end", message: {
            role: "assistant", stopReason: "stop", provider: "stub", api: "stub-api", model: "model-a", responseId: "resp_43",
            timestamp: Date.now(), durationMs: 80, content: [{ type: "text", text: "OK" }],
            usage: { input: 5, output: 2, cacheRead: 950, cacheWrite: 0, cost: { total: 0.001 } },
          },
        });
      },
      async steer() {},
      async followUp() {},
      dispose() {},
    },
  });
  return { factory };
}

async function sendAsUser(message: string): Promise<void> {
  const issued = redeemPairing(db, createPairing(db, { name: "app", kind: "companion", scopes: ["chat", "tickets:view"] }).code);
  const response = await fetch(`http://127.0.0.1:${daemon!.pairedPort}/v1/chat/send`, {
    method: "POST",
    headers: { authorization: `Bearer ${issued.accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ id: "cmd-1", message }),
  });
  expect(response.status).toBeLessThan(300);
}

const telemetryFiles = () => {
  try {
    return readdirSync(join(dir, "telemetry")).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
};

describe("a Lead turn in the local telemetry", () => {
  it("writes the turn as one OTLP line with its model and tool calls, and no text", async () => {
    writeTelemetrySettings(db, { ...DEFAULT_TELEMETRY_SETTINGS, sampleRate: { leadTurn: 100, executorRun: 10, reviewerRun: 10 } });
    daemon = await startDaemon({ dataDir: dir, dbPath, sessionFactory: toolUsingLead().factory as never, log: () => {} });
    await sendAsUser(`please look at ${SECRET}`);
    await vi.waitFor(() => expect(telemetryFiles()).toHaveLength(1), { timeout: 10_000 });

    const [file] = telemetryFiles();
    expect(file).toMatch(/^spans-\d{4}-\d{2}-\d{2}\.jsonl$/);
    const text = readFileSync(join(dir, "telemetry", file!), "utf8");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("please look");
    const lines = text.trim().split("\n").map((line) => decodeTraceLine(line)!);
    const turn = lines.find((line) => line.spans[0]!.name === "plc.lead.turn" && line.spans.some((span) => span.name === "plc.tool"))!;
    expect(turn.resource).toMatchObject({ "service.name": "plc-daemon", "plc.sample.reason": "head", "plc.sample.rate": 1 });
    expect(turn.spans[0]!.attributes).toMatchObject({ "plc.turn.origin": "user", "plc.turn.outcome": "answered" });
    const calls = turn.spans.filter((span) => span.name === "pi.ai.request");
    expect(calls.map((span) => [span.attributes.model, span.attributes["usage.input"], span.attributes["usage.cache_read"], span.attributes["response.id"]]))
      .toEqual([["model-a", 30, 900, "resp_42"], ["model-a", 5, 950, "resp_43"]]);
    expect(turn.spans.find((span) => span.name === "plc.tool")!.attributes).toEqual({
      "plc.tool.name": "read", "plc.tool.is_error": false, "plc.timing": "measured",
    });
  });

  it("writes nothing when the switch is off", async () => {
    writeTelemetrySettings(db, { ...DEFAULT_TELEMETRY_SETTINGS, enabled: false, sampleRate: { leadTurn: 100, executorRun: 100, reviewerRun: 100 } });
    daemon = await startDaemon({ dataDir: dir, dbPath, sessionFactory: toolUsingLead().factory as never, log: () => {} });
    await sendAsUser("hello");
    await vi.waitFor(() => expect(
      (db.prepare("SELECT COUNT(*) AS n FROM channel_turns WHERE state = 'completed'").get() as { n: number }).n,
    ).toBeGreaterThan(0), { timeout: 10_000 });
    await daemon.close();
    daemon = null;
    expect(telemetryFiles()).toEqual([]);
  });
});
