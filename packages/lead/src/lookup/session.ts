// 代查的 pi 会话（slack-takeover spec D5）：进程内、受限、隔离。
//   - SessionManager.inMemory：会话不落盘，不续接。
//   - 隔离的 resource loader：agentDir 和 cwd 都是数据目录下的空目录，不加载扩展、技能、提示模板、AGENTS.md，
//     设置在内存里（不读用户的 ~/.pi 和项目的 .pi）。pi 内置的扩展（codemode、mcp、tool-search）一个也不加载。
//   - noTools: "all" 加只有我们自己的工具的名单：没有 read、bash、edit、write，没有 MCP 工具。
//     建好以后核对一次：会话里的工具和我们给的名单不一样，就不用这个会话。
//   - 便宜的模型：独立的 ModelRuntime + Lead 的 provider 配置，模型按 SmartModel 的选法（selectSmartModelSpec）。
// 测试接缝：LookupSessionFactory 可以注入。测试用 createIsolatedLookupSession 加 pi-ai 的假模型（faux），
// 走的是同一份隔离代码。
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
  type ExtensionFactory, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { DISABLED_MODEL_FAMILIES_ENV, isModelFamilyDisabled, modelFamilyDisabledReason, modelFamilyOf } from "@pi-lead-child/runtime";
import {
  leadModelCatalog, loadLeadModelConfig, registerLeadProviders, resolveLeadModel, selectedLeadModelSpec, type LeadCatalogModel,
} from "../model-config.js";
import { registeredLeadCatalog, selectSmartModelSpec } from "../smart-model.js";
import type { LeadBackgroundJobs } from "../background-jobs.js";
import { installToolAbortGuard } from "../tool-abort-guard.js";

/** runtime 用到的会话接口。AgentSession 满足它；测试也可以给一个更简单的替身。 */
export interface LookupSession {
  subscribe(listener: (event: any) => void): () => void;
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  dispose(): void;
  /** 存成文件的会话（persist）：会话文件的路径。内存会话没有。 */
  sessionFile?(): string | undefined;
}

export interface LookupSessionRequest {
  runId: number;
  systemPrompt: string;
  tools: ToolDefinition[];
  // 派单器选好的模型（provider/model，用户定的缺省执行者，工单 #735）。没有时由工厂按后台模型的选法选。
  model?: string | null;
  // 要判断力的意图（代码评审、approve，工单 #773）：没点名模型时用 Lead 自己的模型，不用便宜的后台模型。
  judgment?: boolean;
}

/** 建一个代查会话。model 是 provider/model，记在 Run 上。 */
export type LookupSessionFactory = (request: LookupSessionRequest) => Promise<{ session: LookupSession; model: string | null }>;

// pi 1.1.0 的内置扩展（dist/extensions/index.js）。不传给 resource loader 就不会加载；这里再显式关掉一次。
const BUILTIN_EXTENSIONS = ["codemode", "tool-search", "mcp", "llama.cpp"];

/**
 * 按隔离的设置建一个 pi 会话。workDir 下建 agent/ 和 cwd/ 两个空目录。
 * extensionFactories 只给测试注册假模型的 provider 用；正式的会话不传。
 */
