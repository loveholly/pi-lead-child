// runtime registry（spec D8，工单 12）。
// 这里是装配 adapter 的唯一地方。内核模块里只有这里写着具体的 runtime 名字。
// 还有两处例外是留下的债，见 test/runtime-architecture.test.ts 的例外名单。
// 内核按 runtime id 从这里读 adapter 的知识：
//   - 能力和展示名称
//   - 模型规则和失败分类
//   - 可执行文件和实例
import type { AgentRuntime, RuntimeAdapter, RuntimeEnv } from "./types.js";
import type { Run, RuntimeId, TypedFailure } from "@pi-lead-child/core";
import { piAdapter, type PiRuntimeOptions } from "./pi.js";
import { codexAdapter, type CodexRuntimeOptions } from "./codex.js";
import { claudeAdapter, claudeDefaultModel, type ClaudeRuntimeOptions } from "./claude.js";
import { runModelFamilyBlock, runtimeBlockedByModelFamily } from "./model-family.js";
import { agentDefault, agentDefaultOn, agentDefaultSkippedReason, describeAgentDefault, type AgentDefaultRole } from "./agent-defaults.js";
import {
  classifyHostFailure, matchProviderFailure, residualFailureCode, storedFailure, typedFailure,
  type FailureEvidence,
} from "./typed-failure.js";
import type { RuntimeProfile } from "./profile.js";

// 内置的 adapter。顺序就是 runtime 的优先顺序：本机目录、不固定 runtime 时的选择和 fallback 都按它。
const BUILTIN_ADAPTERS: readonly RuntimeAdapter[] = [codexAdapter, claudeAdapter, piAdapter];

// 用 registerRuntimeAdapter 登记的 adapter，排在内置的后面。现在只有测试登记。
const registeredAdapters: RuntimeAdapter[] = [];

// 登记一个 adapter。返回的函数撤销这次登记，测试用它清理。
export function registerRuntimeAdapter(adapter: RuntimeAdapter): () => void {
  if (findRuntimeAdapter(adapter.id)) throw new Error(`child runtime '${adapter.id}' is already registered`);
  registeredAdapters.push(adapter);
  return () => {
    const index = registeredAdapters.indexOf(adapter);
    if (index !== -1) registeredAdapters.splice(index, 1);
  };
}

export function runtimeAdapters(): readonly RuntimeAdapter[] {
  return [...BUILTIN_ADAPTERS, ...registeredAdapters];
}

// 所有登记的 runtime id，按优先顺序排列。
export function runtimeIds(): RuntimeId[] {
  return runtimeAdapters().map((adapter) => adapter.id);
}

// value 来自外部输入（CLI 参数、环境变量、库里的旧数据）时，用它判断是不是登记的 runtime。
export function isRuntimeId(value: unknown): value is RuntimeId {
  return typeof value === "string" && findRuntimeAdapter(value) !== undefined;
}

export function findRuntimeAdapter(id: string): RuntimeAdapter | undefined {
  return runtimeAdapters().find((adapter) => adapter.id === id);
}

export function runtimeAdapter(id: RuntimeId): RuntimeAdapter {
  const adapter = findRuntimeAdapter(id);
  if (!adapter) throw new Error(`child runtime '${id}' is not configured`);
  return adapter;
}

