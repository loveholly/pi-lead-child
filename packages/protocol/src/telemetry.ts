// Local telemetry: model and tool call timings and tokens on disk (docs/telemetry-design.md, user 2026-12-11).
//
// - Settings: one kv row (telemetry.settings), shared by all devices (store's telemetry-settings.ts). A missing or broken
//   field reads as its default.
// - Operations (engine's ui-actions/telemetry.ts): telemetry_settings.set (lead_allowed, changes rules: it is a
//   settings-page option), telemetry_settings.summary (read-only), telemetry.query (read-only; the Lead tool
//   query_telemetry and `plc telemetry` call the same function).
// - The data is numbers and categories only: no prompt, reply, tool argument, tool result or error text.
// This file does not import index.ts (index.ts re-exports from here).
import { Type, type Static, type TProperties } from "typebox";

const StrictObject = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

export const TELEMETRY_RESOURCE = "telemetry";

export const TELEMETRY_LIMITS = {
  sampleRate: { min: 0, max: 100 },
  // Slow thresholds: 1 second to 24 hours.
  slowMs: { min: 1_000, max: 86_400_000 },
  retentionDays: { min: 1, max: 90 },
  maxTotalMb: { min: 50, max: 5_000 },
  queryLimit: { max: 50 },
} as const;

const Rate = Type.Integer({ minimum: TELEMETRY_LIMITS.sampleRate.min, maximum: TELEMETRY_LIMITS.sampleRate.max });
const SlowMs = Type.Integer({ minimum: TELEMETRY_LIMITS.slowMs.min, maximum: TELEMETRY_LIMITS.slowMs.max });
const Days = Type.Integer({ minimum: TELEMETRY_LIMITS.retentionDays.min, maximum: TELEMETRY_LIMITS.retentionDays.max });
const Mb = Type.Integer({ minimum: TELEMETRY_LIMITS.maxTotalMb.min, maximum: TELEMETRY_LIMITS.maxTotalMb.max });

export const TelemetrySettingsSchema = StrictObject({
  enabled: Type.Boolean(),
  // Whole percentages, per root kind. 0 keeps only the traces with an error or a slow part.
  sampleRate: StrictObject({ leadTurn: Rate, executorRun: Rate, reviewerRun: Rate }),
  slowMs: StrictObject({ modelCall: SlowMs, toolCall: SlowMs, leadTurn: SlowMs, run: SlowMs }),
  retention: StrictObject({ days: Days, maxTotalMb: Mb }),
});
export type TelemetrySettingsDto = Static<typeof TelemetrySettingsSchema>;

export const DEFAULT_TELEMETRY_SETTINGS: TelemetrySettingsDto = {
  enabled: true,
  sampleRate: { leadTurn: 10, executorRun: 10, reviewerRun: 10 },
  slowMs: { modelCall: 60_000, toolCall: 120_000, leadTurn: 120_000, run: 1_800_000 },
  retention: { days: 14, maxTotalMb: 500 },
};

function intIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** The settings from a stored or received value. Each field that is missing or out of range reads as its default. */
export function normalizeTelemetrySettings(value: unknown): TelemetrySettingsDto {
  const root = record(value);
  const rate = record(root.sampleRate);
  const slow = record(root.slowMs);
  const keep = record(root.retention);
  const d = DEFAULT_TELEMETRY_SETTINGS;
  const r = TELEMETRY_LIMITS.sampleRate;
  const s = TELEMETRY_LIMITS.slowMs;
  return {
    enabled: typeof root.enabled === "boolean" ? root.enabled : d.enabled,
    sampleRate: {
      leadTurn: intIn(rate.leadTurn, r.min, r.max, d.sampleRate.leadTurn),
      executorRun: intIn(rate.executorRun, r.min, r.max, d.sampleRate.executorRun),
      reviewerRun: intIn(rate.reviewerRun, r.min, r.max, d.sampleRate.reviewerRun),
    },
    slowMs: {
      modelCall: intIn(slow.modelCall, s.min, s.max, d.slowMs.modelCall),
      toolCall: intIn(slow.toolCall, s.min, s.max, d.slowMs.toolCall),
      leadTurn: intIn(slow.leadTurn, s.min, s.max, d.slowMs.leadTurn),
      run: intIn(slow.run, s.min, s.max, d.slowMs.run),
    },
    retention: {
      days: intIn(keep.days, TELEMETRY_LIMITS.retentionDays.min, TELEMETRY_LIMITS.retentionDays.max, d.retention.days),
      maxTotalMb: intIn(keep.maxTotalMb, TELEMETRY_LIMITS.maxTotalMb.min, TELEMETRY_LIMITS.maxTotalMb.max, d.retention.maxTotalMb),
    },
  };
}