export async function createIsolatedLookupSession(input: {
  workDir: string;
  systemPrompt: string;
  tools: ToolDefinition[];
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  modelRuntime?: ModelRuntime;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high";
  retry?: boolean;
  extensionFactories?: Array<{ name: string; factory: ExtensionFactory }>;
  // 工具不听中止、过了宽限还在跑时（tool-abort-guard.ts），它的结果从这里交回。不给时只写日志。
  backgroundJobs?: LeadBackgroundJobs;
  // 第一条 prompt 之前放进会话的消息（pi 的 AgentMessage）。shadow 用它放固定的开头（shadow/session.ts）。
  // 接着用已有的会话文件（persist.file）时不放：文件里已经有了。
  seedMessages?: unknown[];
  // 存成文件（工单 #588，shadow 按对话复用会话）：会话文件放在 sessionDir；file 给了时打开它接着用，没给时新建一个。
  // 存成文件的会话开自动压缩：会话变长时由 pi 压缩，不因为长而重开。不给时是内存会话（不落盘，不续接）。
  persist?: { sessionDir: string; file?: string | null };
}): Promise<LookupSession> {
  const cwd = join(input.workDir, "cwd");
  const agentDir = join(input.workDir, "agent");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: Boolean(input.persist) },
    retry: { enabled: input.retry ?? true },
  });
  const loader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    disabledBuiltinExtensions: BUILTIN_EXTENSIONS,
    systemPromptOverride: () => input.systemPrompt,
    appendSystemPromptOverride: () => [],
    ...(input.extensionFactories ? { extensionFactories: input.extensionFactories } : {}),
  });
  await loader.reload();
  const names = input.tools.map((tool) => tool.name);
  // 会话的消息按会话记录重建（pi 的 buildSessionProjection），所以固定的开头写进记录，不直接改 agent 的消息。
  let sessionManager: SessionManager;
  if (input.persist?.file) {
    sessionManager = SessionManager.open(input.persist.file, input.persist.sessionDir, cwd);
  } else {
    if (input.persist) mkdirSync(input.persist.sessionDir, { recursive: true, mode: 0o700 });
    sessionManager = input.persist ? SessionManager.create(cwd, input.persist.sessionDir) : SessionManager.inMemory(cwd);
    for (const message of input.seedMessages ?? []) sessionManager.appendMessage(message as Parameters<typeof sessionManager.appendMessage>[0]);
  }
  const { session } = await createAgentSession({
    cwd, agentDir,
    model: input.model,
    ...(input.modelRuntime ? { modelRuntime: input.modelRuntime } : {}),
    thinkingLevel: input.thinkingLevel ?? "low",
    resourceLoader: loader,
    sessionManager,
    settingsManager,
    noTools: "all",
    tools: names,
    customTools: input.tools,
  });
  // 子 agent 的会话也一样：工具不听中止时，中止照样落地（.scratch/tool-occupancy/spec.md L1）。
  installToolAbortGuard(session.agent, input.backgroundJobs ? { jobs: input.backgroundJobs } : {});
  try {
    await session.bindExtensions({});
    const registered = session.getAllTools().map((tool) => tool.name).sort();
    const active = session.getActiveToolNames().slice().sort();
    const expected = [...names].sort();
    if (JSON.stringify(registered) !== JSON.stringify(expected) || JSON.stringify(active) !== JSON.stringify(expected)) {
      throw new Error(`lookup session exposes unexpected tools: registered=${registered.join(",")} active=${active.join(",")}`);
    }
  } catch (error) {
    session.dispose();
    throw error;
  }
  return {
    subscribe: (listener) => session.subscribe(listener),
    prompt: (text) => session.prompt(text, { expandPromptTemplates: false }),
    abort: () => session.abort(),
    dispose: () => session.dispose(),
    sessionFile: () => sessionManager.getSessionFile(),
  };
}

// 代查和子 agent 一条回复的最大输出。Lead 是 16384；评审 agent 常在一次调用里写整份评审，16384 不够（2026-11-02 Run #222、#223）。
// 目录说的更小时用目录的。
export const LOOKUP_MAX_OUTPUT_TOKENS = 32_000;

/** 代查找不到能用的模型：用户停用的模型家族把目录里的模型都挡掉了。 */
export class LookupModelUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LookupModelUnavailableError";
  }
}

/**
 * 代查最后用的模型（工单 #647）。selectSmartModelSpec 已经跳过了停用的家族，只有它兜底到 Lead 自己的模型时还可能落到停用的一家：
 * 这时改用目录里第一个不属于停用家族的模型（有价格的按价格从低到高）。一个都没有就报错，不悄悄用停用的那一家。
 */
// prefer：strong 时（要判断力的意图用 Lead 自己的模型，工单 #773）按价格从高到低取，没有价格的排在最后。
export function lookupModelSpec(
  chosen: string, catalog: readonly LeadCatalogModel[], env: Record<string, string | undefined> = process.env,
  prefer: "cheap" | "strong" = "cheap",
): string {
  if (!isModelFamilyDisabled(chosen, env)) return chosen;
  const price = (model: LeadCatalogModel) => (model.price ? model.price.input + model.price.output : null);
  const rank = (model: LeadCatalogModel) => {
    const value = price(model);
    return value === null ? Number.POSITIVE_INFINITY : prefer === "strong" ? -value : value;
  };
  const allowed = catalog.map((model, index) => ({ model, index }))
    .filter(({ model }) => !isModelFamilyDisabled(`${model.provider}/${model.id}`, env))
    .sort((a, b) => rank(a.model) - rank(b.model) || a.index - b.index);
  const first = allowed[0]?.model;
  if (first) return `${first.provider}/${first.id}`;
  const family = modelFamilyOf(chosen);
  throw new LookupModelUnavailableError(
    `${family ? modelFamilyDisabledReason(family) : ""}Lead 的模型目录里没有别家的模型，子 agent 没有模型可用。`,
  );
}

