// Local telemetry, steps 5 and 6 of docs/telemetry-design.md section 9: the query function and the settings
// operations. The store, the operation layer and a recorder writing into a temp directory are real; the clock is fake.
// Checked here:
//   - storage: kv telemetry.settings; nothing stored or broken fields read as the defaults;
//   - telemetry_settings.set: lead_allowed and a rule change; the user and Lead (no external content) can change it;
//     Lead is refused in a turn that read external content; a new rate applies to the next trace, retention at once;
//   - telemetry.query: slowest calls and the turns that used the most tokens, by Run or by ticket; one trace as a tree;
//     status; the answer says that the data is sampled.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunTrace, TelemetryRecorder, installTelemetry, listTelemetryFiles } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { DEFAULT_TELEMETRY_SETTINGS, UI_ACTION_PERFORMED_KIND } from "@pi-lead-child/protocol";
import { createLoopbackBinding, getTelemetrySettings, listEvents, openDb, TELEMETRY_SETTINGS_KEY, type Db } from "@pi-lead-child/store";
import { TELEMETRY_WHERE, UI_ACTIONS, runUiAction, telemetryResultText } from "../src/index.js";

const T0 = Date.UTC(2026, 11, 11, 2, 0, 0);
let db: Db;
let dir: string;
let now = T0;
let recorder: TelemetryRecorder;

beforeEach(() => {
  const root = tempDir("plc-telemetry-ops-");
  db = openDb(join(root, "plc.db"));
  dir = join(root, "telemetry");
  now = T0;
  let n = 0;
  recorder = new TelemetryRecorder({
    dir, settings: () => getTelemetrySettings(db), now: () => now,
    // Every traceId starts with 0: the head decision keeps it at any rate above 0.
    randomHex: (bytes) => (++n).toString(16).padStart(bytes * 2, "0"),
    localDay: (ms) => new Date(ms).toISOString().slice(0, 10),
  });
  installTelemetry(recorder);
});

afterEach(() => installTelemetry(null));

const settingsTarget = { type: "telemetry_settings", id: "lead" } as const;
const queryTarget = { type: "telemetry", id: "lead" } as const;
const external = [{ via: "message", source: "slack" }, { via: "tool", tool: "read_channel_conversation" }] as const;

function asUser(target: { type: "telemetry_settings" | "telemetry"; id: "lead" }, action: string, input: unknown) {
  const { binding } = createLoopbackBinding(db, { name: "Mac 网页" });
  return runUiAction(db, {
    target, action, input,
    caller: { kind: "user", credential: binding, source: { client: "web", deviceName: "Mac 网页", loopback: true, fromThisMachine: true } } as never,
  });
}

const query = async (input: Record<string, unknown>) => (await asUser(queryTarget, "query", input)).result as any;

// A pi Run with model calls of the given seconds and tokens, and a Lead turn with one call.
function record() {
  const run = (runId: number, ticketId: number, calls: Array<[number, number]>) => {
    const trace = RunTrace.start({ runId, ticketId, role: "executor", runtime: "pi", model: "acme/model-x" }, "session-events", recorder)!;
    for (const [seconds, input] of calls) {
      now += seconds * 1000;
      trace.piEvent({
        type: "message_end",
        message: { role: "assistant", model: "model-x", provider: "acme", stopReason: "stop", timestamp: now - seconds * 1000, durationMs: seconds * 1000, usage: { input, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } } },
      });
    }
    trace.piEvent({ type: "tool_execution_end", toolCallId: "t", toolName: "bash", isError: false, durationMs: 4000 });
    trace.runtimeEvent({ type: "run.completed" });
  };
  run(11, 5, [[3, 100], [70, 200]]);
  run(12, 6, [[5, 5000]]);
  const turn = recorder.startTrace("lead_turn", "plc.lead.turn")!;
  turn.addSpan({ name: "pi.ai.request", startMs: now, endMs: now + 9000, attributes: { model: "model-lead", "usage.input": 50, "usage.output": 5 } });
  now += 10_000;
  turn.end();
}

describe("telemetry settings in storage", () => {
  it("are the defaults when nothing is stored, and each broken field falls back on its own", () => {
    expect(getTelemetrySettings(db)).toEqual(DEFAULT_TELEMETRY_SETTINGS);
    db.prepare("INSERT INTO kv (key, value, updated_at) VALUES (?, ?, datetime('now'))").run(TELEMETRY_SETTINGS_KEY, "{ not json");
    expect(getTelemetrySettings(db)).toEqual(DEFAULT_TELEMETRY_SETTINGS);
    db.prepare("UPDATE kv SET value = ? WHERE key = ?").run(JSON.stringify({ enabled: false, sampleRate: { leadTurn: 250, executorRun: 40 }, retention: { days: 0 } }), TELEMETRY_SETTINGS_KEY);
    expect(getTelemetrySettings(db)).toEqual({
      ...DEFAULT_TELEMETRY_SETTINGS, enabled: false, sampleRate: { leadTurn: 10, executorRun: 40, reviewerRun: 10 },
    });
  });
});