// fallback 的 runtime 顺序：配置（PLC_RUNTIME_FALLBACKS）在前，registry 的优先顺序在后。
// 配置里的名字没有登记时，丢掉它。
export function runtimeFallbackOrder(env: RuntimeEnv = process.env): RuntimeId[] {
  const configured = (env.PLC_RUNTIME_FALLBACKS ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return [...configured, ...runtimeIds()].filter((runtime, index, all): runtime is RuntimeId =>
    isRuntimeId(runtime) && all.indexOf(runtime) === index);
}

// 用户停用的 runtime（2026-10-19，设置页「执行器」，config.json 的 runtimes.disabled）。
// daemon 启动时和设置改了以后把名单写进这个环境变量（apps/daemon 的 runtime-settings.ts），内核从这里读：
// 和 PLC_REVIEW_RUNTIME、PLC_RUNTIME_FALLBACKS 一样，子进程也继承它。测试不设它，所以不受本机配置影响。
// 停用是用户的决定，不是健康状态：选 runtime、选核查员、选型建议都跳过它，点名它的执行派发挂起等 Lead 改派。
// 核查请求不等：认领时换成下一个能用的核查员（2026-10-20，engine 的 dispatch.ts）。
export const DISABLED_RUNTIMES_ENV = "PLC_DISABLED_RUNTIMES";

export function disabledRuntimes(env: RuntimeEnv = process.env): RuntimeId[] {
  return (env[DISABLED_RUNTIMES_ENV] ?? "").split(",").map((value) => value.trim())
    .filter((runtime, index, all): runtime is RuntimeId => isRuntimeId(runtime) && all.indexOf(runtime) === index);
}

export function isRuntimeDisabled(runtime: RuntimeId, env: RuntimeEnv = process.env): boolean {
  return disabledRuntimes(env).includes(runtime);
}

// 停用的 runtime 被派发 gate 挂起时写的原因。Lead 的工具报错、选型建议的排除原因也用这一句。
export function runtimeDisabledReason(runtime: RuntimeId): string {
  return `用户在设置里停用了 ${findRuntimeAdapter(runtime)?.displayName ?? runtime}（设置 → 执行器）。`;
}

// 通道派的代查（lead 的 agent-task/）能跑在哪些 runtime 上，按优先顺序（工单 #464，2026-11-25；工单 #501，2026-11-26 按评审改回 pi 优先）：
//   - pi：daemon 进程内的受限会话，模型按 Lead 的便宜模型选。这是缺省，和以前一样；
//   - claude：Claude Code 命令行的只读形态（claude.ts 的 buildAgentTaskArgs）：没有自带工具，只连代查的三个工具。
//     只有用户停用了 pi 才用它：缺省换成 Claude Code 会把代查的模型额度换到用户自己的账号，那是产品决定，这里不做。
// codex 跑不了：它的 exec 一定带 shell 工具，隔离不了（agent-task/runtime.ts 开头）。
export const AGENT_TASK_RUNTIMES: readonly RuntimeId[] = [piAdapter.id, claudeAdapter.id];
// 认识 RuntimeStartRequest.agentTask（只读形态、工具通道）的 runtime。别的 runtime 拿不来跑代查：它们会给子 agent 全部自带工具。
export const AGENT_TASK_TOOL_CHANNEL_RUNTIME: RuntimeId = claudeAdapter.id;
// 代查落到 Claude Code（pi 被停用）时缺省用的模型和推理强度。调用方没有指定时用它。
export const AGENT_TASK_CLAUDE_DEFAULTS = Object.freeze({ model: "sonnet", effort: "medium" });
// 通道派的代码评审和 approve 落到 Claude Code、又没有配置核查员模型时用的模型和推理强度（工单 #773）。
// 这两种意图要判断力，结论会发到外面（protocol 的 intentNeedsJudgment），用户要的是 Claude Opus（2026-12-17）。
export const AGENT_TASK_CLAUDE_REVIEW_DEFAULTS = Object.freeze({ model: "opus", effort: "high" });

export interface AgentTaskRuntimeChoice {
  runtime: RuntimeId;
  // null：由这个 runtime 自己选（进程内的 pi 会话按 Lead 的模型配置选）。
  model: string | null;
  effort: string | null;
  // 用户定的缺省执行者（agent-defaults.ts）没用上：为什么。用上了、或者没定时没有。派单器把它记在工单上，不悄悄换。
  skipped?: string;
  // 只有评审类意图（pickAgentTaskReviewRuntime）有：排在最前面的核查员不能用，换成了这一个。从哪个换来，为什么。
  // 派单器把它记成「换了核查员」（engine 的 recordReviewerSwitch）。
  switched?: { from: RuntimeId; fromModel: string | null; reason: string };
}

// 代查没有 runtime 可用：都被用户停用了。派发要明确失败，不能落到停用的那一个。
export class AgentTaskRuntimeUnavailableError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(`没有可用的 runtime 能跑代查：${reasons.join(" ")}`);
    this.name = "AgentTaskRuntimeUnavailableError";
  }
}

