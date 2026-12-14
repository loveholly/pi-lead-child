// Local telemetry, step 1 of docs/telemetry-design.md section 9: the writer, sampling, memory limits and rotation.
// A fake clock and a temp directory. Checked here:
//   - one line is one whole trace as an OTLP ExportTraceServiceRequest (ids, nanosecond strings, typed attributes,
//     status codes, no status message);
//   - the head decision per kind, and traces with an error (also a tool error) or a slow part are always kept;
//   - files by local date, the 64 MB split, rotation by days and by total size, the file being written is kept;
//   - 2,000 spans, 2 hours, 200 open traces; partial traces at shutdown;
//   - pi session events become pi.ai.request and plc.tool spans without any text of the prompt, reply, tool arguments or
//     error;
//   - a Claude Code or Codex Run: observed tool spans and the token totals on the root.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../testing/index.js";
import { DEFAULT_TELEMETRY_SETTINGS, normalizeTelemetrySettings, type TelemetrySettingsDto } from "@pi-lead-child/protocol";
import {
  RunTrace, TelemetryRecorder, createPiSpanBuilder, decodeTraceLine, encodeTraceLine, headSampled, listTelemetryFiles,
  localDay, msToNanos, rotateTelemetryFiles, shiftDay, type TraceLine,
} from "../src/index.js";

const T0 = Date.UTC(2026, 11, 11, 2, 0, 0);
const SAMPLED = "00000000";
const UNSAMPLED = "ffffffff";

// A recorder with a fake clock. traceIds start with the prefixes in `heads`, in order (then UNSAMPLED).
function setup(options: { settings?: Partial<TelemetrySettingsDto>; heads?: string[]; maxFileBytes?: number; maxSpans?: number; maxOpenTraces?: number; day?: (ms: number) => string } = {}) {
  const dir = join(tempDir("plc-telemetry-"), "telemetry");
  let now = T0;
  let settings: TelemetrySettingsDto = normalizeTelemetrySettings({ ...DEFAULT_TELEMETRY_SETTINGS, ...options.settings });
  const heads = [...(options.heads ?? [])];
  let counter = 0;
  const randomHex = (bytes: number) => {
    counter += 1;
    const tail = counter.toString(16).padStart(bytes * 2, "0");
    if (bytes !== 16) return tail;
    return `${heads.shift() ?? UNSAMPLED}${tail.slice(8)}`;
  };
  const recorder = new TelemetryRecorder({
    dir, settings: () => settings, now: () => now, randomHex, serviceVersion: "test",
    localDay: options.day ?? ((ms) => new Date(ms).toISOString().slice(0, 10)),
    ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
    ...(options.maxSpans ? { maxSpans: options.maxSpans } : {}),
    ...(options.maxOpenTraces ? { maxOpenTraces: options.maxOpenTraces } : {}),
  });
  return {
    dir, recorder,
    advance: (ms: number) => { now += ms; },
    now: () => now,
    set: (next: Partial<TelemetrySettingsDto>) => { settings = normalizeTelemetrySettings({ ...settings, ...next }); },
    lines: (): TraceLine[] => listTelemetryFiles(dir)
      .flatMap((file) => readFileSync(file.path, "utf8").split("\n").filter(Boolean))
      .map((line) => decodeTraceLine(line)!),
    raw: () => listTelemetryFiles(dir).map((file) => readFileSync(file.path, "utf8")).join(""),
  };
}

