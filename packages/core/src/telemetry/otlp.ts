// The span model of PLC's local telemetry and its OTLP/JSON encoding (docs/telemetry-design.md section 4.2).
//
// One file line is one whole trace: an OTLP ExportTraceServiceRequest encoded as JSON (the OTLP/HTTP JSON body), so a
// line can be POSTed to /v1/traces of Jaeger or Tempo as it is. Rules (OTLP spec):
//   - traceId is 32 hex characters, spanId 16;
//   - times are nanoseconds since the epoch (UTC) as decimal strings;
//   - attributes are {key, value: {stringValue | intValue | doubleValue | boolValue}}, intValue as a decimal string;
//   - status.code 1 is ok, 2 is error; no status.message (error text is never written).

export type AttrValue = string | number | boolean;
export type Attrs = Record<string, AttrValue>;

// Attributes that are always doubles, also when the value happens to be a whole number.
const DOUBLE_KEYS: ReadonlySet<string> = new Set(["cost.total", "plc.sample.rate"]);

export interface SpanEvent {
  name: string;
  timeMs: number;
  attributes: Attrs;
}

export interface SpanLink {
  traceId: string;
  spanId: string;
}

export interface SpanData {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  name: string;
  // Wall-clock milliseconds since the epoch. Fractions are kept (to the microsecond in the encoding).
  startMs: number;
  endMs: number;
  attributes: Attrs;
  events: SpanEvent[];
  links: SpanLink[];
  status: "ok" | "error";
}

export interface TraceLine {
  resource: Attrs;
  spans: SpanData[];
}

type OtlpValue = { stringValue: string } | { intValue: string } | { doubleValue: number } | { boolValue: boolean };
interface OtlpAttr { key: string; value: OtlpValue }

function encodeValue(key: string, value: AttrValue): OtlpValue {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "string") return { stringValue: value };
  if (Number.isInteger(value) && !DOUBLE_KEYS.has(key)) return { intValue: String(value) };
  return { doubleValue: value };
}

function encodeAttrs(attrs: Attrs): OtlpAttr[] {
  return Object.entries(attrs).map(([key, value]) => ({ key, value: encodeValue(key, value) }));
}

function decodeAttrs(list: unknown): Attrs {
  const attrs: Attrs = {};
  if (!Array.isArray(list)) return attrs;
  for (const entry of list) {
    const key = typeof entry?.key === "string" ? entry.key : null;
    const value = entry?.value;
    if (!key || !value || typeof value !== "object") continue;
    if (typeof value.stringValue === "string") attrs[key] = value.stringValue;
    else if (typeof value.boolValue === "boolean") attrs[key] = value.boolValue;
    else if (value.intValue !== undefined) attrs[key] = Number(value.intValue);
    else if (typeof value.doubleValue === "number") attrs[key] = value.doubleValue;
  }
  return attrs;
}

/** Milliseconds (with fractions) to OTLP nanoseconds as a decimal string. */
export function msToNanos(ms: number): string {
  const whole = Math.floor(ms);
  const micros = Math.round((ms - whole) * 1000);
  return (BigInt(whole) * 1_000_000n + BigInt(micros) * 1_000n).toString();
}

export function nanosToMs(nanos: unknown): number {
  if (typeof nanos !== "string" && typeof nanos !== "number") return 0;
  try {
    const value = BigInt(nanos);
    return Number(value / 1_000n) / 1000;
  } catch {
    return 0;
  }
}

/** One file line (without the newline). */
export function encodeTraceLine(line: TraceLine): string {
  return JSON.stringify({
    resourceSpans: [{
      resource: { attributes: encodeAttrs(line.resource) },
      scopeSpans: [{
        scope: { name: "plc" },
        spans: line.spans.map((span) => ({
          traceId: span.traceId,
          spanId: span.spanId,
          ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
          name: span.name,
          // SPAN_KIND_INTERNAL.
          kind: 1,
          startTimeUnixNano: msToNanos(span.startMs),
          endTimeUnixNano: msToNanos(span.endMs),
          attributes: encodeAttrs(span.attributes),
          ...(span.events.length ? {
            events: span.events.map((event) => ({
              name: event.name, timeUnixNano: msToNanos(event.timeMs), attributes: encodeAttrs(event.attributes),
            })),
          } : {}),
          ...(span.links.length ? { links: span.links.map((link) => ({ traceId: link.traceId, spanId: link.spanId })) } : {}),
          status: { code: span.status === "error" ? 2 : 1 },
        })),
      }],
    }],
  });
}

/** A file line back to the model. Lines that are not a trace give null. */
export function decodeTraceLine(text: string): TraceLine | null {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const resourceSpans = Array.isArray(parsed?.resourceSpans) ? parsed.resourceSpans : null;
  if (!resourceSpans?.length) return null;
  const resource = decodeAttrs(resourceSpans[0]?.resource?.attributes);
  const spans: SpanData[] = [];
  for (const group of resourceSpans) {
    for (const scope of Array.isArray(group?.scopeSpans) ? group.scopeSpans : []) {
      for (const span of Array.isArray(scope?.spans) ? scope.spans : []) {
        if (typeof span?.traceId !== "string" || typeof span?.spanId !== "string" || typeof span?.name !== "string") continue;
        spans.push({
          traceId: span.traceId,
          spanId: span.spanId,
          parentSpanId: typeof span.parentSpanId === "string" && span.parentSpanId ? span.parentSpanId : null,
          name: span.name,
          startMs: nanosToMs(span.startTimeUnixNano),
          endMs: nanosToMs(span.endTimeUnixNano),
          attributes: decodeAttrs(span.attributes),
          events: (Array.isArray(span.events) ? span.events : []).map((event: any) => ({
            name: String(event?.name ?? ""), timeMs: nanosToMs(event?.timeUnixNano), attributes: decodeAttrs(event?.attributes),
          })),
          links: (Array.isArray(span.links) ? span.links : [])
            .filter((link: any) => typeof link?.traceId === "string" && typeof link?.spanId === "string")
            .map((link: any) => ({ traceId: link.traceId, spanId: link.spanId })),
          status: span.status?.code === 2 ? "error" : "ok",
        });
      }
    }
  }
  return { resource, spans };
}
