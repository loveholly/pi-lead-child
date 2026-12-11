// 停用的模型家族（工单 #647，2026-12-11）。
//
// 「停用执行器」（registry.ts 的 PLC_DISABLED_RUNTIMES）只挡一个命令行。用户说「不用 GPT」时，停用 Codex 不够：
// pi 经代理（例如 magpie/auto/gpt-*）、Claude Code 之外的任何 runtime 照样能选到 GPT。所以「家族」是另一条规则：
//   - 名单存在 config.json 的 runtimes.disabledModelFamilies，设置操作改它（daemon 的 runtime-settings.ts）。
//   - 内核读环境变量 PLC_DISABLED_MODEL_FAMILIES（和停用执行器一样，daemon 启动时、设置改了以后写它，子进程也继承它）。
//   - 一个模型属于哪一家，看模型 id 的每一段（provider/route/id）：任何一段是这一家的名字就算。这是机器文本（模型 id），用模式匹配。
//   - 一个 runtime 只能跑一家的模型（Codex 只跑 GPT，Claude Code 只跑 Claude）：这一家停用了，这个 runtime 也不能用。
//   - pi 能跑任何一家：看这次的模型；没指定时看 pi 自己的缺省模型（PLC_PI_MODEL，或者 pi 的 settings.json）。
// 自动选型的每个入口都用这里：通道派活（代查）、派发（执行者、轻子 agent、后台检查开的子 agent）、核查员、选型建议、后台模型。
import type { RuntimeId } from "@pi-lead-child/core";
import { runtimeAdapter, runtimeAdapters } from "./registry.js";
import type { ModelFamilyDefinition, RuntimeEnv } from "./types.js";

export const DISABLED_MODEL_FAMILIES_ENV = "PLC_DISABLED_MODEL_FAMILIES";

export type ModelFamily = ModelFamilyDefinition;

// 没有 runtime 只跑它们的那几家。只跑一家的 runtime 在自己的 adapter 里声明那一家（models.nativeFamily），
// 这里不写 runtime 的名字（spec D8：内核按 registry 读 adapter 的知识）。
const OTHER_FAMILIES: readonly ModelFamily[] = Object.freeze([
  { id: "gemini", label: "Gemini（Google）", words: ["gemini", "gemma"], providers: ["google", "vertex"] },
  { id: "deepseek", label: "DeepSeek", words: ["deepseek"] },
  { id: "qwen", label: "Qwen（阿里）", words: ["qwen", "qwq"] },
  { id: "kimi", label: "Kimi（Moonshot）", words: ["kimi", "moonshot"], providers: ["moonshot"] },
  { id: "glm", label: "GLM（智谱）", words: ["glm", "chatglm"], providers: ["zhipu", "zai"] },
  { id: "grok", label: "Grok（xAI）", words: ["grok"], providers: ["xai"] },
  { id: "llama", label: "Llama（Meta）", words: ["llama"], providers: ["meta"] },
  { id: "mistral", label: "Mistral", words: ["mistral", "mixtral", "codestral", "devstral"], providers: ["mistral"] },
]);

/** 所有认得的模型家族：先是各 adapter 声明的，再是其余的。每次现读 registry（测试可以登记自己的 adapter）。 */
export function modelFamilies(): ModelFamily[] {
  const declared = runtimeAdapters().flatMap((adapter) => (adapter.models.nativeFamily ? [adapter.models.nativeFamily] : []));
  return [...declared, ...OTHER_FAMILIES].filter((family, index, all) => all.findIndex((other) => other.id === family.id) === index);
}

export function modelFamilyIds(): string[] {
  return modelFamilies().map((family) => family.id);
}

export function isModelFamilyId(value: unknown): value is string {
  return typeof value === "string" && modelFamilyIds().includes(value);
}

export function modelFamilyLabel(id: string): string {
  return modelFamilies().find((family) => family.id === id)?.label ?? id;
}

