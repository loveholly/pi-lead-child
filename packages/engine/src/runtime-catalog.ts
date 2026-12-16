import { homedir } from "node:os";
import { projectRoot, tildeHome } from "@pi-lead-child/core";
import { addActivity } from "@pi-lead-child/store";
import type { Db } from "@pi-lead-child/store";
import { getItem } from "@pi-lead-child/store";
import type { RuntimeId } from "@pi-lead-child/core";
import {
  agentDefault, agentDefaultBlock, agentDefaultSkippedReason, describeAgentDefault, disabledModelFamilies, isRuntimeDisabled, modelFamilyLabel, runModelFamilyBlock, runtimeBlockedByModelFamily,
  runtimeAdapter, runtimeAdapters, runtimeDisabledReason, runtimeIds,
} from "@pi-lead-child/runtime";
import type { RuntimeCapabilities } from "@pi-lead-child/runtime";

// 内置 runtime 的优先顺序，在模块加载时从 registry 取一次。保留它是为了已有的脚本。
// 内核读 registry 的 runtimeIds()，它也包括之后登记的 runtime（工单 12）。
export const CHILD_RUNTIME_ORDER: readonly RuntimeId[] = runtimeIds();

export interface RuntimeCatalogEntry {
  id: RuntimeId;
  available: boolean;
  executable: string | null;
  defaultModel: string | null;
  models: string[];
  capabilities: RuntimeCapabilities;
  reason: string | null;
  // 用户在设置里停用了它（PLC_DISABLED_RUNTIMES，2026-10-19）。可执行文件在不在由 available 说明，两者无关。
  // 手写的目录（测试）可以不给，这时按环境变量判断。
  disabled?: boolean;
}

export interface RuntimeCatalog {
  entries: RuntimeCatalogEntry[];
}

export type RuntimeCatalogEnv = Record<string, string | undefined>;

export interface RuntimeCatalogProbe {
  findExecutable?: (id: RuntimeId) => string | null;
  env?: RuntimeCatalogEnv;
  cwd?: string;
}

export interface SelectChildRuntimeInput {
  requested?: RuntimeId | null;
  role?: "executor" | "reviewer";
  catalog?: RuntimeCatalog;
  env?: RuntimeCatalogEnv;
  // 健康账本（spec D2）：这个 runtime 的 profile 是否不可用。
  unavailable?: (runtime: RuntimeId) => boolean;
}

export interface SelectChildRuntimeResult {
  runtime: RuntimeId;
  // default：用户定的缺省执行者或核查员（设置 → 执行器，工单 #735）。和 env 一样只是缺省，不能用时跳过。
  source: "requested" | "default" | "env" | "catalog";
  fallbackFrom: RuntimeId | null;
  reason: string;
  // 用户定的缺省被停用的执行器或模型家族挡住、没用上：为什么（工单 #735）。记在工单上，不悄悄换。
  skippedDefault?: string;
}

