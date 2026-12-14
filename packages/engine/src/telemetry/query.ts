// Queries over the local telemetry files (docs/telemetry-design.md section 7). One function, two entry points: the
// operation telemetry.query (POST /v1/actions/telemetry/lead/query, which `plc telemetry` calls) and Lead's read-only
// tool query_telemetry. Both call runTelemetryQuery.
//
// - Reads only the JSONL files under <data dir>/telemetry/. Files are picked by the local date in their name, one day
//   more on each side (the time zone may have changed), then spans are filtered by their UTC times.
// - Default window: 7 days. At most 50 rows.
// - The files hold sampled data: every answer says which sample rates apply. Token totals of a ticket are in the ledger
//   (items.total_tokens, ADR 0001), not here.
import { readFileSync } from "node:fs";
import { renderTrace } from "@earendil-works/pi-telemetry/render";
import type { StoredSpan } from "@earendil-works/pi-telemetry";
import {
  decodeTraceLine, listTelemetryFiles, localDay as systemLocalDay, shiftDay, type SpanData, type TraceLine,
} from "@pi-lead-child/core";
import {
  TELEMETRY_LIMITS, type TelemetryCoverageDto, type TelemetryOwnerDto, type TelemetryQueryRequest, type TelemetryQueryResult,
  type TelemetrySettingsDto, type TelemetrySlowRowDto, type TelemetrySummaryDto, type TelemetryTokensRowDto,
} from "@pi-lead-child/protocol";

export const TELEMETRY_DEFAULT_SINCE = "7d";
export const TELEMETRY_DEFAULT_LIMIT = 10;
const MODEL_SPANS: ReadonlySet<string> = new Set(["pi.ai.request", "plc.model.call"]);

export interface TelemetryQueryDeps {
  dir: string;
  settings: TelemetrySettingsDto;
  now: number;
  // From the daemon's recorder; 0 when there is none (tests, a daemon without telemetry).
  writeFailures: number;
  openTraces: number;
  localDay?: (ms: number) => string;
}

/** "90m", "24h", "7d" to milliseconds. Anything else is an error. */
export function parseSince(since: string): number {
  const match = /^([1-9][0-9]{0,3})([mhd])$/.exec(since);
  if (!match) throw new Error(`since must look like 90m, 24h or 7d, not ${since}`);
  const unit = match[2] === "m" ? 60_000 : match[2] === "h" ? 3_600_000 : 86_400_000;
  return Number(match[1]) * unit;
}

/** What is on disk now, with the settings. */
export function telemetrySummary(deps: TelemetryQueryDeps): TelemetrySummaryDto {
  const files = listTelemetryFiles(deps.dir);
  const days = [...new Set(files.map((file) => file.day))];
  return {
    settings: deps.settings,
    usage: {
      totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
      files: files.length,
      days: days.length,
      oldestDay: days[0] ?? null,
      writeFailures: deps.writeFailures,
      openTraces: deps.openTraces,
    },
  };
}

