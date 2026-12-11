// Traces in memory, the sampling decision and the write (docs/telemetry-design.md sections 3, 5 and 6).
//
// - A trace is a Lead turn (root plc.lead.turn) or one process of a Run (root plc.run). Child spans are added complete:
//   pi reports a duration at the end of each call, and observed tool calls are timed by the caller.
// - Head decision when the root starts: a hash of the traceId against the kind's sample rate. Every trace stays in
//   memory until its root ends, and is written when the head decision kept it, or it has an error, or a slow part.
// - Memory: at most 2,000 spans per trace (then only plc.dropped_spans counts up), 2 hours per trace (then the part so
//   far is decided and written as partial, and a new trace continues with a span link), 200 open traces (then the
//   oldest unsampled one is dropped; when all are sampled, the oldest is written as partial and closed).
// - The switch off records nothing and keeps nothing.
// - Nothing here throws into the caller: telemetry must never break a turn or a Run.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { TelemetrySettingsDto } from "@pi-lead-child/protocol";
import { dataDir } from "../config.js";
import { encodeTraceLine, type Attrs, type SpanData, type SpanEvent, type SpanLink } from "./otlp.js";
import { rotateTelemetryFiles, TELEMETRY_DIR_NAME, TelemetryWriter } from "./files.js";

export type TraceKind = "lead_turn" | "executor" | "reviewer";
export type SampleReason = "head" | "error" | "slow";

export const TELEMETRY_SCHEMA_VERSION = 1;
export const TRACE_MAX_SPANS = 2_000;
export const TRACE_MAX_AGE_MS = 2 * 60 * 60 * 1000;
export const MAX_OPEN_TRACES = 200;
const SWEEP_INTERVAL_MS = 60_000;
const ROTATE_INTERVAL_MS = 60 * 60 * 1000;

// Span names that count as a model call or a tool call for the slow check.
const MODEL_SPANS: ReadonlySet<string> = new Set(["pi.ai.request", "plc.model.call"]);
const TOOL_SPANS: ReadonlySet<string> = new Set(["plc.tool"]);

export interface TelemetryRecorderOptions {
  dir: string;
  settings: () => TelemetrySettingsDto;
  now?: () => number;
  randomHex?: (bytes: number) => string;
  serviceVersion?: string;
  localDay?: (ms: number) => string;
  maxFileBytes?: number;
  maxSpans?: number;
  maxAgeMs?: number;
  maxOpenTraces?: number;
}

export interface ChildSpanInput {
  name: string;
  startMs: number;
  endMs: number;
  attributes?: Attrs;
  events?: SpanEvent[];
  status?: "ok" | "error";
}

/** The head decision: the first 32 bits of the traceId as a fraction, against the rate in whole percent. */
export function headSampled(traceId: string, ratePercent: number): boolean {
  if (ratePercent <= 0) return false;
  if (ratePercent >= 100) return true;
  const fraction = Number.parseInt(traceId.slice(0, 8), 16) / 0x1_0000_0000;
  return fraction < ratePercent / 100;
}

export function sampleRateFor(settings: TelemetrySettingsDto, kind: TraceKind): number {
  return kind === "lead_turn" ? settings.sampleRate.leadTurn
    : kind === "executor" ? settings.sampleRate.executorRun : settings.sampleRate.reviewerRun;
}

interface Segment {
  traceId: string;
  root: SpanData;
  children: SpanData[];
  sampled: boolean;
  rate: number;
  dropped: number;
}

/** One trace that is still open. All methods are no-ops after end() or after the recorder dropped it. */
export class TraceHandle {
  private segment: Segment;
  private done = false;

  constructor(private readonly recorder: TelemetryRecorder, readonly kind: TraceKind, segment: Segment) {
    this.segment = segment;
  }

  get traceId(): string { return this.segment.traceId; }
  get rootSpanId(): string { return this.segment.root.spanId; }
  get startMs(): number { return this.segment.root.startMs; }
  get closed(): boolean { return this.done; }

  /** Sets attributes on the root span. */
  setAttrs(attrs: Attrs): void {
    if (this.done) return;
    Object.assign(this.segment.root.attributes, attrs);
  }

  /** Marks the root span as failed. */
  markError(attrs: Attrs = {}): void {
    if (this.done) return;
    this.segment.root.status = "error";
    Object.assign(this.segment.root.attributes, attrs);
  }