function envList(env: RuntimeCatalogEnv, name: string): string[] {
  return (env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function modelsFor(runtime: RuntimeId, env: RuntimeCatalogEnv): string[] {
  const selected = runtimeAdapter(runtime).models.defaultModel(env);
  const specific = envList(env, `PLC_${runtime.toUpperCase()}_FALLBACK_MODELS`);
  const global = envList(env, "PLC_FALLBACK_MODELS");
  return [selected, ...specific, ...global].filter((model, index, all): model is string =>
    Boolean(model) && all.indexOf(model) === index,
  );
}

// 目录的条目、顺序、能力、默认模型和可执行文件都来自 registry 里的 adapter（工单 12）。
export function probeChildRuntimeCatalog(options: RuntimeCatalogProbe = {}): RuntimeCatalog {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? projectRoot();
  return {
    entries: runtimeAdapters().map((adapter) => {
      const { id } = adapter;
      const executable = options.findExecutable ? options.findExecutable(id) : adapter.locateExecutable(cwd);
      const models = modelsFor(id, env);
      return {
        id,
        available: Boolean(executable),
        executable,
        defaultModel: models[0] ?? null,
        models,
        capabilities: adapter.capabilities,
        reason: executable ? null : "executable not found",
        disabled: isRuntimeDisabled(id, env),
      };
    }),
  };
}

// 这个 runtime 是不是被用户停用了：目录里记着的，或者环境变量里现在的。
// 用户停用的模型家族（runtime 的 model-family.ts，工单 #647）也算：只能跑那一家的 runtime（Codex 在 GPT 停用时）。
// pi 能跑任何一家，不在这里算：它的缺省模型属于停用的一家时，自动选择跳过它（healthyEntries）；指定了模型的派发
// 由派发 gate 按 runtime 加模型再查一次（dispatch.ts 的 disabledHold，lead 的 spawnItemChild）。
export function catalogEntryDisabled(entry: RuntimeCatalogEntry, env: RuntimeCatalogEnv = process.env): boolean {
  return entry.disabled === true || isRuntimeDisabled(entry.id, env) || runtimeBlockedByModelFamily(entry.id, env) !== null;
}

// 能用的条目：可执行文件在、没被用户停用。核查员按能不能做可执行只读核查排序，能做的在前（2026-10-20）：
// 以前做不了的直接排除，Codex 停用以后就没有核查员可选了。
function healthyEntries(catalog: RuntimeCatalog, role: "executor" | "reviewer", env: RuntimeCatalogEnv): RuntimeCatalogEntry[] {
  const usable = catalog.entries.filter((entry) => entry.available && !catalogEntryDisabled(entry, env)
    && runModelFamilyBlock(entry.id, null, env) === null);
  if (role !== "reviewer") return usable;
  return [
    ...usable.filter((entry) => entry.capabilities.executableReadOnlyReview),
    ...usable.filter((entry) => !entry.capabilities.executableReadOnlyReview),
  ];
}

export function selectChildRuntime(input: SelectChildRuntimeInput = {}): SelectChildRuntimeResult {
  const env = input.env ?? process.env;
  const role = input.role ?? "executor";
  const catalog = input.catalog ?? probeChildRuntimeCatalog({ env });
  // 用户定的缺省（工单 #735）：没点名 runtime 时先用它。被停用的执行器或模型家族挡住时不用它，原因写进这次选择的 reason
  // （persistSelectedRuntime 记在工单上），再按 PLC_CHILD_RUNTIME 和目录的顺序选下一个允许的。
  const preferred = input.requested ? null : agentDefault(role, env);
  const preferredBlock = preferred ? agentDefaultBlock(preferred, env) : null;
  const skipped = preferred && preferredBlock ? agentDefaultSkippedReason(role, preferred, preferredBlock) : null;
  const requested = input.requested
    ?? (preferred && !preferredBlock ? preferred.runtime : null)
    ?? (env.PLC_CHILD_RUNTIME?.trim() as RuntimeId | undefined)
    ?? null;
  const source: SelectChildRuntimeResult["source"] = input.requested
    ? "requested"
    : preferred && !preferredBlock
      ? "default"
      : env.PLC_CHILD_RUNTIME?.trim()
        ? "env"
        : "catalog";
  const withSkipped = (result: SelectChildRuntimeResult): SelectChildRuntimeResult =>
    (skipped ? { ...result, skippedDefault: skipped } : result);
  const capable = healthyEntries(catalog, role, env);
  // 不固定 runtime 时，跳过 profile 不可用的 runtime（spec D2）。全部不可用时不跳过：
  // 派发 gate 会让请求挂起并写明原因，而不是让请求在这里报错丢失。
  const reachable = capable.filter((entry) => !input.unavailable?.(entry.id));
  const healthy = reachable.length ? reachable : capable;

  if (requested) {
    const entry = catalog.entries.find((item) => item.id === requested);
    // 调用方点名的 runtime 是固定的，不因健康状态切换。环境变量给的只是默认值，可以跳过。
    const pinned = source === "requested";
    // 用户停用的 runtime：点名它是错误，要调用方改派（停用是用户的决定，不替他换）；环境变量给的默认值跳过它。
    const disabled = entry ? catalogEntryDisabled(entry, env) : false;
    if (disabled && pinned) {
      const reason = isRuntimeDisabled(requested, env) || entry?.disabled === true
        ? runtimeDisabledReason(requested) : runtimeBlockedByModelFamily(requested, env) ?? runtimeDisabledReason(requested);
      throw new Error(`runtime '${requested}' is disabled: ${reason}`);
    }
    const usable = entry?.available && !disabled && (pinned || !input.unavailable?.(entry.id) || reachable.length === 0);
    if (entry && usable) {
      return withSkipped({
        runtime: entry.id,
        source,
        fallbackFrom: null,
        reason: source === "default" ? `using the user's default ${role} ${describeAgentDefault(preferred!)}` : `using ${source} runtime ${entry.id}`,
      });
    }
    const next = healthy[0];
    if (!next) {
      throw new Error(`requested runtime '${requested}' is unavailable and no healthy child runtime remains${skipped ? `; ${skipped}` : ""}`);
    }
    return withSkipped({
      runtime: next.id,
      source: "catalog",
      fallbackFrom: requested,
      reason: disabled
        ? `requested runtime '${requested}' is disabled by the user; using ${next.id}`
        : entry?.available
          ? `requested runtime '${requested}' has an unavailable profile; using healthy ${next.id}`
          : `requested runtime '${requested}' is unavailable; using healthy ${next.id}`,
    });
  }

  const first = healthy[0];
  if (!first) throw new Error(`no healthy child runtime is available${skipped ? `; ${skipped}` : ""}`);
  return withSkipped({
    runtime: first.id,
    source: "catalog",
    fallbackFrom: null,
    reason: `runtime omitted; picked first healthy host ${first.id}`,
  });
}

export function persistSelectedRuntime(
  db: Db,
  itemId: number,
  selected: SelectChildRuntimeResult,
): void {
  const item = getItem(db, itemId);
  if (!item) throw new Error(`item #${itemId} not found`);
  if (item.requested_runtime === selected.runtime && !selected.fallbackFrom && !selected.skippedDefault) return;
  // 工单上的模型属于原来的 runtime（例如 codex 的 gpt-5.2-codex）。换了 runtime 还留着它，下一次派发会把它用在
  // 新 runtime 上（run-choice.ts 的 runModelFor 认工单的模型）。所以换 runtime 时一起清掉，由新 runtime 用自己的配置
  // （2026-10-19 复审：返工第二次得到 claude/gpt-5.2-codex）。工单原来没有 runtime 时不动模型。
  const clearedModel = item.requested_runtime !== null && item.requested_runtime !== selected.runtime
    ? item.requested_model : null;
  db.prepare(
    `UPDATE items SET requested_runtime=?, requested_model=CASE WHEN ? THEN NULL ELSE requested_model END,
       updated_at=datetime('now') WHERE id=?`,
  ).run(selected.runtime, clearedModel !== null ? 1 : 0, itemId);
  addActivity(db, {
    itemId,
    actor: "system",
    kind: "decision",
    payload: {
      decision: "runtime_selected",
      runtime: selected.runtime,
      source: selected.source,
      fallbackFrom: selected.fallbackFrom,
      reason: selected.reason,
      ...(selected.skippedDefault ? { skippedDefault: selected.skippedDefault } : {}),
      ...(clearedModel !== null ? { clearedModel } : {}),
    },
  });
}

// 这段文字放进建工单和派发的工具说明，每一轮发给模型服务商。可执行文件在用户目录下时写成 ~/…，不带账号名；
// 路径本身保留，Lead 靠它分辨是哪一份安装。
export function formatRuntimeCatalogForLead(
  catalog: RuntimeCatalog = probeChildRuntimeCatalog(),
  home: string = homedir(),
): string {
  const lines = catalog.entries.map((entry) => {
    const health = catalogEntryDisabled(entry) ? "已被用户停用（设置 → 执行器）"
      : entry.available ? `可用 (${tildeHome(entry.executable ?? "", home)})` : "不可用";
    const models = entry.models.length ? entry.models.join(", ") : "无已配置模型";
    const review = entry.capabilities.executableReadOnlyReview ? "核查时能跑命令（只读）" : "核查时只读代码、不能跑命令";
    return `- ${entry.id}: ${health} · 模型 ${models} · ${review}`;
  });
  return [
    "本机 child runtime 目录（派发时从目录选择 runtime 和模型；省略时 host 按健康度选择，不会默认落到 Pi）：",
    ...lines,
    "编码任务优先 Codex / Claude Code。任何 runtime 都能当核查员：能跑命令的优先；不能跑命令的核查员只读代码和交付记录，"
      + "证据里会写明没有实际运行。核查员不可用时系统自动换下一个，也可以用 ticket_action 的 change_reviewer 换。",
    "当前目录来自本机可执行文件探活；派发前可用 get_runtime_health 再核对一次。",
    ...agentDefaultLines(),
    ...modelFamilyLines(),
  ].join("\n");
}

// 用户定的缺省执行者和核查员（工单 #735）：Lead 建单、派核查员时没有更具体的要求就用它们；不写 runtime 时系统也按它们选。
function agentDefaultLines(env: RuntimeCatalogEnv = process.env): string[] {
  const lines: string[] = [];
  for (const role of ["executor", "reviewer"] as const) {
    const value = agentDefault(role, env);
    if (!value) continue;
    const block = agentDefaultBlock(value, env);
    const word = role === "executor" ? "缺省执行者" : "缺省核查员";
    lines.push(block
      ? `用户定的${word}是 ${describeAgentDefault(value)}，现在不能用（${block}）：系统按目录顺序选下一个允许的。`
      : `用户定的${word}：${describeAgentDefault(value)}（runtime=${value.runtime}${value.model ? `，model=${value.model}` : ""}`
        + `${value.effort ? `，effort=${value.effort}` : ""}）。没有更具体的要求时就用它；不写 runtime 时系统也按它选。`);
  }
  return lines;
}

// 用户停用的模型家族（工单 #647）：Lead 选模型时就避开，不等派发 gate 挂起。
function modelFamilyLines(env: RuntimeCatalogEnv = process.env): string[] {
  const families = disabledModelFamilies(env);
  if (!families.length) return [];
  return [`用户停用的模型家族：${families.map(modelFamilyLabel).join("、")}。派活、核查、后台检查都不要选这几家的模型，`
    + "经别的 runtime 或代理的也一样（例如 pi 的 magpie/*/gpt-*）；点名它们的派发会被挂起。"];
}

export function resolveDispatchRuntime(input: {
  requested?: RuntimeId | null;
  role?: "executor" | "reviewer";
  catalog?: RuntimeCatalog;
  env?: RuntimeCatalogEnv;
}): RuntimeId {
  return selectChildRuntime(input).runtime;
}