/**
 * daemon 用的会话工厂：ModelRuntime 建一次，代查之间复用（工单 04：每次新建要跑一次模型发现）。登记 Lead 的 provider
 * （config.json），模型按 SmartModel 的选法：PLC_SMART_MODEL，否则按价格自动选的便宜模型（background-model.ts），否则 Lead 自己的模型。
 * 模型的配置（config.json 的 lead 段和相关的环境变量）变了时重建。同时到的几次代查共用一次建立。
 */
export function createLookupSessionFactory(input: {
  dataDir: string;
  env?: Record<string, string | undefined>;
  log?: (line: string) => void;
  // pi 的凭据文件。缺省和 Lead 一样用 pi 自己的（~/.pi/agent/auth.json）；测试给一个临时文件。
  authPath?: string;
}): LookupSessionFactory {
  const env = input.env ?? process.env;
  // leadSpec：Lead 自己的模型（跳过停用的家族），要判断力的意图没点名模型时用它（工单 #773）。
  type Prepared = {
    key: string; modelRuntime: ModelRuntime; model: NonNullable<ReturnType<ModelRuntime["getModel"]>>; spec: string; leadSpec: string;
  };
  let prepared: Promise<Prepared> | null = null;
  let preparedKey: string | null = null;
  const prepare = async (key: string, config: ReturnType<typeof loadLeadModelConfig>): Promise<Prepared> => {
    const modelRuntime = await ModelRuntime.create({
      allowModelNetwork: false, refreshOnCreate: false, ...(input.authPath ? { authPath: input.authPath } : {}),
    });
    const notes = await registerLeadProviders(modelRuntime, config, env, fetch, { maxOutputTokens: LOOKUP_MAX_OUTPUT_TOKENS });
    for (const note of notes) input.log?.(`[lookup] ${note}`);
    // The priced catalog decides what is cheap; without it, the model family in the registered ids.
    const catalog = await leadModelCatalog(config, env).then((result) => result.models, () => []);
    const known = catalog.length ? catalog : registeredLeadCatalog(config, modelRuntime);
    const choice = selectSmartModelSpec({ env, catalog: known, leadSpec: selectedLeadModelSpec(config, env) });
    if (choice.note) input.log?.(`[lookup] ${choice.note}`);
    const spec = lookupModelSpec(choice.spec, known, env);
    const { model } = await resolveLeadModel(modelRuntime, spec);
    const leadSpec = lookupModelSpec(selectedLeadModelSpec(config, env), known, env, "strong");
    return { key, modelRuntime, model, spec, leadSpec };
  };
  return async (request) => {
    const config = loadLeadModelConfig(input.dataDir, env);
    // 配置的指纹：只在内存里比较，不记下来（配置里可能有密钥的引用）。
    const key = createHash("sha256").update(JSON.stringify({
      config, smart: env.PLC_SMART_MODEL ?? null, lead: env.PLC_LEAD_MODEL ?? null,
      families: env[DISABLED_MODEL_FAMILIES_ENV] ?? null,
    })).digest("hex");
    if (!prepared || preparedKey !== key) {
      preparedKey = key;
      prepared = prepare(key, config);
      // 建不成时下一次再试，不把失败缓存下来。
      prepared.catch(() => { if (preparedKey === key) { prepared = null; preparedKey = null; } });
    }
    const { modelRuntime, model: chosenModel, spec: chosenSpec, leadSpec } = await prepared;
    // 派单器点名了模型（用户定的缺省执行者，工单 #735）：用它，不再按便宜的后台模型选。它属于停用的家族时报错，不换成别家。
    // 没点名、意图要判断力（代码评审、approve，工单 #773）：用 Lead 自己的模型。
    const named = request.model?.trim() || (request.judgment ? leadSpec : null);
    if (named && isModelFamilyDisabled(named, env)) {
      const family = modelFamilyOf(named);
      throw new LookupModelUnavailableError(`${family ? modelFamilyDisabledReason(family) : ""}子 agent 要用的 ${named} 属于这一家。`);
    }
    const model = named ? (await resolveLeadModel(modelRuntime, named)).model : chosenModel;
    const spec = named ?? chosenSpec;
    const session = await createIsolatedLookupSession({
      // 所有代查共用这两个空目录：会话在内存里，设置也在内存里，pi 不往里面写东西。
      workDir: join(input.dataDir, "lookup"),
      systemPrompt: request.systemPrompt,
      tools: request.tools,
      model,
      modelRuntime,
    });
    return { session, model: spec };
  };
}