// 代查的这个 runtime 加模型被用户的决定挡住了没有：执行器停用、模型属于停用的家族。挡住时返回原因。
// 用户停用的模型家族（model-family.ts，工单 #647）：Claude Code 只跑 Claude；pi 指定了模型时看这个模型，没指定时模型由进程内会话的
// 工厂选，工厂按同一份名单跳过停用的家族（lead 的 lookup/session.ts），这里只看 pi 能不能跑。
function agentTaskBlock(
  runtime: RuntimeId, model: string | null, env: RuntimeEnv, options: { skipDisabled?: boolean } = {},
): string | null {
  if (!options.skipDisabled && isRuntimeDisabled(runtime, env)) return runtimeDisabledReason(runtime);
  return runtime === claudeAdapter.id || model ? runModelFamilyBlock(runtime, model, env) : runtimeBlockedByModelFamily(runtime, env);
}

// 选代查的 runtime 和模型（工单 #735 起和建单、核查员同一条规则）：
//   1. 用户定的缺省执行者（设置 → 执行器，agent-defaults.ts）：它的 runtime 能跑代查、没被停用、模型不属于停用的家族时用它，
//      模型和推理强度也用它的（pi 的模型交给进程内会话的工厂，按它建会话）。
//   2. 否则按 AGENT_TASK_RUNTIMES 的顺序取第一个没被用户停用的，并在 skipped 里写明缺省为什么没用上。
//   3. 都不行就抛错，写明每一个为什么不能用。
// 调用方没有指定模型和推理强度时，落到 Claude Code 的用 AGENT_TASK_CLAUDE_DEFAULTS；pi 自己选模型。
// 这里只管用户的决定（停用、缺省）；账号故障由 Run 失败时的健康账本处理。
export function pickAgentTaskRuntime(
  input: { model?: string; effort?: string } = {},
  env: RuntimeEnv = process.env,
): AgentTaskRuntimeChoice {
  const reasons: string[] = [];
  const preferred = agentDefault("executor", env);
  let skipped: string | undefined;
  if (preferred) {
    const why = !AGENT_TASK_RUNTIMES.includes(preferred.runtime)
      ? `${describeAgentDefault(preferred)}跑不了通道派的子 agent（只有 ${AGENT_TASK_RUNTIMES.join("、")} 能隔离自带的工具）。`
      : agentTaskBlock(preferred.runtime, preferred.runtime === claudeAdapter.id ? preferred.model ?? AGENT_TASK_CLAUDE_DEFAULTS.model : preferred.model, env);
    if (!why) {
      return preferred.runtime === claudeAdapter.id
        ? { runtime: preferred.runtime, model: preferred.model ?? AGENT_TASK_CLAUDE_DEFAULTS.model, effort: preferred.effort ?? AGENT_TASK_CLAUDE_DEFAULTS.effort }
        : { runtime: preferred.runtime, model: preferred.model, effort: preferred.effort };
    }
    skipped = agentDefaultSkippedReason("executor", preferred, why);
    reasons.push(skipped);
  }
  for (const runtime of AGENT_TASK_RUNTIMES) {
    if (isRuntimeDisabled(runtime, env)) {
      reasons.push(runtimeDisabledReason(runtime));
      continue;
    }
    const model = runtime === claudeAdapter.id ? input.model ?? AGENT_TASK_CLAUDE_DEFAULTS.model : null;
    const blocked = agentTaskBlock(runtime, model, env, { skipDisabled: true });
    if (blocked) {
      reasons.push(blocked);
      continue;
    }
    const chosen: AgentTaskRuntimeChoice = runtime === claudeAdapter.id
      ? { runtime, model, effort: input.effort ?? AGENT_TASK_CLAUDE_DEFAULTS.effort }
      : { runtime, model: null, effort: null };
    return skipped ? { ...chosen, skipped } : chosen;
  }
  throw new AgentTaskRuntimeUnavailableError(reasons);
}