describe("OTLP JSON lines", () => {
  it("writes one whole trace per line in the OTLP/HTTP JSON shape", () => {
    const t = setup({ heads: [SAMPLED] });
    const trace = t.recorder.startTrace("executor", "plc.run", { "plc.run.id": 812, "plc.ticket.id": 123, "plc.run.role": "executor" })!;
    t.advance(10_000);
    trace.addSpan({
      name: "pi.ai.request", startMs: t.now() - 5_000, endMs: t.now(),
      attributes: { model: "model-x", "usage.input": 1200, "cost.total": 0, "plc.timing": "measured" },
      events: [{ name: "plc.retry", timeMs: t.now() - 4_000, attributes: { "plc.error.code": "busy" } }],
    });
    t.advance(1_000);
    trace.end();

    const text = t.raw();
    expect(text.trim().split("\n")).toHaveLength(1);
    const body = JSON.parse(text);
    const resource = body.resourceSpans[0].resource.attributes;
    expect(resource).toEqual(expect.arrayContaining([
      { key: "service.name", value: { stringValue: "plc-daemon" } },
      { key: "plc.telemetry.schema", value: { intValue: "1" } },
      { key: "plc.sample.reason", value: { stringValue: "head" } },
      { key: "plc.sample.rate", value: { doubleValue: 0.1 } },
    ]));
    const [root, child] = body.resourceSpans[0].scopeSpans[0].spans;
    expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(root.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(root.parentSpanId).toBeUndefined();
    expect(child.parentSpanId).toBe(root.spanId);
    expect(child.traceId).toBe(root.traceId);
    expect(root.startTimeUnixNano).toBe(`${T0}000000`);
    expect(root.endTimeUnixNano).toBe(`${T0 + 11_000}000000`);
    expect(root.status).toEqual({ code: 1 });
    expect(root.attributes).toContainEqual({ key: "plc.run.id", value: { intValue: "812" } });
    expect(child.attributes).toContainEqual({ key: "usage.input", value: { intValue: "1200" } });
    // cost.total is a double even when it is a whole number.
    expect(child.attributes).toContainEqual({ key: "cost.total", value: { doubleValue: 0 } });
    expect(child.events[0]).toEqual({
      name: "plc.retry", timeUnixNano: `${T0 + 6_000}000000`,
      attributes: [{ key: "plc.error.code", value: { stringValue: "busy" } }],
    });
  });

  it("round-trips through decode, and keeps microseconds", () => {
    expect(msToNanos(1.5)).toBe("1500000");
    const line = encodeTraceLine({
      resource: { "service.name": "plc-daemon" },
      spans: [{
        traceId: "a".repeat(32), spanId: "b".repeat(16), parentSpanId: null, name: "plc.lead.turn",
        startMs: 1000.25, endMs: 2000, attributes: { ok: true, n: 3, s: "x" }, events: [], links: [{ traceId: "c".repeat(32), spanId: "d".repeat(16) }],
        status: "error",
      }],
    });
    const parsed = JSON.parse(line);
    expect(parsed.resourceSpans[0].scopeSpans[0].spans[0].status).toEqual({ code: 2 });
    const decoded = decodeTraceLine(line)!;
    expect(decoded.spans[0]).toMatchObject({ startMs: 1000.25, endMs: 2000, attributes: { ok: true, n: 3, s: "x" }, status: "error" });
    expect(decoded.spans[0]!.links).toEqual([{ traceId: "c".repeat(32), spanId: "d".repeat(16) }]);
    expect(decodeTraceLine("not json")).toBeNull();
  });
});

describe("sampling", () => {
  it("decides by the traceId hash against the rate, the same way each time", () => {
    expect(headSampled(`${SAMPLED}${"1".repeat(24)}`, 10)).toBe(true);
    expect(headSampled(`${UNSAMPLED}${"1".repeat(24)}`, 10)).toBe(false);
    expect(headSampled(`${SAMPLED}${"1".repeat(24)}`, 0)).toBe(false);
    expect(headSampled(`${UNSAMPLED}${"1".repeat(24)}`, 100)).toBe(true);
    // 0x19999999 / 2^32 is just under 10%.
    expect(headSampled(`19999999${"0".repeat(24)}`, 10)).toBe(true);
    expect(headSampled(`1a000000${"0".repeat(24)}`, 10)).toBe(false);
  });

  it("drops an ordinary trace that the head decision did not keep", () => {
    const t = setup();
    const trace = t.recorder.startTrace("lead_turn", "plc.lead.turn")!;
    trace.addSpan({ name: "pi.ai.request", startMs: t.now(), endMs: t.now() + 1_000 });
    t.advance(2_000);
    trace.end();
    expect(t.lines()).toEqual([]);
  });

  it("always keeps a trace with a tool error, a model error or a failed root", () => {
    const t = setup({ settings: { sampleRate: { leadTurn: 0, executorRun: 0, reviewerRun: 0 } } });
    const tool = t.recorder.startTrace("lead_turn", "plc.lead.turn")!;
    tool.addSpan({ name: "plc.tool", startMs: t.now(), endMs: t.now() + 10, attributes: { "plc.tool.name": "grep", "plc.tool.is_error": true }, status: "error" });
    tool.end();
    const model = t.recorder.startTrace("executor", "plc.run")!;
    model.addSpan({ name: "pi.ai.request", startMs: t.now(), endMs: t.now() + 10, status: "error" });
    model.end();
    const failed = t.recorder.startTrace("reviewer", "plc.run")!;
    failed.end({ status: "error" });
    expect(t.lines().map((line) => line.resource["plc.sample.reason"])).toEqual(["error", "error", "error"]);
    expect(t.lines()[0]!.resource["plc.sample.rate"]).toBe(0);
  });

  it("always keeps a slow trace: a model call over 60 s, a tool call over 120 s, a turn over 120 s, a Run over 30 min", () => {
    const t = setup({ settings: { sampleRate: { leadTurn: 0, executorRun: 0, reviewerRun: 0 } } });
    const model = t.recorder.startTrace("lead_turn", "plc.lead.turn")!;
    model.addSpan({ name: "pi.ai.request", startMs: t.now(), endMs: t.now() + 60_001 });
    model.end({ endMs: t.now() + 60_001 });
    const notSlow = t.recorder.startTrace("lead_turn", "plc.lead.turn")!;
    notSlow.addSpan({ name: "pi.ai.request", startMs: t.now(), endMs: t.now() + 60_000 });
    notSlow.addSpan({ name: "plc.tool", startMs: t.now(), endMs: t.now() + 120_000 });
    notSlow.end({ endMs: t.now() + 120_000 });
    const tool = t.recorder.startTrace("executor", "plc.run")!;
    tool.addSpan({ name: "plc.tool", startMs: t.now(), endMs: t.now() + 120_001 });
    tool.end({ endMs: t.now() + 120_001 });
    const turn = t.recorder.startTrace("lead_turn", "plc.lead.turn")!;
    turn.end({ endMs: t.now() + 120_001 });
    const run = t.recorder.startTrace("executor", "plc.run")!;
    run.end({ endMs: t.now() + 30 * 60_000 + 1 });
    const shortRun = t.recorder.startTrace("reviewer", "plc.run")!;
    shortRun.end({ endMs: t.now() + 30 * 60_000 });
    expect(t.lines().map((line) => line.resource["plc.sample.reason"])).toEqual(["slow", "slow", "slow", "slow"]);
  });

  it("uses the kind's rate, and a new rate applies to traces that start after the change", () => {
    const t = setup({ heads: ["80000000", "80000000", "80000000"], settings: { sampleRate: { leadTurn: 60, executorRun: 40, reviewerRun: 100 } } });
    t.recorder.startTrace("lead_turn", "plc.lead.turn")!.end();
    t.recorder.startTrace("executor", "plc.run")!.end();
    t.set({ sampleRate: { leadTurn: 0, executorRun: 0, reviewerRun: 0 } });
    t.recorder.startTrace("lead_turn", "plc.lead.turn")!.end();
    expect(t.lines().map((line) => line.spans[0]!.name)).toEqual(["plc.lead.turn"]);
  });

  it("records nothing and keeps nothing when the switch is off", () => {
    const t = setup({ heads: [SAMPLED], settings: { enabled: false } });
    expect(t.recorder.startTrace("lead_turn", "plc.lead.turn")).toBeNull();
    expect(t.recorder.openTraces()).toBe(0);
    t.set({ enabled: true });
    const trace = t.recorder.startTrace("executor", "plc.run")!;
    t.set({ enabled: false });
    trace.end({ status: "error" });
    expect(t.lines()).toEqual([]);
  });
});

describe("files and rotation", () => {
  it("names files by the local date of the trace end, and switches at local midnight", () => {
    // UTC+8: 2026-12-11T15:59Z is 23:59 local, 16:01Z is 00:01 the next day.
    const day = (ms: number) => new Date(ms + 8 * 3_600_000).toISOString().slice(0, 10);
    const t = setup({ heads: [SAMPLED, SAMPLED], day });
    const late = Date.UTC(2026, 11, 11, 15, 59);
    t.recorder.startTrace("lead_turn", "plc.lead.turn", {}, { startMs: late - 1000 })!.end({ endMs: late });
    t.recorder.startTrace("lead_turn", "plc.lead.turn", {}, { startMs: late })!.end({ endMs: late + 2 * 60_000 });
    expect(readdirSync(t.dir).sort()).toEqual(["spans-2026-12-11.jsonl", "spans-2026-12-12.jsonl"]);
    // The times in the file stay UTC.
    expect(t.lines()[0]!.spans[0]!.endMs).toBe(late);
    expect(statSync(join(t.dir, "spans-2026-12-11.jsonl")).mode & 0o777).toBe(0o600);
    expect(statSync(t.dir).mode & 0o777).toBe(0o700);
  });

  it("uses this machine's time zone by default", () => {
    const ms = Date.UTC(2026, 11, 11, 12);
    const date = new Date(ms);
    expect(localDay(ms)).toBe(`${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`);
    expect(shiftDay("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("continues a full day in .1.jsonl, .2.jsonl", () => {
    const t = setup({ heads: [SAMPLED, SAMPLED, SAMPLED], maxFileBytes: 900 });
    for (let i = 0; i < 3; i += 1) t.recorder.startTrace("lead_turn", "plc.lead.turn")!.end();
    expect(readdirSync(t.dir).sort()).toEqual(["spans-2026-12-11.1.jsonl", "spans-2026-12-11.2.jsonl", "spans-2026-12-11.jsonl"]);
  });

  it("deletes files older than the kept days, then the oldest files until under the size limit, never the current file", () => {
    const dir = tempDir("plc-telemetry-rot-");
    const mb = "x".repeat(1024 * 1024);
    for (const name of ["spans-2026-11-26.jsonl", "spans-2026-11-27.jsonl", "spans-2026-11-28.jsonl", "spans-2026-12-10.jsonl", "spans-2026-12-10.1.jsonl", "spans-2026-12-11.jsonl", "notes.txt"]) {
      writeFileSync(join(dir, name), name.startsWith("spans-2026-12") ? mb.repeat(30) : "line\n");
    }
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    // 14 days: 2026-11-28 to 2026-12-11 stay.
    expect(rotateTelemetryFiles(dir, { days: 14, maxTotalMb: 500 }, T0, { localDay: day }))
      .toEqual(["spans-2026-11-26.jsonl", "spans-2026-11-27.jsonl"]);
    // 50 MB: the oldest go first until the total fits; the file being written stays even when it alone is too big.
    expect(rotateTelemetryFiles(dir, { days: 14, maxTotalMb: 50 }, T0, { localDay: day, keepPath: join(dir, "spans-2026-12-11.jsonl") }))
      .toEqual(["spans-2026-11-28.jsonl", "spans-2026-12-10.jsonl", "spans-2026-12-10.1.jsonl"]);
    expect(readdirSync(dir).sort()).toEqual(["notes.txt", "spans-2026-12-11.jsonl"]);
  });

  it("checks retention when a new file starts, with the settings at that moment", () => {
    const t = setup({ heads: [SAMPLED] });
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
    mkdirSync(t.dir, { recursive: true });
    writeFileSync(join(t.dir, "spans-2026-12-01.jsonl"), "old\n");
    t.set({ retention: { days: 3, maxTotalMb: 500 } });
    t.recorder.startTrace("lead_turn", "plc.lead.turn")!.end();
    expect(listTelemetryFiles(t.dir).map((file) => file.day)).toEqual([day(T0)]);
  });

  it("counts a failed write and does not throw", () => {
    const parent = tempDir("plc-telemetry-bad-");
    const file = join(parent, "telemetry");
    writeFileSync(file, "a file where the directory should be");
    const recorder = new TelemetryRecorder({ dir: file, settings: () => DEFAULT_TELEMETRY_SETTINGS, randomHex: () => "0".repeat(32) });
    expect(() => recorder.startTrace("lead_turn", "plc.lead.turn")!.end()).not.toThrow();
    expect(recorder.writeFailures()).toBe(1);
  });
});

describe("memory limits", () => {
  it("keeps at most 2,000 spans and counts the rest on the root", () => {
    const t = setup({ heads: [SAMPLED], maxSpans: 5 });
    const trace = t.recorder.startTrace("executor", "plc.run")!;
    for (let i = 0; i < 7; i += 1) trace.addSpan({ name: "plc.tool", startMs: t.now(), endMs: t.now() });
    trace.end();
    const [line] = t.lines();
    expect(line!.spans).toHaveLength(5);
    expect(line!.spans[0]!.attributes["plc.dropped_spans"]).toBe(3);
  });

  it("after 2 hours writes the part so far as partial and continues in a linked trace", () => {
    const t = setup({ heads: [SAMPLED, SAMPLED] });
    const trace = t.recorder.startTrace("executor", "plc.run", { "plc.run.id": 7 })!;
    const first = trace.traceId;
    t.advance(2 * 3_600_000);
    t.recorder.sweep();
    expect(trace.traceId).not.toBe(first);
    trace.addSpan({ name: "plc.tool", startMs: t.now(), endMs: t.now() + 1 });
    t.advance(60_000);
    trace.end();
    const [partial, rest] = t.lines();
    expect(partial!.spans[0]).toMatchObject({ traceId: first, attributes: { "plc.partial": true, "plc.run.id": 7 } });
    expect(rest!.spans[0]!.attributes).toEqual({ "plc.run.id": 7 });
    expect(rest!.spans[0]!.links).toEqual([{ traceId: first, spanId: partial!.spans[0]!.spanId }]);
    expect(rest!.spans).toHaveLength(2);
  });

  it("with 200 open traces drops the oldest unsampled one first", () => {
    const t = setup({ heads: [SAMPLED, UNSAMPLED, SAMPLED, SAMPLED], maxOpenTraces: 3 });
    const kept = t.recorder.startTrace("executor", "plc.run", { n: 1 })!;
    const dropped = t.recorder.startTrace("executor", "plc.run", { n: 2 })!;
    t.recorder.startTrace("executor", "plc.run", { n: 3 });
    t.recorder.startTrace("executor", "plc.run", { n: 4 });
    expect(dropped.closed).toBe(true);
    expect(kept.closed).toBe(false);
    expect(t.recorder.openTraces()).toBe(3);
    dropped.end({ status: "error" });
    expect(t.lines()).toEqual([]);
  });

  it("at shutdown writes open traces as partial, only the kept and the failed ones", () => {
    const t = setup({ heads: [SAMPLED, UNSAMPLED, UNSAMPLED] });
    t.recorder.startTrace("lead_turn", "plc.lead.turn", { n: 1 });
    t.recorder.startTrace("lead_turn", "plc.lead.turn", { n: 2 })!.markError();
    t.recorder.startTrace("lead_turn", "plc.lead.turn", { n: 3 });
    t.advance(10 * 60_000);
    t.recorder.shutdown();
    expect(t.lines().map((line) => [line.spans[0]!.attributes.n, line.spans[0]!.attributes["plc.partial"]])).toEqual([[1, true], [2, true]]);
  });
});

describe("spans from pi session events", () => {
  it("builds a pi.ai.request per assistant message and a plc.tool per tool call, without any text", () => {
    const t = setup({ heads: [SAMPLED] });
    const trace = t.recorder.startTrace("executor", "plc.run")!;
    const feed = createPiSpanBuilder(() => trace, { now: t.now });
    const secret = "SECRET-PROMPT-TEXT";
    feed({ type: "message_start", message: { role: "user", content: secret } });
    feed({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: secret } });
    t.advance(1_000);
    feed({
      type: "message_end", message: {
        role: "assistant", content: [{ type: "text", text: secret }], provider: "acme", api: "acme-messages", model: "model-x",
        stopReason: "error", errorMessage: `503 overloaded ${secret}`, timestamp: T0 - 2_000, durationMs: 3_000,
        usage: { input: 10, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } }, responseId: "resp_1",
      },
    });
    feed({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2_000, errorMessage: `503 overloaded ${secret}` });
    t.advance(2_000);
    feed({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    t.advance(61_000);
    feed({
      type: "message_end", message: {
        role: "assistant", content: [{ type: "text", text: secret }], provider: "acme", api: "acme-messages", model: "model-x",
        stopReason: "toolUse", timestamp: T0 + 3_000, durationMs: 61_000, thinkingLevel: "high",
        usage: { input: 1200, output: 850, cacheRead: 48_000, cacheWrite: 0, cost: { total: 0.02 } }, responseId: "resp_2",
      },
    });
    feed({ type: "auto_retry_end", success: true, attempt: 1 });
    feed({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: secret } });
    t.advance(500);
    feed({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: secret }, isError: true, durationMs: 450 });
    trace.end();

    expect(t.raw()).not.toContain("SECRET");
    const spans = t.lines()[0]!.spans;
    const [failed, ok] = spans.filter((span) => span.name === "pi.ai.request");
    expect(failed).toMatchObject({
      status: "error", startMs: T0 - 2_000, endMs: T0 + 1_000,
      attributes: { stop: "error", "plc.error.code": "busy", "plc.attempt": 1, "response.id": "resp_1", "plc.timing": "measured" },
    });
    expect(ok).toMatchObject({
      status: "ok", startMs: T0 + 3_000, endMs: T0 + 64_000,
      attributes: {
        provider: "acme", api: "acme-messages", model: "model-x", reasoning: "high", stop: "toolUse",
        "usage.input": 1200, "usage.output": 850, "usage.cache_read": 48_000, "usage.cache_write": 0, "cost.total": 0.02,
        "response.id": "resp_2", "plc.attempt": 2, "plc.timing": "measured",
      },
    });
    expect(ok!.events.map((event) => [event.name, event.attributes])).toEqual([
      ["plc.retry", { "plc.attempt": 1, "plc.retry.delay_ms": 2_000, "plc.error.code": "busy" }],
      ["pi.ai.first_chunk", {}],
    ]);
    const tool = spans.find((span) => span.name === "plc.tool")!;
    expect(tool).toMatchObject({
      status: "error", endMs: T0 + 64_500, startMs: T0 + 64_050,
      attributes: { "plc.tool.name": "bash", "plc.tool.is_error": true, "plc.timing": "measured" },
    });
  });
});

describe("a Run as a trace", () => {
  it("Claude Code and Codex: observed tool spans, the token totals and the outcome on the root", () => {
    const t = setup({ heads: [UNSAMPLED] });
    const run = RunTrace.start({ runId: 9, ticketId: 4, role: "executor", runtime: "claude", model: null }, "observed", t.recorder)!;
    run.runtimeEvent({ type: "run.started", model: "model-y" });
    run.runtimeEvent({ type: "tool.started", callId: "a", name: "Bash" });
    t.advance(3_000);
    run.runtimeEvent({ type: "tool.completed", callId: "a", name: "Bash" });
    run.runtimeEvent({ type: "usage.updated", mode: "cumulative", inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 100, costUsd: null });
    run.runtimeEvent({ type: "usage.updated", mode: "cumulative", inputTokens: 2000, outputTokens: 90, cacheReadTokens: 1500, cacheWriteTokens: 100, costUsd: 0.5 });
    run.result({ "plc.duration_api_ms": 2500, "plc.num_turns": 3 });
    run.runtimeEvent({ type: "run.failed", errorCode: "claude_result_error", failure: { code: "provider_unavailable" } });
    const root = t.lines()[0]!.spans[0]!;
    expect(t.lines()[0]!.resource["plc.sample.reason"]).toBe("error");
    expect(root).toMatchObject({
      name: "plc.run", status: "error",
      attributes: {
        "plc.run.id": 9, "plc.ticket.id": 4, "plc.run.role": "executor", "plc.runtime": "claude", "plc.model": "model-y",
        "plc.run.outcome": "failed", "plc.error.code": "provider_unavailable",
        "usage.input": 400, "usage.output": 90, "usage.cache_read": 1500, "usage.cache_write": 100, "cost.total": 0.5,
        "plc.duration_api_ms": 2500, "plc.num_turns": 3,
      },
    });
    const tool = t.lines()[0]!.spans[1]!;
    expect(tool).toMatchObject({ name: "plc.tool", endMs: tool.startMs + 3_000, attributes: { "plc.tool.name": "Bash", "plc.timing": "observed" } });
  });

  it("a stopped Run is not an error", () => {
    const t = setup({ heads: [SAMPLED] });
    const run = RunTrace.start({ runId: 1, ticketId: 1, role: "reviewer", runtime: "codex" }, "observed", t.recorder)!;
    run.runtimeEvent({ type: "run.failed", errorCode: "claude_interrupted", failure: { code: "run_interrupted" } });
    expect(t.lines()[0]!.spans[0]).toMatchObject({ status: "ok", attributes: { "plc.run.outcome": "stopped" } });
  });

  it("starts nothing without a recorder", () => {
    expect(RunTrace.start({ runId: 1, ticketId: 1, role: "executor", runtime: "pi" }, "session-events", null)).toBeNull();
  });
});