  /** Adds one complete child of the root. Returns its spanId, or null when it was not kept. */
  addSpan(input: ChildSpanInput): string | null {
    if (this.done) return null;
    const segment = this.segment;
    if (segment.children.length + 1 >= this.recorder.maxSpans) {
      segment.dropped += 1;
      return null;
    }
    const span: SpanData = {
      traceId: segment.traceId,
      spanId: this.recorder.newSpanId(),
      parentSpanId: segment.root.spanId,
      name: input.name,
      startMs: Math.min(input.startMs, input.endMs),
      endMs: input.endMs,
      attributes: { ...(input.attributes ?? {}) },
      events: input.events ?? [],
      links: [],
      status: input.status ?? "ok",
    };
    segment.children.push(span);
    return span.spanId;
  }

  /** Ends the root span, decides and writes. */
  end(options: { status?: "ok" | "error"; attrs?: Attrs; endMs?: number } = {}): void {
    if (this.done) return;
    this.done = true;
    if (options.attrs) Object.assign(this.segment.root.attributes, options.attrs);
    if (options.status === "error") this.segment.root.status = "error";
    this.recorder.finish(this, this.segment, { endMs: options.endMs ?? this.recorder.now(), partial: false });
  }

  /** @internal The recorder closes a trace that it dropped or wrote as partial. */
  close(): void { this.done = true; }

  /** @internal */
  current(): Segment { return this.segment; }

  /** @internal The part so far was written as partial: continue in a new trace linked to it. */
  continueWith(segment: Segment): void { this.segment = segment; }
}

export class TelemetryRecorder {
  readonly dir: string;
  readonly maxSpans: number;
  private readonly maxAgeMs: number;
  private readonly maxOpen: number;
  private readonly settingsOf: () => TelemetrySettingsDto;
  private readonly clock: () => number;
  private readonly hex: (bytes: number) => string;
  private readonly serviceVersion: string;
  private readonly day: ((ms: number) => string) | undefined;
  private readonly writer: TelemetryWriter;
  private readonly open = new Set<TraceHandle>();
  private timers: NodeJS.Timeout[] = [];

  constructor(options: TelemetryRecorderOptions) {
    this.dir = options.dir;
    this.settingsOf = options.settings;
    this.clock = options.now ?? Date.now;
    this.hex = options.randomHex ?? ((bytes) => randomBytes(bytes).toString("hex"));
    this.serviceVersion = options.serviceVersion ?? "0";
    this.day = options.localDay;
    this.maxSpans = options.maxSpans ?? TRACE_MAX_SPANS;
    this.maxAgeMs = options.maxAgeMs ?? TRACE_MAX_AGE_MS;
    this.maxOpen = options.maxOpenTraces ?? MAX_OPEN_TRACES;
    this.writer = new TelemetryWriter({
      dir: options.dir, ...(options.localDay ? { localDay: options.localDay } : {}),
      ...(options.maxFileBytes ? { maxFileBytes: options.maxFileBytes } : {}),
    });
    this.writer.onNewFile = () => { this.rotate(); };
  }

  now(): number { return this.clock(); }
  newSpanId(): string { return this.hex(8); }
  settings(): TelemetrySettingsDto { return this.settingsOf(); }
  writeFailures(): number { return this.writer.failures; }
  openTraces(): number { return this.open.size; }

  /** Starts a trace. Null when the switch is off (nothing is recorded or kept). */
  startTrace(kind: TraceKind, rootName: string, attrs: Attrs = {}, options: { startMs?: number } = {}): TraceHandle | null {
    try {
      const settings = this.settingsOf();
      if (!settings.enabled) return null;
      this.sweep();
      this.makeRoom();
      const handle = new TraceHandle(this, kind, this.newSegment(kind, rootName, attrs, options.startMs ?? this.clock(), [], settings));
      this.open.add(handle);
      return handle;
    } catch {
      return null;
    }
  }

  private newSegment(kind: TraceKind, name: string, attrs: Attrs, startMs: number, links: SpanLink[], settings: TelemetrySettingsDto): Segment {
    const traceId = this.hex(16);
    const rate = sampleRateFor(settings, kind);
    return {
      traceId,
      root: {
        traceId, spanId: this.hex(8), parentSpanId: null, name, startMs, endMs: startMs,
        attributes: { ...attrs }, events: [], links, status: "ok",
      },
      children: [],
      sampled: headSampled(traceId, rate),
      rate,
      dropped: 0,
    };
  }