// 代查换 runtime 重跑（recover_ticket_run，工单 #716）：Lead 点名的 runtime。只认 AGENT_TASK_RUNTIMES 里的；用户停用的、
// 模型家族被停用的都不行，抛错写明原因。pi 的模型由进程内会话的工厂选，点名 pi 时不带模型。
// role：评审类意图（代码评审、approve，工单 #773）按核查员的缺省选模型；Claude Code 上没有配置时用 AGENT_TASK_CLAUDE_REVIEW_DEFAULTS。
export function agentTaskRuntimeChoice(
  runtime: RuntimeId,
  input: { model?: string | null; effort?: string | null } = {},
  env: RuntimeEnv = process.env,
  role: AgentDefaultRole = "executor",
): AgentTaskRuntimeChoice {
  if (!AGENT_TASK_RUNTIMES.includes(runtime)) {
    throw new AgentTaskRuntimeUnavailableError([`代查只能用 ${AGENT_TASK_RUNTIMES.join("、")} 跑：${runtime} 隔离不了自带的工具。`]);
  }
  if (isRuntimeDisabled(runtime, env)) throw new AgentTaskRuntimeUnavailableError([runtimeDisabledReason(runtime)]);
  // 没点名模型时用用户定的缺省执行者（评审类意图是缺省核查员）在这个 runtime 上的模型和推理强度（工单 #735）。
  const preferred = agentDefaultOn(role, runtime, env);
  if (runtime !== claudeAdapter.id) {
    if (input.model) throw new AgentTaskRuntimeUnavailableError([`${runtime} 跑代查时模型由系统按 Lead 的模型配置选，不能指定模型。`]);
    const model = preferred?.model ?? null;
    const blocked = agentTaskBlock(runtime, model, env);
    if (blocked) throw new AgentTaskRuntimeUnavailableError([blocked]);
    return { runtime, model, effort: model ? input.effort ?? preferred?.effort ?? null : null };
  }
  const defaults = role === "reviewer" ? claudeReviewDefaults(env) : AGENT_TASK_CLAUDE_DEFAULTS;
  const model = input.model ?? preferred?.model ?? defaults.model;
  const blocked = agentTaskBlock(runtime, model, env);
  if (blocked) throw new AgentTaskRuntimeUnavailableError([blocked]);
  const effort = input.effort ?? (!input.model || input.model === preferred?.model ? preferred?.effort : null) ?? defaults.effort;
  return { runtime, model, effort };
}

// 评审类意图在 Claude Code 上的缺省：核查员平时用的模型（PLC_CLAUDE_MODEL），没有时 AGENT_TASK_CLAUDE_REVIEW_DEFAULTS。
function claudeReviewDefaults(env: RuntimeEnv): { model: string; effort: string } {
  return { model: claudeDefaultModel(env) ?? AGENT_TASK_CLAUDE_REVIEW_DEFAULTS.model, effort: AGENT_TASK_CLAUDE_REVIEW_DEFAULTS.effort };
}

// 评审类意图在这个 runtime 上用的模型和推理强度。缺省核查员在这个 runtime 上时用它的。
// pi 没有点名模型时为 null：进程内会话的工厂按要判断力的意图用 Lead 自己的模型，不用便宜的后台模型（lead 的 lookup/session.ts）。
function agentTaskReviewModel(runtime: RuntimeId, env: RuntimeEnv): AgentTaskRuntimeChoice {
  const preferred = agentDefaultOn("reviewer", runtime, env);
  if (runtime === claudeAdapter.id) {
    const defaults = claudeReviewDefaults(env);
    return { runtime, model: preferred?.model ?? defaults.model, effort: preferred?.effort ?? defaults.effort };
  }
  const model = preferred?.model ?? null;
  return { runtime, model, effort: model ? preferred?.effort ?? null : null };
}

/**
 * 通道派的代码评审和 approve 选 runtime 和模型（工单 #773）。这两种意图要判断力，结论会发到外面，所以按核查员选，
 * 不用代查的便宜模型（以前 pickAgentTaskRuntime 让它们跑在 pi 的便宜后台模型上，例如 gemini-3.8-flash、claude-haiku-5-5）。
 *   1. 候选按选核查员的顺序（reviewRuntimeOrder：用户定的缺省核查员在最前），只留能跑代查的 runtime（AGENT_TASK_RUNTIMES）。
 *      用户定的缺省核查员跑不了代查（例如 Codex）时跳过它，写明原因。
 *   2. 每个候选的模型见 agentTaskReviewModel。用户停用的 runtime 和模型家族照样跳过。
 *   3. unavailable 是调用方查健康账本（engine 的 reviewerUnavailableReason），和换核查员是同一条规则：有故障的跳过；
 *      都只是有故障时用第一个没被用户挡住的，Run 失败了照常交回。
 *   4. 用的不是排在最前面的候选时，switched 写明从哪个换来、为什么，派单器记在工单上。
 *   5. 一个都不能用（都被用户挡住）时抛错，不落到代查的便宜模型。
 */