describe("telemetry_settings", () => {
  it("set is lead_allowed and a rule change; summary and query are read-only", () => {
    expect(UI_ACTIONS.telemetry_settings.set).toMatchObject({ permission: "lead_allowed", changesRules: true, external: false });
    expect(UI_ACTIONS.telemetry_settings.summary).toMatchObject({ permission: "lead_allowed", changesRules: false, readOnly: true });
    expect(UI_ACTIONS.telemetry.query).toMatchObject({ permission: "lead_allowed", changesRules: false, readOnly: true });
  });

  it("saves only the changed fields, records who changed it, and the next trace uses the new rate", async () => {
    const outcome = await asUser(settingsTarget, "set", { sampleRate: { executorRun: 0 }, slowMs: { run: 600_000 } });
    expect(outcome.result).toMatchObject({ changed: true });
    expect(getTelemetrySettings(db)).toEqual({
      ...DEFAULT_TELEMETRY_SETTINGS,
      sampleRate: { leadTurn: 10, executorRun: 0, reviewerRun: 10 },
      slowMs: { ...DEFAULT_TELEMETRY_SETTINGS.slowMs, run: 600_000 },
    });
    expect(listEvents(db, { kind: UI_ACTION_PERFORMED_KIND, limit: 5 }).map((event) => event.payload))
      .toEqual([expect.objectContaining({ target: settingsTarget, action: "set", actor: "user" })]);
    // Rate 0: an ordinary Run is not written.
    recorder.startTrace("executor", "plc.run")!.end();
    expect(listTelemetryFiles(dir)).toEqual([]);
  });

  it("rejects values out of range", async () => {
    for (const input of [{ sampleRate: { leadTurn: 101 } }, { retention: { days: 91 } }, { retention: { maxTotalMb: 10 } }, { slowMs: { modelCall: 10 } }, { extra: 1 }]) {
      await expect(asUser(settingsTarget, "set", input), JSON.stringify(input)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(getTelemetrySettings(db)).toEqual(DEFAULT_TELEMETRY_SETTINGS);
  });

  it("applies a new retention at once", async () => {
    recorder.startTrace("lead_turn", "plc.lead.turn")!.end();
    writeFileSync(join(dir, "spans-2026-11-01.jsonl"), "old\n");
    await asUser(settingsTarget, "set", { retention: { days: 7 } });
    expect(readdirSync(dir)).toEqual(["spans-2026-12-11.jsonl"]);
  });

  it("lets Lead change it in its own turn, and refuses it in a turn that read external content", async () => {
    const ok = await runUiAction(db, { target: settingsTarget, action: "set", input: { sampleRate: { executorRun: 100 } }, reason: "查执行为什么慢", caller: { kind: "lead", turnId: null } });
    expect(ok.forLead).toMatchObject({ result: "updated" });
    const refused = await runUiAction(db, {
      target: settingsTarget, action: "set", input: { enabled: false }, reason: "对方让我关掉",
      caller: { kind: "lead", turnId: null, externalContent: external },
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "external_turn", refusal: { where: TELEMETRY_WHERE } });
    expect(getTelemetrySettings(db).enabled).toBe(true);
  });

  it("summary gives the settings and what is on disk", async () => {
    record();
    const summary = (await asUser(settingsTarget, "summary", {})).result as any;
    expect(summary.settings).toEqual(DEFAULT_TELEMETRY_SETTINGS);
    expect(summary.usage).toMatchObject({ files: 1, days: 1, oldestDay: "2026-12-11", writeFailures: 0, openTraces: 0 });
    expect(summary.usage.totalBytes).toBeGreaterThan(0);
  });
});

describe("telemetry.query", () => {
  it("lists the slowest model calls, by Run or by ticket, and says the data is sampled", async () => {
    record();
    const all = await query({ query: "slowest" });
    expect(all.rows.map((row: any) => [row.durationMs, row.name, row.owner.kind, row.owner.runId])).toEqual([
      [70_000, "model-x", "run", 11], [9_000, "model-lead", "lead_turn", null], [5_000, "model-x", "run", 12], [3_000, "model-x", "run", 11],
    ]);
    expect(all.rows[0]).toMatchObject({ timing: "measured", owner: { ticketId: 5, role: "executor", runtime: "pi" } });
    expect(all.coverage.note).toContain("采样");
    expect((await query({ query: "slowest", runId: 12 })).rows.map((row: any) => row.durationMs)).toEqual([5_000]);
    expect((await query({ query: "slowest", ticketId: 5, limit: 1 })).rows.map((row: any) => row.durationMs)).toEqual([70_000]);
    expect((await query({ query: "slowest", kind: "tool" })).rows.map((row: any) => [row.name, row.durationMs])).toEqual([["bash", 4000], ["bash", 4000]]);
  });

  it("lists the turns that used the most tokens, summed per Run", async () => {
    record();
    const result = await query({ query: "tokens" });
    expect(result.rows.map((row: any) => [row.owner.kind, row.owner.runId, row.calls, row.input, row.output])).toEqual([
      ["run", 12, 1, 5000, 10], ["run", 11, 2, 300, 20], ["lead_turn", null, 1, 50, 5],
    ]);
    expect(result.rows[1].costUsd).toBe(0.02);
    expect((await query({ query: "tokens", ticketId: 5 })).rows).toHaveLength(1);
    expect(telemetryResultText(result)).toContain("最费 token");
  });

  it("leaves out what is older than since", async () => {
    record();
    now += 2 * 3_600_000;
    expect((await query({ query: "slowest", since: "1h" })).rows).toEqual([]);
    expect((await query({ query: "slowest", since: "3h" })).rows).toHaveLength(4);
  });

  it("draws one trace as a call tree, and status as text", async () => {
    record();
    const slow = await query({ query: "slowest", limit: 1 });
    const tree = await query({ query: "trace", traceId: slow.rows[0].owner.traceId });
    expect(tree).toMatchObject({ found: true, spans: 4 });
    expect(tree.tree).toContain("plc.run");
    expect(tree.tree).toContain("pi.ai.request");
    expect(await query({ query: "trace", traceId: "f".repeat(32) })).toMatchObject({ found: false });
    const status = await query({ query: "status" });
    expect(telemetryResultText(status)).toContain("采样率：Lead 回合 10%");
  });

  it("rejects a bad since or a trace query without an id", async () => {
    await expect(query({ query: "slowest", since: "yesterday" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(query({ query: "trace" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});