  /** @internal Decides and writes one segment. */
  finish(handle: TraceHandle, segment: Segment, options: { endMs: number; partial: boolean; onlyKept?: boolean }): void {
    this.open.delete(handle);
    try {
      const settings = this.settingsOf();
      if (!settings.enabled) return;
      segment.root.endMs = Math.max(segment.root.startMs, options.endMs);
      if (segment.dropped) segment.root.attributes["plc.dropped_spans"] = segment.dropped;
      if (options.partial) segment.root.attributes["plc.partial"] = true;
      const reason = this.decide(handle.kind, segment, settings);
      if (!reason) return;
      if (options.onlyKept && reason === "slow") return;
      const line = encodeTraceLine({
        resource: {
          "service.name": "plc-daemon",
          "service.version": this.serviceVersion,
          "plc.telemetry.schema": TELEMETRY_SCHEMA_VERSION,
          "plc.sample.reason": reason,
          "plc.sample.rate": segment.rate / 100,
        },
        spans: [segment.root, ...segment.children],
      });
      this.writer.append(line, segment.root.endMs);
    } catch {
      // Telemetry never breaks the caller.
    }
  }

  private decide(kind: TraceKind, segment: Segment, settings: TelemetrySettingsDto): SampleReason | null {
    if (segment.sampled) return "head";
    const spans = [segment.root, ...segment.children];
    if (spans.some((span) => span.status === "error")) return "error";
    const slow = settings.slowMs;
    const rootLimit = kind === "lead_turn" ? slow.leadTurn : slow.run;
    if (segment.root.endMs - segment.root.startMs > rootLimit) return "slow";
    for (const span of segment.children) {
      const took = span.endMs - span.startMs;
      if (MODEL_SPANS.has(span.name) && took > slow.modelCall) return "slow";
      if (TOOL_SPANS.has(span.name) && took > slow.toolCall) return "slow";
    }
    return null;
  }

  /** The 2-hour limit: write the part so far as partial and continue in a new trace with a span link. */
  sweep(): void {
    const now = this.clock();
    let settings: TelemetrySettingsDto;
    try {
      settings = this.settingsOf();
    } catch {
      return;
    }
    for (const handle of [...this.open]) {
      const segment = handle.current();
      if (now - segment.root.startMs < this.maxAgeMs) continue;
      this.finish(handle, segment, { endMs: now, partial: true });
      const { "plc.partial": _partial, "plc.dropped_spans": _dropped, ...attrs } = segment.root.attributes;
      handle.continueWith(this.newSegment(handle.kind, segment.root.name, attrs, now,
        [{ traceId: segment.traceId, spanId: segment.root.spanId }], settings));
      this.open.add(handle);
    }
  }

  private makeRoom(): void {
    while (this.open.size >= this.maxOpen) {
      const oldest = [...this.open].sort((a, b) => a.startMs - b.startMs);
      const unsampled = oldest.find((handle) => !handle.current().sampled);
      if (unsampled) {
        this.open.delete(unsampled);
        unsampled.close();
        continue;
      }
      const first = oldest[0]!;
      first.close();
      this.finish(first, first.current(), { endMs: this.clock(), partial: true });
    }
  }

  /** Deletes old files by the retention settings. */
  rotate(): string[] {
    try {
      const { retention } = this.settingsOf();
      return rotateTelemetryFiles(this.dir, retention, this.clock(), {
        ...(this.day ? { localDay: this.day } : {}), keepPath: this.writer.currentPath(),
      });
    } catch {
      return [];
    }
  }

  /** Rotation now and every hour, the age sweep every minute. Timers do not keep the process alive. */
  start(): void {
    if (this.timers.length) return;
    this.rotate();
    const sweep = setInterval(() => this.sweep(), SWEEP_INTERVAL_MS);
    const rotate = setInterval(() => this.rotate(), ROTATE_INTERVAL_MS);
    sweep.unref();
    rotate.unref();
    this.timers = [sweep, rotate];
  }

  /** Process exit: open traces are written as partial when the head decision kept them or they have an error. */
  shutdown(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    const now = this.clock();
    for (const handle of [...this.open]) {
      handle.close();
      this.finish(handle, handle.current(), { endMs: now, partial: true, onlyKept: true });
    }
  }
}

let active: TelemetryRecorder | null = null;

/** The daemon installs its one recorder at start. Tests install their own and remove it with null. */
export function installTelemetry(recorder: TelemetryRecorder | null): void {
  active = recorder;
}

/** The recorder, or null when none is installed (the CLI, tests, other processes). */
export function activeTelemetry(): TelemetryRecorder | null {
  return active;
}

export function telemetryDir(): string {
  return join(dataDir(), TELEMETRY_DIR_NAME);
}