export function pickAgentTaskReviewRuntime(
  env: RuntimeEnv = process.env,
  options: { unavailable?: (runtime: RuntimeId, model: string | null) => string | null } = {},
): AgentTaskRuntimeChoice {
  const preferred = agentDefault("reviewer", env);
  const name = (runtime: RuntimeId) => findRuntimeAdapter(runtime)?.displayName ?? runtime;
  const reasons: string[] = [];
  let first: { runtime: RuntimeId; model: string | null } | null = null;
  if (preferred && !AGENT_TASK_RUNTIMES.includes(preferred.runtime)) {
    first = { runtime: preferred.runtime, model: preferred.model };
    reasons.push(agentDefaultSkippedReason("reviewer", preferred,
      `${describeAgentDefault(preferred)}跑不了通道派的子 agent（只有 ${AGENT_TASK_RUNTIMES.join("、")} 能隔离自带的工具）。`));
  }
  const unhealthy: AgentTaskRuntimeChoice[] = [];
  for (const runtime of reviewRuntimeOrder(env).filter((candidate) => AGENT_TASK_RUNTIMES.includes(candidate))) {
    const choice = agentTaskReviewModel(runtime, env);
    first ??= { runtime, model: choice.model };
    const ownDefault = agentDefaultOn("reviewer", runtime, env);
    const blocked = agentTaskBlock(runtime, choice.model, env);
    if (blocked) {
      reasons.push(ownDefault ? agentDefaultSkippedReason("reviewer", ownDefault, blocked) : `${name(runtime)} 不能当核查员：${blocked}`);
      continue;
    }
    const fault = options.unavailable?.(runtime, choice.model) ?? null;
    if (fault) {
      reasons.push(`${name(runtime)} 现在不能当核查员：${fault}`);
      unhealthy.push(choice);
      continue;
    }
    return withSwitch(choice, first, reasons);
  }
  if (unhealthy[0]) return withSwitch(unhealthy[0], first, reasons);
  throw new AgentTaskRuntimeUnavailableError(reasons.length ? reasons : ["没有能跑代查的核查员。"]);
}

function withSwitch(
  choice: AgentTaskRuntimeChoice, first: { runtime: RuntimeId; model: string | null } | null, reasons: readonly string[],
): AgentTaskRuntimeChoice {
  if (!reasons.length || !first || (first.runtime === choice.runtime && first.model === choice.model)) return choice;
  const reason = reasons.join(" ");
  return { ...choice, skipped: reason, switched: { from: first.runtime, fromModel: first.model, reason } };
}

// 点名的核查员 runtime：用户定的缺省核查员（设置 → 执行器，agent-defaults.ts，工单 #735），没定时是 PLC_REVIEW_RUNTIME。
// 它只决定排在最前面的候选；停用的、模型家族停用的照样由选核查员的地方跳过（engine 的 reviewer-choice.ts）。
export function configuredReviewRuntime(env: RuntimeEnv = process.env): RuntimeId | null {
  const preferred = agentDefault("reviewer", env)?.runtime;
  if (preferred) return preferred;
  const configured = env.PLC_REVIEW_RUNTIME?.trim();
  return configured && isRuntimeId(configured) ? configured : null;
}

// 选核查员的候选顺序（2026-10-20）：PLC_REVIEW_RUNTIME（设置了的话）→ 能做可执行只读核查的 → 其余，各自按 registry 的顺序
// （内置是 codex、claude、pi）。executableReadOnlyReview 只影响排序，不再是硬闸：以前只有 codex 能当核查员，用户停用
// codex 以后核查一直挂着，Lead 和用户都换不了（2026-10-20 用户反馈）。Claude Code 当核查员时只开只读工具，pi 当核查员时
// 关掉 bash 和写文件的工具（各自的 adapter），任何 runtime 核查前后都比对工作区指纹，改了文件结论就不登记。
// 跳过停用和故障的 runtime 要查健康账本，由 engine 的 reviewer-choice.ts 做；这里只给顺序。
export function reviewRuntimeOrder(env: RuntimeEnv = process.env): RuntimeId[] {
  const configured = configuredReviewRuntime(env);
  const adapters = runtimeAdapters();
  return [
    ...(configured && isRuntimeId(configured) ? [configured] : []),
    ...adapters.filter((adapter) => adapter.capabilities.executableReadOnlyReview).map((adapter) => adapter.id),
    ...adapters.filter((adapter) => !adapter.capabilities.executableReadOnlyReview).map((adapter) => adapter.id),
  ].filter((runtime, index, all) => all.indexOf(runtime) === index);
}

