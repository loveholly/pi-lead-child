// 用户定的缺省执行者和缺省核查员（工单 #735，2026-12-16）。
//
// 以前没有这个设置：用户说「执行者用 Claude Opus，核查员用 Claude Opus high」只记在 Lead 的笔记里。Lead 自己建单时照着选，
// 但不经过 Lead 的入口（通道派的子 agent、分身派的代查、后台检查开的子 agent、自动核查）读不到笔记，各按自己的缺省选：
// 通道派活缺省是进程内的 pi，模型按便宜的后台模型选，于是落到了 magpie/gemini/gemini-3.8-flash、magpie/auto/gpt-6.1-terra。
// 现在它是一个系统认得的设置，和停用的执行器、停用的模型家族一样：
//   - 存在 config.json 的 runtimes.defaults（executor、reviewer），设置操作改它（daemon 的 runtime-settings.ts）。
//   - 内核读环境变量 PLC_DEFAULT_EXECUTOR、PLC_DEFAULT_REVIEWER（JSON：{"runtime","model","effort"}）。daemon 启动时、
//     设置改了以后写它，子进程也继承它。测试不设它，所以不受本机配置影响。
//   - 每个自动选型的入口都先看它：建单和派发（engine 的 runtime-catalog.ts、run-choice.ts）、通道派活和代查
//     （registry.ts 的 pickAgentTaskRuntime）、后台检查开的子 agent（和建单同一条路）、核查员（reviewer-choice.ts）。
//   - 它被用户停用的执行器或模型家族挡住时，不用它，按原来的规则挑下一个允许的候选，并写明为什么没用它；
//     一个允许的都没有时报错，不落到停用的那个。
import type { RuntimeId } from "@pi-lead-child/core";
import { isRuntimeDisabled, isRuntimeId, runtimeDisabledReason } from "./registry.js";
import { runModelFamilyBlock } from "./model-family.js";
import { runtimeDisplayName } from "./failure.js";
import type { RuntimeEnv } from "./types.js";

export type AgentDefaultRole = "executor" | "reviewer";

export const DEFAULT_EXECUTOR_ENV = "PLC_DEFAULT_EXECUTOR";
export const DEFAULT_REVIEWER_ENV = "PLC_DEFAULT_REVIEWER";

export interface AgentDefault {
  runtime: RuntimeId;
  // null：用这个 runtime 自己的缺省模型。
  model: string | null;
  // null：不指定推理强度。
  effort: string | null;
}

const TEXT_MAX = 200;

export function agentDefaultEnvName(role: AgentDefaultRole): string {
  return role === "executor" ? DEFAULT_EXECUTOR_ENV : DEFAULT_REVIEWER_ENV;
}

function text(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  // 一行字：不带换行和别的控制字符（它会写进环境变量和提示词）。
  return trimmed && trimmed.length <= TEXT_MAX && ![...trimmed].some((char) => char.charCodeAt(0) < 0x20) ? trimmed : null;
}

/** 解析一个缺省（环境变量的 JSON，或者 config.json 里的对象）。runtime 不认得、形状不对时为 null。 */
export function parseAgentDefault(value: unknown): AgentDefault | null {
  let raw = value;
  if (typeof raw === "string") {
    if (!raw.trim()) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (!isRuntimeId(record.runtime)) return null;
  return { runtime: record.runtime, model: text(record.model), effort: text(record.effort) };
}

export function formatAgentDefault(value: AgentDefault): string {
  return JSON.stringify({ runtime: value.runtime, model: value.model, effort: value.effort });
}

/** 用户定的缺省执行者或核查员；没定时为 null。 */
export function agentDefault(role: AgentDefaultRole, env: RuntimeEnv = process.env): AgentDefault | null {
  return parseAgentDefault(env[agentDefaultEnvName(role)]);
}

/** 这个角色在这个 runtime 上的缺省（runtime 一致时才有）：选模型、推理强度时用。 */
export function agentDefaultOn(role: AgentDefaultRole, runtime: RuntimeId, env: RuntimeEnv = process.env): AgentDefault | null {
  const value = agentDefault(role, env);
  return value && value.runtime === runtime ? value : null;
}

/** 缺省现在能不能用：被用户停用的执行器或模型家族挡住时返回原因，能用时为 null。 */
export function agentDefaultBlock(value: AgentDefault, env: RuntimeEnv = process.env): string | null {
  if (isRuntimeDisabled(value.runtime, env)) return runtimeDisabledReason(value.runtime);
  return runModelFamilyBlock(value.runtime, value.model, env);
}

/** 给人看的一句话，例如「Claude Code 的 opus（推理强度 high）」。 */
export function describeAgentDefault(value: AgentDefault): string {
  return `${runtimeDisplayName(value.runtime)} 的${value.model ?? "缺省模型"}${value.effort ? `（推理强度 ${value.effort}）` : ""}`;
}

const ROLE_WORDS: Record<AgentDefaultRole, string> = { executor: "缺省执行者", reviewer: "缺省核查员" };

/** 缺省被挡住、改用别的候选时写的原因（活动、日志、Lead 的说明都用它）。 */
export function agentDefaultSkippedReason(role: AgentDefaultRole, value: AgentDefault, why: string): string {
  return `用户定的${ROLE_WORDS[role]}是 ${describeAgentDefault(value)}，现在不能用：${why}`;
}
