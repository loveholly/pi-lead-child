// Local telemetry (docs/telemetry-design.md sections 7 and 8; protocol's telemetry.ts). Three operations:
//   - telemetry_settings.set: the switch, the three sample rates, the four slow thresholds and the retention. lead_allowed,
//     changes rules (a settings-page option): refused in a turn that read external content. Applies at once: new traces
//     use the new rates, and retention is checked right after the change.
//   - telemetry_settings.summary: the settings and what is on disk. Read-only.
//   - telemetry.query: slowest calls, turns that used the most tokens, one trace as a call tree, or status. Read-only.
//     `plc telemetry` calls it through the page route; Lead's tool query_telemetry calls the same function.
import {
  TELEMETRY_RESOURCE, mergeTelemetrySettings,
  type SetTelemetrySettingsRequest, type TelemetryQueryRequest, type TelemetryQueryResult, type TelemetrySettingsDto, type TelemetrySummaryDto,
} from "@pi-lead-child/protocol";
import { activeTelemetry, telemetryDir } from "@pi-lead-child/core";
import { getTelemetrySettings, publishGatewayEvent, writeTelemetrySettings, type Db } from "@pi-lead-child/store";
import { AVAILABLE } from "../ticket-actions/types.js";
import { runTelemetryQuery, telemetryResultText, telemetrySummary, type TelemetryQueryDeps } from "../telemetry/query.js";
import { UiActionError, type UiActionDefinition, type UiActionTargetKind } from "./types.js";

export const TELEMETRY_WHERE = "设置 → 诊断，或者会话里直接告诉 Lead";

/** The query inputs from the daemon's recorder (or the data directory when none is installed). */
export function telemetryQueryDeps(db: Db): TelemetryQueryDeps {
  const recorder = activeTelemetry();
  return {
    dir: recorder?.dir ?? telemetryDir(),
    settings: getTelemetrySettings(db),
    now: recorder?.now() ?? Date.now(),
    writeFailures: recorder?.writeFailures() ?? 0,
    openTraces: recorder?.openTraces() ?? 0,
  };
}

/** The one query function behind both entry points. */
export function queryTelemetry(db: Db, request: TelemetryQueryRequest): TelemetryQueryResult {
  try {
    return runTelemetryQuery(request, telemetryQueryDeps(db));
  } catch (error) {
    throw new UiActionError("invalid_input", error instanceof Error ? error.message : String(error));
  }
}

export interface TelemetrySettingsChange {
  changed: boolean;
  before: TelemetrySettingsDto;
  settings: TelemetrySettingsDto;
}

function words(settings: TelemetrySettingsDto): string {
  const rate = settings.sampleRate;
  return `${settings.enabled ? "开着" : "关着"}；采样率 Lead 回合 ${rate.leadTurn}%、执行者 ${rate.executorRun}%、核查员 ${rate.reviewerRun}%；`
    + `慢阈值 模型调用 ${settings.slowMs.modelCall} ms、工具调用 ${settings.slowMs.toolCall} ms、Lead 回合 ${settings.slowMs.leadTurn} ms、执行 ${settings.slowMs.run} ms；`
    + `保留 ${settings.retention.days} 天、最多 ${settings.retention.maxTotalMb} MB`;
}

export const TELEMETRY_SETTINGS_TARGET: UiActionTargetKind<TelemetrySettingsDto> = {
  type: "telemetry_settings",
  label: "本机遥测的设置",
  idHint: "lead",
  load: (env, id) => (id === "lead" ? getTelemetrySettings(env.db) : null),
  name: () => "本机遥测的设置",
  describe: (settings) => ({
    ...settings,
    words: `本机遥测：${words(settings)}。只记数字和类别（模型、耗时、token、工具名、错误类别），不记提示词、回复和工具参数。`,
  }),
};