// 不查健康账本时的核查员：顺序里第一个没被用户停用的。都停用了就返回第一个，请求由派发 gate 挂起并写明原因。
// 只给没有数据库的地方用（设置页）。派发和自动核查用 engine 的 pickReviewRuntime，它还跳过有故障的 runtime。
export function defaultReviewRuntime(env: RuntimeEnv = process.env): RuntimeId {
  const order = reviewRuntimeOrder(env);
  return order.find((runtime) => !isRuntimeDisabled(runtime, env)) ?? order[0]!;
}

// 本地 runtime：可执行文件在项目自己的 node_modules 里，不需要 daemon 的配置就能启动。
// runItem 没有拿到 runtime 实例时用它（例如测试），测试注入的 childPi 也是它。
// 多 runtime 之前，所有 Run 都跑在它上面。所以 runs.runtime 的 DDL 默认值是它，
// createRun 没有拿到 runtime 时也记成它。
export const LOCAL_RUNTIME_ID: RuntimeId = piAdapter.id;

export function createLocalRuntime(options: PiRuntimeOptions = {}): AgentRuntime {
  return piAdapter.create(options);
}

export class RuntimeRegistry {
  private readonly runtimes = new Map<RuntimeId, AgentRuntime>();

  constructor(runtimes: AgentRuntime[] = []) {
    for (const runtime of runtimes) this.register(runtime);
  }

  register(runtime: AgentRuntime): void { this.runtimes.set(runtime.id, runtime); }

  get(id: RuntimeId): AgentRuntime {
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new Error(`child runtime '${id}' is not configured`);
    return runtime;
  }

  list(): AgentRuntime[] { return [...this.runtimes.values()]; }
}

// daemon 的默认 registry：每个登记的 adapter 按默认配置创建一个实例。options 覆盖内置 adapter 的配置。
export function createDefaultRuntimeRegistry(options?: {
  pi?: PiRuntimeOptions;
  codex?: CodexRuntimeOptions;
  claude?: ClaudeRuntimeOptions;
}): RuntimeRegistry {
  const configured: Partial<Record<string, unknown>> = { ...options };
  return new RuntimeRegistry(runtimeAdapters().map((adapter) => adapter.create(configured[adapter.id])));
}

// 默认 registry 里这个 runtime 的 profile。daemon 没有注入自己的 registry 时，派发和执行用的就是它。
export function defaultRuntimeProfile(runtime: RuntimeId): RuntimeProfile {
  const profile = runtimeAdapter(runtime).create().profile;
  if (!profile) throw new Error(`child runtime '${runtime}' declares no profile`);
  return profile;
}

// 一个 runtime 实例的 profile。测试里的假 runtime 不声明 profile。
// 这时用同名 runtime 的默认 profile，派发 gate 也查这一个，两边因此一致。
export function runtimeProfileOf(runtime: AgentRuntime): RuntimeProfile {
  return runtime.profile ?? defaultRuntimeProfile(runtime.id);
}

// 内核的兜底分类器，只给没有类型的失败用。一种是 v26 之前落库的旧 Run。
// 另一种是内核自己观察到的失败，例如 runtime.start 抛错，或者进程退出却没有终止事件。
// 宿主代码自己写下的失败码先由内核认领。其余的失败交给这个 Run 的 adapter 的分类函数。
// 没有登记的 runtime（例如旧数据里已经移除的 runtime）只按 provider 诊断和进程启动失败分类。
export function classifyFailure(runtime: RuntimeId, evidence: FailureEvidence): TypedFailure {
  return classifyHostFailure(evidence)
    ?? findRuntimeAdapter(runtime)?.classifyFailure(evidence)
    ?? typedFailure(matchProviderFailure(evidence.message) ?? residualFailureCode(evidence), evidence);
}

// 一个失败 Run 的类型化失败：有落库的类型就用它，没有就按 error_code 和 error_message 兜底分类。
export function runFailure(
  run: Pick<Run, "runtime" | "error_code" | "error_message" | "failure_scope" | "failure_retry"
    | "failure_needs" | "failure_code" | "failure_evidence">,
): TypedFailure {
  return storedFailure(run)
    ?? classifyFailure(run.runtime, { errorCode: run.error_code, message: run.error_message });
}
