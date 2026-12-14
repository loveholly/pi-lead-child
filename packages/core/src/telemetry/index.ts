// PLC's local telemetry (docs/telemetry-design.md): spans in memory, sampling, OTLP/JSON lines under <data dir>/telemetry/.
export {
  encodeTraceLine, decodeTraceLine, msToNanos, nanosToMs,
  type AttrValue, type Attrs, type SpanData, type SpanEvent, type SpanLink, type TraceLine,
} from "./otlp.js";
export {
  DAY_FILE_MAX_BYTES, TELEMETRY_DIR_NAME, TelemetryWriter, listTelemetryFiles, localDay, rotateTelemetryFiles, shiftDay,
  telemetryFileName, type RotationLimits, type TelemetryFile, type TelemetryWriterOptions,
} from "./files.js";
export {
  MAX_OPEN_TRACES, TELEMETRY_SCHEMA_VERSION, TRACE_MAX_AGE_MS, TRACE_MAX_SPANS, TelemetryRecorder, TraceHandle,
  activeTelemetry, headSampled, installTelemetry, sampleRateFor, telemetryDir,
  type ChildSpanInput, type SampleReason, type TelemetryRecorderOptions, type TraceKind,
} from "./recorder.js";
export { createPiSpanBuilder, usageAttrs, type PiSpanBuilderOptions } from "./pi-spans.js";
export { RunTrace, type RunTraceInfo, type RunTraceMode } from "./run-trace.js";
export {
  activeLeadTurn, recordModelCall, setActiveLeadTurn, withModelCallSpan, type ModelCallPurpose,
} from "./lead.js";