export const TELEMETRY_TARGET: UiActionTargetKind<{ id: "lead" }> = {
  type: "telemetry",
  label: "本机遥测的数据",
  idHint: "lead",
  load: (_env, id) => (id === "lead" ? { id: "lead" } : null),
  name: () => "本机遥测的数据",
  describe: () => ({ words: "数据目录下 telemetry/ 里按天的 OTLP JSON 文件：每次模型调用、工具调用的耗时和 token，采样过。" }),
};

export const TELEMETRY_SETTINGS_ACTIONS = {
  set: {
    target: "telemetry_settings", id: "set", label: "改本机遥测的设置", scope: "tickets:create",
    permission: "lead_allowed", changesRules: true, external: false, irreversible: false,
    where: TELEMETRY_WHERE,
    hint: "只写要改的字段：enabled（总开关），sampleRate.leadTurn / executorRun / reviewerRun（0 到 100 的整数百分比，0 是只留出错的和慢的），"
      + "slowMs.modelCall / toolCall / leadTurn / run（毫秒），retention.days（1 到 90）、retention.maxTotalMb（50 到 5000）。"
      + "要查一次执行为什么慢、想看全部执行时，把 executorRun、reviewerRun 调到 100（执行一天只有几十次）。用户说了就照用户说的。",
    defaultReason: "改了本机遥测的设置",
    available: () => AVAILABLE,
    run: (run): TelemetrySettingsChange => {
      const before = run.target;
      const settings = mergeTelemetrySettings(before, run.input as SetTelemetrySettingsRequest);
      if (JSON.stringify(settings) === JSON.stringify(before)) return { changed: false, before, settings: before };
      writeTelemetrySettings(run.db, settings);
      // New retention applies at once (new rates apply to the next trace without this).
      activeTelemetry()?.rotate();
      publishGatewayEvent(run.db, { type: "snapshot.required", requiredScope: "tickets:view", payload: { resource: TELEMETRY_RESOURCE } });
      return { changed: true, before, settings: getTelemetrySettings(run.db) };
    },
    forLead: (_run, result) => {
      const change = result as TelemetrySettingsChange;
      return change.changed
        ? { result: "updated", settings: change.settings, next: `已经保存：${words(change.settings)}。新开始的 trace 用新的采样率。` }
        : { result: "unchanged", settings: change.settings };
    },
    detail: (_run, result) => {
      const change = result as TelemetrySettingsChange;
      return { before: change.before, after: change.settings };
    },
  },
  summary: {
    target: "telemetry_settings", id: "summary", label: "看本机遥测的设置和占用", scope: "tickets:view",
    permission: "lead_allowed", changesRules: false, external: false, irreversible: false, readOnly: true,
    where: TELEMETRY_WHERE,
    hint: "看本机遥测的设置（开关、采样率、慢阈值、保留）和磁盘占用（MB、文件数、天数、写盘失败次数）。只读。",
    defaultReason: "看本机遥测的设置",
    available: () => AVAILABLE,
    run: (run): TelemetrySummaryDto => telemetrySummary(telemetryQueryDeps(run.db)),
    forLead: (_run, result) => result,
  },
} satisfies Record<string, UiActionDefinition<TelemetrySettingsDto, any>>;

export const TELEMETRY_ACTIONS = {
  query: {
    target: "telemetry", id: "query", label: "查本机遥测", scope: "tickets:view",
    permission: "lead_allowed", changesRules: false, external: false, irreversible: false, readOnly: true,
    where: TELEMETRY_WHERE,
    hint: "和 query_telemetry 工具同一个函数。query：slowest（最慢的调用，kind=model|tool）、tokens（最费 token 的回合）、"
      + "trace（traceId 的调用树）、status。可按 runId、ticketId 过滤，since 写 90m、24h、7d（缺省 7d），limit 最多 50。",
    defaultReason: "查本机遥测",
    available: () => AVAILABLE,
    run: (run): TelemetryQueryResult => queryTelemetry(run.db, run.input as TelemetryQueryRequest),
    forLead: (_run, result) => ({ ...(result as TelemetryQueryResult), text: telemetryResultText(result as TelemetryQueryResult) }),
  },
} satisfies Record<string, UiActionDefinition<{ id: "lead" }, any>>;
