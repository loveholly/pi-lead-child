// pi session events to spans (docs/telemetry-design.md sections 2.3 and 3.2). One builder for both sources:
//   - Lead's in-process session (AgentSession.subscribe in the daemon);
//   - pi executors and reviewers (pi --mode rpc writes each session event as one JSON line; runtime's pi.ts).
// pi 1.9.1 does not give these calls a native pi.ai.request span (the design's section 2.2), so the builder makes one per
// assistant message with the names and attributes of pi-ai's AI_TELEMETRY_SCHEMA. Only the fields both sources have are
// read: the assistant message on message_end, auto_retry_start, tool_execution_start/end, and the arrival of the first
// message_update (the RPC form drops the partial message, the delta type is enough).
//
// What is never read into a span: message content, thinking, tool arguments and results, error text. An error is
// recorded as a category (classifyLeadModelError), never as its text.
import { classifyLeadModelError } from "@pi-lead-child/protocol";
import type { Attrs, SpanEvent } from "./otlp.js";
import type { TraceHandle } from "./recorder.js";

export interface PiSpanBuilderOptions {
  // When the daemon received the event (first chunk and the fallback when pi gave no duration).
  now?: () => number;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/** Usage of one assistant message as span attributes (pi-ai's names). */
export function usageAttrs(usage: any): Attrs {
  if (!usage || typeof usage !== "object") return {};
  const attrs: Attrs = {
    "usage.input": num(usage.input),
    "usage.output": num(usage.output),
    "usage.cache_read": num(usage.cacheRead),
    "usage.cache_write": num(usage.cacheWrite),
  };
  const cost = usage.cost?.total;
  if (typeof cost === "number" && Number.isFinite(cost)) attrs["cost.total"] = cost;
  return attrs;
}

/**
 * Returns a function that takes one pi session event and adds the spans it closes to the trace. Model calls are
 * pi.ai.request spans, tool calls plc.tool spans; both are timed by pi (plc.timing = measured) when pi gave a duration.
 */
export function createPiSpanBuilder(trace: () => TraceHandle | null, options: PiSpanBuilderOptions = {}): (event: any) => void {
  const now = options.now ?? Date.now;
  // The first message_update of the call now running.
  let firstChunkMs: number | null = null;
  // The retry pi announced (auto_retry_start). The next request is the attempt after it.
  let retry: { attempt: number; delayMs: number; code: string; atMs: number } | null = null;
  let attempt = 1;
  const toolStarts = new Map<string, number>();

  return (event: any): void => {
    const handle = trace();
    if (!handle || !event || typeof event !== "object") return;
    try {
      switch (event.type) {
        case "message_update":
          if (firstChunkMs === null) firstChunkMs = now();
          break;
        case "message_end": {
          const message = event.message;
          if (!message || message.role !== "assistant") break;
          const endMs = now();
          const duration = typeof message.durationMs === "number" && message.durationMs >= 0 ? message.durationMs : null;
          const startMs = typeof message.timestamp === "number" && message.timestamp > 0
            ? message.timestamp
            : duration !== null ? endMs - duration : endMs;
          const stop = str(message.stopReason) ?? "stop";
          const isError = stop === "error";
          const attrs: Attrs = {
            ...(str(message.provider) ? { provider: message.provider } : {}),
            ...(str(message.api) ? { api: message.api } : {}),
            ...(str(message.model) ? { model: message.model } : {}),
            ...(str(message.thinkingLevel) ? { reasoning: message.thinkingLevel } : {}),
            stop,
            ...usageAttrs(message.usage),
            ...(str(message.responseId) ? { "response.id": message.responseId } : {}),
            "plc.attempt": attempt,
            "plc.timing": duration !== null ? "measured" : "observed",
            ...(isError ? { "plc.error.code": classifyLeadModelError(String(message.errorMessage ?? "")) } : {}),
          };
          const events: SpanEvent[] = [];
          if (retry) {
            events.push({
              name: "plc.retry", timeMs: retry.atMs,
              attributes: { "plc.attempt": retry.attempt, "plc.retry.delay_ms": retry.delayMs, "plc.error.code": retry.code },
            });
          }
          if (firstChunkMs !== null && firstChunkMs >= startMs) events.push({ name: "pi.ai.first_chunk", timeMs: firstChunkMs, attributes: {} });
          handle.addSpan({
            name: "pi.ai.request",
            startMs,
            endMs: duration !== null ? startMs + duration : endMs,
            attributes: attrs,
            events,
            status: isError ? "error" : "ok",
          });
          firstChunkMs = null;
          retry = null;
          if (!isError) attempt = 1;
          break;
        }
        case "auto_retry_start":
          retry = {
            attempt: num(event.attempt),
            delayMs: num(event.delayMs),
            code: classifyLeadModelError(String(event.errorMessage ?? "")),
            atMs: now(),
          };
          attempt = num(event.attempt) + 1;
          break;
        case "auto_retry_end":
          if (event.success === false) attempt = 1;
          break;
        case "tool_execution_start":
          if (str(event.toolCallId)) toolStarts.set(event.toolCallId, now());
          break;
        case "tool_execution_end": {
          const endMs = now();
          const id = str(event.toolCallId);
          const seen = id ? toolStarts.get(id) : undefined;
          if (id) toolStarts.delete(id);
          const duration = typeof event.durationMs === "number" && event.durationMs >= 0 ? event.durationMs : null;
          handle.addSpan({
            name: "plc.tool",
            startMs: duration !== null ? endMs - duration : seen ?? endMs,
            endMs,
            attributes: {
              "plc.tool.name": str(event.toolName) ?? "unknown",
              "plc.tool.is_error": event.isError === true,
              "plc.timing": duration !== null ? "measured" : "observed",
            },
            status: event.isError === true ? "error" : "ok",
          });
          break;
        }
      }
    } catch {
      // Telemetry never breaks the caller.
    }
  };
}
