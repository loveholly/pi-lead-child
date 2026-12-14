// One process of a Run (an executor or a reviewer) as one trace (docs/telemetry-design.md sections 2.4 and 3).
//
// The runtime adapters (runtime's pi.ts, claude.ts, codex.ts) start it when they start a process and feed it:
//   - every RuntimeEvent they emit (runtimeEvent): the end of the Run, and for Claude Code and Codex the tool calls,
//     timed by when the daemon saw tool_use and tool_result (plc.timing = observed), and the token totals;
//   - pi only: every native session event (piEvent), for one pi.ai.request span per model call, timed by pi;
//   - Claude Code only: the whole-run numbers of its result message (result).
// A Run that is paused and resumed is one trace per process. An adopted process (the daemon restarted) is not traced:
// its output is replayed from the start and would count twice.
import type { Attrs } from "./otlp.js";
import { createPiSpanBuilder } from "./pi-spans.js";
import { activeTelemetry, type TelemetryRecorder, type TraceHandle } from "./recorder.js";

export interface RunTraceInfo {
  runId: number;
  ticketId: number;
  role: "executor" | "reviewer";
  runtime: string;
  model?: string | null;
}

// The RuntimeEvent fields this file reads (runtime's types.ts; core does not import runtime).
interface ObservedEvent {
  type: string;
  callId?: string;
  name?: string;
  model?: string | null;
  mode?: "delta" | "cumulative";
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd?: number | null;
  errorCode?: string;
  failure?: { code?: string };
}

// How the adapter feeds the trace (the adapter chooses; core never names a runtime):
//   - "session-events": the adapter passes the runtime's native session events (piEvent), which carry a measured
//     duration per model call and per tool call;
//   - "observed": only RuntimeEvents; tool calls are timed by when the daemon saw them, tokens come as totals.
export type RunTraceMode = "session-events" | "observed";

export class RunTrace {
  private readonly piEvents: ((event: any) => void) | null;
  private readonly toolStarts = new Map<string, number>();
  private usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, seen: false };

  private constructor(private readonly recorder: TelemetryRecorder, private readonly handle: TraceHandle, private readonly mode: RunTraceMode) {
    this.piEvents = mode === "session-events" ? createPiSpanBuilder(() => handle, { now: () => recorder.now() }) : null;
  }

  /** Starts the trace of one process, or null when no recorder is installed or the switch is off. */
  static start(info: RunTraceInfo, mode: RunTraceMode, recorder: TelemetryRecorder | null = activeTelemetry()): RunTrace | null {
    if (!recorder) return null;
    const handle = recorder.startTrace(info.role, "plc.run", {
      "plc.run.id": info.runId,
      "plc.ticket.id": info.ticketId,
      "plc.run.role": info.role,
      "plc.runtime": info.runtime,
      ...(info.model ? { "plc.model": info.model } : {}),
    });
    return handle ? new RunTrace(recorder, handle, mode) : null;
  }

  get traceId(): string { return this.handle.traceId; }

  /** A native session event (mode "session-events" only). */
  piEvent(native: unknown): void {
    this.piEvents?.(native);
  }

  /** Whole-run numbers that only Claude Code's result message has (duration_ms, duration_api_ms, num_turns). */
  result(attrs: Attrs): void {
    this.handle.setAttrs(attrs);
  }

  /** A RuntimeEvent that the adapter emitted. */
  runtimeEvent(event: ObservedEvent): void {
    try {
      switch (event.type) {
        case "run.started":
          if (event.model) this.handle.setAttrs({ "plc.model": event.model });
          break;
        case "tool.started":
          if (this.mode === "observed" && event.callId) this.toolStarts.set(event.callId, this.recorder.now());
          break;
        case "tool.completed":
        case "tool.failed": {
          if (this.mode !== "observed") break;
          const end = this.recorder.now();
          const start = event.callId ? this.toolStarts.get(event.callId) : undefined;
          if (event.callId) this.toolStarts.delete(event.callId);
          const failed = event.type === "tool.failed";
          this.handle.addSpan({
            name: "plc.tool", startMs: start ?? end, endMs: end,
            attributes: { "plc.tool.name": event.name ?? "unknown", "plc.tool.is_error": failed, "plc.timing": "observed" },
            status: failed ? "error" : "ok",
          });
          break;
        }
        case "usage.updated": {
          if (this.mode !== "observed") break;
          const cacheRead = Number(event.cacheReadTokens ?? 0);
          const cacheWrite = Number(event.cacheWriteTokens ?? 0);
          // inputTokens includes the cache reads and writes (ADR 0001); usage.input is the uncached part.
          const next = {
            input: Math.max(0, Number(event.inputTokens ?? 0) - cacheRead - cacheWrite),
            output: Number(event.outputTokens ?? 0),
            cacheRead, cacheWrite,
            cost: typeof event.costUsd === "number" ? event.costUsd : 0,
          };
          if (event.mode === "cumulative") {
            this.usage = { ...next, cost: next.cost || this.usage.cost, seen: true };
          } else {
            this.usage = {
              input: this.usage.input + next.input, output: this.usage.output + next.output,
              cacheRead: this.usage.cacheRead + next.cacheRead, cacheWrite: this.usage.cacheWrite + next.cacheWrite,
              cost: this.usage.cost + next.cost, seen: true,
            };
          }
          break;
        }
        case "run.completed":
          this.end("completed", null);
          break;
        case "run.failed": {
          const stopped = /interrupt/i.test(event.errorCode ?? "") || event.failure?.code === "run_interrupted";
          this.end(stopped ? "stopped" : "failed", event.failure?.code ?? event.errorCode ?? "unknown");
          break;
        }
      }
    } catch {
      // Telemetry never breaks the Run.
    }
  }

  private end(outcome: "completed" | "failed" | "stopped", code: string | null): void {
    const attrs: Attrs = { "plc.run.outcome": outcome, ...(code ? { "plc.error.code": code } : {}) };
    if (this.usage.seen) {
      Object.assign(attrs, {
        "usage.input": this.usage.input, "usage.output": this.usage.output,
        "usage.cache_read": this.usage.cacheRead, "usage.cache_write": this.usage.cacheWrite,
        ...(this.usage.cost ? { "cost.total": this.usage.cost } : {}),
      });
    }
    this.handle.end({ status: outcome === "failed" ? "error" : "ok", attrs });
  }
}