// Every trace line in the files that can hold spans from `sinceMs` on.
function* traceLines(deps: TelemetryQueryDeps, sinceMs: number): Generator<TraceLine> {
  const day = deps.localDay ?? systemLocalDay;
  const first = shiftDay(day(sinceMs), -1);
  const last = shiftDay(day(deps.now), 1);
  for (const file of listTelemetryFiles(deps.dir)) {
    if (file.day < first || file.day > last) continue;
    let text: string;
    try {
      text = readFileSync(file.path, "utf8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      const line = decodeTraceLine(raw);
      if (line?.spans.length) yield line;
    }
  }
}

function rootOf(line: TraceLine): SpanData {
  return line.spans.find((span) => span.parentSpanId === null) ?? line.spans[0]!;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function ownerOf(root: SpanData): TelemetryOwnerDto {
  const attrs = root.attributes;
  const run = root.name === "plc.run";
  return {
    kind: run ? "run" : "lead_turn",
    traceId: root.traceId,
    runId: run && typeof attrs["plc.run.id"] === "number" ? attrs["plc.run.id"] : null,
    ticketId: run && typeof attrs["plc.ticket.id"] === "number" ? attrs["plc.ticket.id"] : null,
    role: typeof attrs["plc.run.role"] === "string" ? attrs["plc.run.role"] : null,
    runtime: typeof attrs["plc.runtime"] === "string" ? attrs["plc.runtime"] : null,
  };
}

function matches(owner: TelemetryOwnerDto, request: TelemetryQueryRequest): boolean {
  if (request.runId !== undefined && owner.runId !== request.runId) return false;
  if (request.ticketId !== undefined && owner.ticketId !== request.ticketId) return false;
  return true;
}

function coverage(settings: TelemetrySettingsDto, sinceMs: number): TelemetryCoverageDto {
  const rate = settings.sampleRate;
  return {
    sampleRate: rate,
    sinceIso: new Date(sinceMs).toISOString(),
    note: `采样过的数据：Lead 回合 ${rate.leadTurn}%、执行者 ${rate.executorRun}%、核查员 ${rate.reviewerRun}%，`
      + "出错的和慢的一律保留，没被采样的不在里面。工单的 token 总数以账本为准。",
  };
}

function iso(ms: number): string {
  return new Date(Math.round(ms)).toISOString();
}

function slowest(request: TelemetryQueryRequest, deps: TelemetryQueryDeps, sinceMs: number, limit: number): TelemetrySlowRowDto[] {
  const kind = request.kind ?? "model";
  const rows: TelemetrySlowRowDto[] = [];
  for (const line of traceLines(deps, sinceMs)) {
    const root = rootOf(line);
    const owner = ownerOf(root);
    if (!matches(owner, request)) continue;
    for (const span of line.spans) {
      if (span.startMs < sinceMs) continue;
      const wanted = kind === "model" ? MODEL_SPANS.has(span.name) : span.name === "plc.tool";
      if (!wanted) continue;
      const name = kind === "model" ? span.attributes.model : span.attributes["plc.tool.name"];
      rows.push({
        durationMs: Math.round(span.endMs - span.startMs),
        startedAt: iso(span.startMs),
        name: typeof name === "string" ? name : "unknown",
        spanName: span.name,
        timing: span.attributes["plc.timing"] === "measured" ? "measured" : "observed",
        isError: span.status === "error",
        owner,
      });
    }
  }
  return rows.sort((a, b) => b.durationMs - a.durationMs).slice(0, limit);
}

function tokens(request: TelemetryQueryRequest, deps: TelemetryQueryDeps, sinceMs: number, limit: number): TelemetryTokensRowDto[] {
  // A Lead turn is one trace. A Run can be several traces (one per process, and the 2-hour continuations): sum by Run.
  const groups = new Map<string, TelemetryTokensRowDto>();
  for (const line of traceLines(deps, sinceMs)) {
    const root = rootOf(line);
    if (root.startMs < sinceMs) continue;
    const owner = ownerOf(root);
    if (!matches(owner, request)) continue;
    const key = owner.kind === "run" && owner.runId !== null ? `run:${owner.runId}` : `trace:${owner.traceId}`;
    const row = groups.get(key) ?? {
      owner, startedAt: iso(root.startMs), calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0,
    };
    if (iso(root.startMs) < row.startedAt) row.startedAt = iso(root.startMs);
    const calls = line.spans.filter((span) => MODEL_SPANS.has(span.name));
    // Claude Code and Codex: the totals are on the root (there is no span per call).
    const sources = calls.length ? calls : root.attributes["usage.output"] !== undefined ? [root] : [];
    row.calls += calls.length;
    for (const span of sources) {
      row.input += num(span.attributes["usage.input"]);
      row.output += num(span.attributes["usage.output"]);
      row.cacheRead += num(span.attributes["usage.cache_read"]);
      row.cacheWrite += num(span.attributes["usage.cache_write"]);
      row.costUsd += num(span.attributes["cost.total"]);
    }
    groups.set(key, row);
  }
  const total = (row: TelemetryTokensRowDto) => row.input + row.output + row.cacheRead + row.cacheWrite;
  return [...groups.values()]
    .filter((row) => total(row) > 0)
    .map((row) => ({ ...row, costUsd: Math.round(row.costUsd * 1e6) / 1e6 }))
    .sort((a, b) => total(b) - total(a))
    .slice(0, limit);
}

function storedSpan(span: SpanData): StoredSpan {
  return {
    id: span.spanId,
    traceId: span.traceId,
    ...(span.parentSpanId ? { parentId: span.parentSpanId } : {}),
    name: span.name,
    startedMs: span.startMs,
    endedMs: span.endMs,
    attributes: span.attributes,
    events: span.events,
    links: span.links,
    status: span.status === "error" ? { status: "error" } : { status: "ok" },
  };
}

function trace(traceId: string, deps: TelemetryQueryDeps): TelemetryQueryResult {
  const spans: SpanData[] = [];
  // A trace id is unique; search every file, newest first.
  for (const file of listTelemetryFiles(deps.dir).reverse()) {
    let text: string;
    try {
      text = readFileSync(file.path, "utf8");
    } catch {
      continue;
    }
    if (!text.includes(traceId)) continue;
    for (const raw of text.split("\n")) {
      if (!raw.includes(traceId)) continue;
      const line = decodeTraceLine(raw);
      for (const span of line?.spans ?? []) if (span.traceId === traceId) spans.push(span);
    }
    if (spans.length) break;
  }
  return { query: "trace", traceId, found: spans.length > 0, spans: spans.length, tree: spans.length ? renderTrace(spans.map(storedSpan)) : "" };
}

/** The one query function. Throws an Error with a readable message for a bad request. */
export function runTelemetryQuery(request: TelemetryQueryRequest, deps: TelemetryQueryDeps): TelemetryQueryResult {
  if (request.query === "status") return { query: "status", summary: telemetrySummary(deps) };
  if (request.query === "trace") {
    if (!request.traceId) throw new Error("trace needs traceId (32 hex characters)");
    return trace(request.traceId, deps);
  }
  const sinceMs = deps.now - parseSince(request.since ?? TELEMETRY_DEFAULT_SINCE);
  const limit = Math.min(request.limit ?? TELEMETRY_DEFAULT_LIMIT, TELEMETRY_LIMITS.queryLimit.max);
  if (request.query === "slowest") {
    return { query: "slowest", kind: request.kind ?? "model", rows: slowest(request, deps, sinceMs, limit), coverage: coverage(deps.settings, sinceMs) };
  }
  return { query: "tokens", rows: tokens(request, deps, sinceMs, limit), coverage: coverage(deps.settings, sinceMs) };
}

/** Plain text of a result, for the CLI and for Lead. */
export function telemetryResultText(result: TelemetryQueryResult): string {
  const owner = (o: TelemetryOwnerDto) => (o.kind === "run"
    ? `Run ${o.runId ?? "?"}（工单 #${o.ticketId ?? "?"}，${o.role ?? "?"}，${o.runtime ?? "?"}）`
    : `Lead 回合 ${o.traceId.slice(0, 8)}`);
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
  switch (result.query) {
    case "status": {
      const { settings, usage } = result.summary;
      const rate = settings.sampleRate;
      const slow = settings.slowMs;
      return [
        `遥测：${settings.enabled ? "开" : "关"}`,
        `采样率：Lead 回合 ${rate.leadTurn}%，执行者 ${rate.executorRun}%，核查员 ${rate.reviewerRun}%（出错的和慢的一律保留）`,
        `慢阈值：模型调用 ${seconds(slow.modelCall)}，工具调用 ${seconds(slow.toolCall)}，Lead 回合 ${seconds(slow.leadTurn)}，执行 ${Math.round(slow.run / 60_000)} 分钟`,
        `保留：${settings.retention.days} 天，最多 ${settings.retention.maxTotalMb} MB`,
        `占用：${(usage.totalBytes / 1024 / 1024).toFixed(1)} MB，${usage.files} 个文件，${usage.days} 天${usage.oldestDay ? `（最早 ${usage.oldestDay}）` : ""}`,
        `写盘失败：${usage.writeFailures} 次；内存里没结束的 trace：${usage.openTraces} 条`,
      ].join("\n");
    }
    case "trace":
      return result.found ? result.tree : `没有找到 trace ${result.traceId}（没被采样，或者已经轮转删掉了）。`;
    case "slowest":
      return [
        result.rows.length ? `最慢的${result.kind === "model" ? "模型调用" : "工具调用"}：` : `没有${result.kind === "model" ? "模型调用" : "工具调用"}的记录。`,
        ...result.rows.map((row, index) => `${index + 1}. ${seconds(row.durationMs)}  ${row.name}  ${owner(row.owner)}  ${row.timing}`
          + `${row.isError ? "  出错" : ""}  ${row.startedAt}  trace ${row.owner.traceId}`),
        result.coverage.note,
      ].join("\n");
    case "tokens":
      return [
        result.rows.length ? "最费 token 的回合：" : "没有 token 的记录。",
        ...result.rows.map((row, index) => `${index + 1}. ${owner(row.owner)}  输入 ${row.input}  输出 ${row.output}  缓存读 ${row.cacheRead}`
          + `  缓存写 ${row.cacheWrite}  成本 $${row.costUsd}  ${row.calls ? `${row.calls} 次调用` : "整次执行"}  ${row.startedAt}`),
        result.coverage.note,
      ].join("\n");
  }
}
