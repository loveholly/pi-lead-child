// Lead's model calls outside its session (docs/telemetry-design.md section 2.4): the decision model (lead's
// smart-model.ts) and the chunked compaction (lead's compaction-chunks.ts). They are PLC's own call sites, so PLC wraps
// each one in a plc.model.call span. Inside a Lead turn the span goes under the turn's root; outside a turn (a judgment
// for a channel message, an idle compaction) the call is a trace of its own, sampled as a Lead turn.
import { classifyLeadModelError } from "@pi-lead-child/protocol";
import type { Attrs } from "./otlp.js";
import { usageAttrs } from "./pi-spans.js";
import { activeTelemetry, type TraceHandle } from "./recorder.js";

let leadTurn: TraceHandle | null = null;

/** The daemon sets the trace of the Lead turn now running, and null when the turn ends. */
export function setActiveLeadTurn(handle: TraceHandle | null): void {
  leadTurn = handle;
}

export function activeLeadTurn(): TraceHandle | null {
  return leadTurn && !leadTurn.closed ? leadTurn : null;
}

export type ModelCallPurpose = "judge" | "compaction";

function str(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Records one call. `message` is the assistant message the call returned (pi-ai's completeSimple); `error` is the
 * thrown error when there was none. Only numbers and categories are kept: never the prompt, the reply or the error text.
 */
export function recordModelCall(input: {
  purpose: ModelCallPurpose; startMs: number; endMs?: number; message?: unknown; error?: unknown; model?: string | null;
}): void {
  try {
    const recorder = activeTelemetry();
    if (!recorder) return;
    const message = (input.message ?? null) as any;
    const endMs = input.endMs ?? recorder.now();
    const stop = str(message?.stopReason) ?? (input.error !== undefined ? "error" : "stop");
    const isError = stop === "error";
    const errorText = input.error !== undefined
      ? input.error instanceof Error ? input.error.message : String(input.error)
      : String(message?.errorMessage ?? "");
    const attrs: Attrs = {
      "plc.purpose": input.purpose,
      ...(str(message?.provider) ? { provider: message.provider } : {}),
      ...(str(message?.api) ? { api: message.api } : {}),
      ...(str(message?.model) ?? input.model ? { model: str(message?.model) ?? input.model! } : {}),
      stop,
      ...usageAttrs(message?.usage),
      ...(str(message?.responseId) ? { "response.id": message.responseId } : {}),
      "plc.timing": "observed",
      ...(isError ? { "plc.error.code": classifyLeadModelError(errorText) } : {}),
    };
    const span = { name: "plc.model.call", startMs: input.startMs, endMs, attributes: attrs, status: isError ? "error" as const : "ok" as const };
    const turn = activeLeadTurn();
    if (turn) {
      turn.addSpan(span);
      return;
    }
    const own = recorder.startTrace("lead_turn", "plc.lead.turn", { "plc.turn.origin": "system", "plc.purpose": input.purpose }, { startMs: input.startMs });
    if (!own) return;
    own.addSpan(span);
    own.end({ endMs, status: isError ? "error" : "ok" });
  } catch {
    // Telemetry never breaks the call.
  }
}

/** Runs a model call and records it. The call's result and error pass through unchanged. */
export async function withModelCallSpan<T>(purpose: ModelCallPurpose, model: string | null, run: () => Promise<T>, messageOf: (result: T) => unknown = (result) => result): Promise<T> {
  const recorder = activeTelemetry();
  const startMs = recorder ? recorder.now() : 0;
  try {
    const result = await run();
    if (recorder) recordModelCall({ purpose, startMs, message: messageOf(result), model });
    return result;
  } catch (error) {
    if (recorder) recordModelCall({ purpose, startMs, error, model });
    throw error;
  }
}