// telemetry_settings.set input (POST /v1/actions/telemetry_settings/lead/set): only the fields to change.
export const SetTelemetrySettingsRequestSchema = StrictObject({
  enabled: Type.Optional(Type.Boolean()),
  sampleRate: Type.Optional(StrictObject({
    leadTurn: Type.Optional(Rate), executorRun: Type.Optional(Rate), reviewerRun: Type.Optional(Rate),
  })),
  slowMs: Type.Optional(StrictObject({
    modelCall: Type.Optional(SlowMs), toolCall: Type.Optional(SlowMs), leadTurn: Type.Optional(SlowMs), run: Type.Optional(SlowMs),
  })),
  retention: Type.Optional(StrictObject({ days: Type.Optional(Days), maxTotalMb: Type.Optional(Mb) })),
});
export type SetTelemetrySettingsRequest = Static<typeof SetTelemetrySettingsRequestSchema>;

/** The settings with a change applied. */
export function mergeTelemetrySettings(current: TelemetrySettingsDto, change: SetTelemetrySettingsRequest): TelemetrySettingsDto {
  return normalizeTelemetrySettings({
    enabled: change.enabled ?? current.enabled,
    sampleRate: { ...current.sampleRate, ...change.sampleRate },
    slowMs: { ...current.slowMs, ...change.slowMs },
    retention: { ...current.retention, ...change.retention },
  });
}

// What is on disk now (telemetry_settings.summary and `plc telemetry status`).
export interface TelemetryUsageDto {
  totalBytes: number;
  files: number;
  // Distinct local dates that have a file.
  days: number;
  oldestDay: string | null;
  // Lines that this daemon process could not write since it started.
  writeFailures: number;
  // Traces still open in memory.
  openTraces: number;
}

export interface TelemetrySummaryDto {
  settings: TelemetrySettingsDto;
  usage: TelemetryUsageDto;
}

export const TELEMETRY_QUERIES = ["slowest", "tokens", "trace", "status"] as const;
export type TelemetryQueryName = typeof TELEMETRY_QUERIES[number];
export const TELEMETRY_SINCE_PATTERN = "^[1-9][0-9]{0,3}[mhd]$";
export const TELEMETRY_TRACE_ID_PATTERN = "^[0-9a-f]{32}$";

// telemetry.query input (POST /v1/actions/telemetry/lead/query, and the Lead tool query_telemetry).
export const TelemetryQueryRequestSchema = StrictObject({
  query: Type.Union([Type.Literal("slowest"), Type.Literal("tokens"), Type.Literal("trace"), Type.Literal("status")]),
  runId: Type.Optional(Type.Integer({ minimum: 1 })),
  ticketId: Type.Optional(Type.Integer({ minimum: 1 })),
  // 90m, 24h, 7d. Default 7d.
  since: Type.Optional(Type.String({ pattern: TELEMETRY_SINCE_PATTERN })),
  kind: Type.Optional(Type.Union([Type.Literal("model"), Type.Literal("tool")])),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: TELEMETRY_LIMITS.queryLimit.max })),
  traceId: Type.Optional(Type.String({ pattern: TELEMETRY_TRACE_ID_PATTERN })),
});
export type TelemetryQueryRequest = Static<typeof TelemetryQueryRequestSchema>;

// Where a call or a turn belongs.
export interface TelemetryOwnerDto {
  kind: "lead_turn" | "run";
  traceId: string;
  runId: number | null;
  ticketId: number | null;
  role: string | null;
  runtime: string | null;
}

export interface TelemetrySlowRowDto {
  durationMs: number;
  startedAt: string;
  // The model (model calls) or the tool name (tool calls).
  name: string;
  spanName: string;
  timing: "measured" | "observed";
  isError: boolean;
  owner: TelemetryOwnerDto;
}

export interface TelemetryTokensRowDto {
  owner: TelemetryOwnerDto;
  startedAt: string;
  // Model calls counted. Claude Code and Codex runs report the whole run as one row with calls = 0.
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
}

// The sampling that the answer is subject to: traces that were not kept are not in the files.
export interface TelemetryCoverageDto {
  sampleRate: TelemetrySettingsDto["sampleRate"];
  sinceIso: string;
  note: string;
}

export type TelemetryQueryResult =
  | { query: "slowest"; kind: "model" | "tool"; rows: TelemetrySlowRowDto[]; coverage: TelemetryCoverageDto }
  | { query: "tokens"; rows: TelemetryTokensRowDto[]; coverage: TelemetryCoverageDto }
  | { query: "trace"; traceId: string; found: boolean; spans: number; tree: string }
  | { query: "status"; summary: TelemetrySummaryDto };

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