// 一段（小写）是不是这一家的：这一家的 provider 名，以这一家的词开头、后面是分隔符、数字或结尾（「gpt-6」「claude-sonnet」），
// 或者合这一家另外的认法。
function belongsTo(family: ModelFamily, segment: string): boolean {
  if (family.providers?.includes(segment)) return true;
  if (family.pattern?.test(segment)) return true;
  return family.words.some((word) => segment.startsWith(word) && /^(?:[-._:]|\d|$)/.test(segment.slice(word.length)));
}

/**
 * 模型属于哪一家；认不出时为 null。spec 可以是 provider/model、provider/route/model，也可以只是模型名（sonnet、o3）。
 * 先看最后一段（模型名），再从后往前看路由和 provider：magpie/auto/gpt-6.1-terra 是 GPT，magpie/codex/x 也是。
 */
export function modelFamilyOf(spec: string | null | undefined): string | null {
  const segments = (spec ?? "").trim().toLowerCase().split("/").filter(Boolean).reverse();
  const families = modelFamilies();
  for (const segment of segments) {
    const found = families.find((family) => belongsTo(family, segment));
    if (found) return found.id;
  }
  return null;
}

export function disabledModelFamilies(env: RuntimeEnv = process.env): string[] {
  return (env[DISABLED_MODEL_FAMILIES_ENV] ?? "").split(",").map((value) => value.trim().toLowerCase())
    .filter((value, index, all) => isModelFamilyId(value) && all.indexOf(value) === index);
}

/** 这个模型是不是属于用户停用的一家。认不出家族的模型不算停用。 */
export function isModelFamilyDisabled(spec: string | null | undefined, env: RuntimeEnv = process.env): boolean {
  const disabled = disabledModelFamilies(env);
  if (!disabled.length) return false;
  const id = modelFamilyOf(spec);
  return id !== null && disabled.includes(id);
}

// 停用的家族挡住一次选择时写的原因。派发挂起、换核查员、代查的报错、选型建议的排除原因都用这一句。
export function modelFamilyDisabledReason(id: string): string {
  return `用户停用了 ${modelFamilyLabel(id)} 这一家的模型（设置 → 执行器 → 停用的模型家族）。`;
}

export function runtimeNativeModelFamily(runtime: RuntimeId): string | null {
  return runtimeAdapter(runtime).models.nativeFamily?.id ?? null;
}

/** 这次 Run 实际会用的模型：指定的；没指定时是这个 runtime 的缺省（环境变量），再没有时是 CLI 自己会用的（adapter 说的）。 */
export function effectiveRunModel(runtime: RuntimeId, model: string | null | undefined, env: RuntimeEnv = process.env): string | null {
  const chosen = model?.trim();
  if (chosen) return chosen;
  const rules = runtimeAdapter(runtime).models;
  return rules.defaultModel(env) ?? rules.cliDefaultModel?.(env) ?? null;
}

/**
 * 这个 runtime 加这个模型会不会落到停用的一家；会的话返回原因，不会时为 null。
 * 只能跑一家的 runtime 看它那一家；pi 看这次实际会用的模型，认不出时不挡（不知道就不替用户拒绝）。
 */
export function runModelFamilyBlock(
  runtime: RuntimeId, model: string | null | undefined, env: RuntimeEnv = process.env,
): string | null {
  const disabled = disabledModelFamilies(env);
  if (!disabled.length) return null;
  const id = runtimeNativeModelFamily(runtime) ?? modelFamilyOf(effectiveRunModel(runtime, model, env));
  return id !== null && disabled.includes(id) ? modelFamilyDisabledReason(id) : null;
}

/** 这个 runtime 不论选什么模型都只能跑停用的一家（Codex 在 GPT 停用时）：选 runtime 时就跳过它。 */
export function runtimeBlockedByModelFamily(runtime: RuntimeId, env: RuntimeEnv = process.env): string | null {
  const id = runtimeNativeModelFamily(runtime);
  return id !== null && disabledModelFamilies(env).includes(id) ? modelFamilyDisabledReason(id) : null;
}
