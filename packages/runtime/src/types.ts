import type { RunPurpose, RuntimeId, TypedFailure } from "@pi-lead-child/core";
import type { RuntimeProfile } from "./profile.js";
import type { FailureEvidence } from "./typed-failure.js";
import type { AttachableLaunch, EndedProcessRecord, LauncherIdentity } from "./launcher.js";
import type { ModelDiscovery } from "./model-discovery.js";

export interface RuntimeCapabilities {
  streaming: boolean;
  steering: boolean;
  resume: boolean;
  interrupt: boolean;
  approvals: boolean;
  mcp: boolean;
  executableReadOnlyReview: boolean;
}

export interface RuntimeStartRequest {
  itemId: number;
  runId: number;
  role: "executor" | "reviewer";
  purpose: RunPurpose;
  prompt: string;
  workdir: string;
  sessionDir?: string;
  model?: string;
  // 推理强度（effort）。adapter 换成自己 CLI 的控制：Claude Code 的 --effort、Codex 的
  // model_reasoning_effort、pi 的 --thinking。没有时不传，由 CLI 自己决定。
  effort?: string;
  resumeSessionId?: string;
  // 和 resumeSessionId 一起用：在这个 session 的副本上开一个新 session，原来的 session 不变。
  // 工单对话用它读一个暂停的 Run 的上下文：恢复控制之后还要续接那个 session。
  forkSession?: boolean;
  env: Record<string, string>;
  mcpServer?: { command: string; args: string[]; env?: Record<string, string> };
  // 通道派的代查（lead 的 agent-task/）：只读形态。CLI 没有自带工具，只连 mcpServer 这一个通道，不加载用户的设置和 hooks，
  // 系统提示词换成 systemPrompt。目前只有 Claude Code 实现它；不认识这个字段的 adapter 不能拿来跑代查。
  agentTask?: { systemPrompt: string };
  // 启动垫片放文件的目录（工单 14）。没有给出时，垫片用系统临时目录，进程结束后删除。
  launchDir?: string;
  // 这次执行自己的临时目录（core 的 run-temp.ts，工单 #809）。内核同时把 env.TMPDIR 设成它，pi 和 Codex 的命令直接用；
  // CLI 另有自己的临时目录设置时（Claude Code 的 CLAUDE_CODE_TMPDIR），adapter 把它也指到这里，并让沙箱能写它。
  tempDir?: string;
}

// daemon 重启后接管一个还在跑或已经退出的 CLI（spec D7，工单 15）。
// launch 是内核核对过身份的垫片。adapter 用 attachProcess 从它构造进程，从输出文件的开头读，
// 再用和 start 相同的解析处理它：不启动新进程，也不再发启动时的命令。
// 重新产生的事件和已经落库的事件 seq 相同，由内核去重。
export interface RuntimeAttachRequest {
  itemId: number;
  runId: number;
  role: "executor" | "reviewer";
  purpose: RunPurpose;
  workdir: string;
  model?: string;
  // 启动时是否给了 plc 工具通道。Claude 据此检查初始化消息里的通道状态，重放时要和启动时一致。
  toolChannel: boolean;
  // 启动时 resume 的外部 session。Codex 在重放出 thread id 之前用它。
  resumeSessionId?: string;
  launch: AttachableLaunch;
}

interface RuntimeEventBase {
  runId: number;
  seq: number;
  occurredAt: string;
}

export type RuntimeEvent = RuntimeEventBase & (
  | { type: "run.started"; runtime: RuntimeId; model: string | null }
  | { type: "session.updated"; externalSessionId: string; runtimeVersion?: string }
  | { type: "message.delta"; messageId: string; delta: string }
  | { type: "message.completed"; messageId: string; role: "assistant"; text: string; stopReason?: string }
  | { type: "tool.started"; callId: string; name: string; args: unknown }
  | { type: "tool.updated"; callId: string; name: string; update: unknown }
  | { type: "tool.completed"; callId: string; name: string; result: unknown }
  | { type: "tool.failed"; callId: string; name: string; error: string }
  | {
      type: "usage.updated"; mode: "delta" | "cumulative";
      // inputTokens 含缓存读写（ADR 0001）。cacheReadTokens、cacheWriteTokens 是其中的两部分，未缓存的输入是剩下的。
      // runtime 不报缓存时省略它们。
      inputTokens: number; outputTokens: number; totalTokens: number; costUsd: number | null;
      cacheReadTokens?: number; cacheWriteTokens?: number;
    }
  | { type: "run.completed"; exitCode: number; reason?: string }
  // failure 由 adapter 根据原生输出给出（spec D1）。errorCode 是 runtime 自己报的码，只作诊断。
  | { type: "run.failed"; exitCode: number | null; errorCode: string; error: string; failure: TypedFailure }
  | { type: "runtime.stderr"; text: string }
);

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RuntimeEventInput = DistributiveOmit<RuntimeEvent, keyof RuntimeEventBase>;

export interface RuntimeExit {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  externalSessionId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

// 一个 CLI 进程（工单 14）。adapter 经启动垫片启动 CLI，得到 launcher.ts 的 LaunchedProcess。
// 它和 node 的 ChildProcess 有同样的这些成员，所以 manager 和停止的代码不区分两者。
export interface RuntimeProcess {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  // 垫片的身份。工单 15 在 daemon 重启后据此认出还活着的垫片。
  readonly launcher?: LauncherIdentity;
  // daemon 正常停机时不再读这个进程，进程继续运行（工单 15）。只有垫片启动的进程有它。
  detach?(): void;
  // 垫片的看守结束的进程（工单 #696）：撞了 CPU 上限的，和执行结束时收掉的。进程退出以后才有。
  readonly endedProcesses?: readonly EndedProcessRecord[];
  readonly endedProcessesOmitted?: number;
}

export interface RuntimeHandle {
  readonly pid: number | null;
  readonly process?: RuntimeProcess;
  readonly events: AsyncIterable<RuntimeEvent>;
  send?(message: string): Promise<void>;
  steer?(message: string): Promise<void>;
  // 不停进程换模型和推理强度（工单 08，spec 5.3）：同一个 Run 接着跑，从下一次调用模型开始生效。只给要换的项。
  // adapter 没有它时，内核停在当前这一步，用同一个会话和新的参数重新拉起（新 Run 带 resumed_from_run_id）。
  setProfile?(change: { model?: string; effort?: string }): Promise<void>;
  interrupt(reason: string): Promise<void>;
  wait(): Promise<RuntimeExit>;
}

// 健康探针的输入（spec D2，工单 04）。model 是要检查的模型，没有时用 runtime 的默认模型。
export interface RuntimeProbeRequest {
  model: string | null;
  signal?: AbortSignal;
}

// checks 列出跑过的检查项，只作诊断。失败时 failure 用 D1 的同一张映射表。
// 探针不读取、不返回 CLI 打印的账号信息。
// timedOut：最后一条命令超时。超时说明不了安装坏了，所以 preflight 不因此挂起请求（工单 05）。
export type RuntimeProbeResult =
  | { ok: true; checks: string[] }
  | { ok: false; checks: string[]; failure: TypedFailure; timedOut?: boolean };

// preflight 的输入（工单 05）。preflight 只检查安装，不看模型和账号。
export interface RuntimePreflightRequest {
  signal?: AbortSignal;
}

export interface AgentRuntime {
  readonly id: RuntimeId;
  readonly capabilities: RuntimeCapabilities;
  // 健康账本按 profile 记录状态（spec D2）。没有给出时，内核用这个 runtime 的默认 profile。
  readonly profile?: RuntimeProfile;
  start(request: RuntimeStartRequest): Promise<RuntimeHandle>;
  // 接管 daemon 重启前启动的 CLI（工单 15）。adapter 没有它时，内核不接管这个 runtime 的 Run，
  // 改走孤儿回收。
  attach?(request: RuntimeAttachRequest): Promise<RuntimeHandle>;
  // 不发起模型调用、不花钱的健康探针（工单 04），例如版本命令和登录状态命令。
  // adapter 没有探针时，到了探针时间按通过处理，故障关闭。
  probe?(request: RuntimeProbeRequest): Promise<RuntimeProbeResult>;
  // 派发 claim 之前的安装检查（工单 05）：解释器满足要求、扩展文件存在、版本命令能运行。
  // 它是探针的前一段，不检查账号：登录状态命令在 API key 这类配置下可能误判，claim 时不能因此挂起派发。
  // adapter 没有它时，preflight 只做模型和工作区的检查。
  preflight?(request: RuntimePreflightRequest): Promise<RuntimeProbeResult>;
}

// 环境变量表。目录和默认模型读它，测试可以注入自己的表。
export type RuntimeEnv = Record<string, string | undefined>;

// 一家模型（工单 #647）：怎样从模型 id 的一段认出它。model-family.ts 用它。
export interface ModelFamilyDefinition {
  id: string;
  // 给人看的名字。
  label: string;
  // 一段（小写）以这些词开头、后面是分隔符、数字或结尾，就算这一家。
  words: readonly string[];
  // 一段就是这些 provider 名，也算这一家。
  providers?: readonly string[];
  // 词以外的认法（例如 OpenAI 的 o 系列：o1、o3-mini）。
  pattern?: RegExp;
}

// 模型目录与校验（spec D8）。
export interface RuntimeModelRules {
  // 没有指定模型时用的模型。返回 undefined 时，由 CLI 自己决定。
  defaultModel(env?: RuntimeEnv): string | undefined;
  // defaultModel 没给时，CLI 自己会用的模型（例如 pi 读它的 settings.json）。不知道时为 null。
  // 停用的模型家族（model-family.ts，工单 #647）按它判断一次不指定模型的 Run 会落到哪一家。
  cliDefaultModel?(env?: RuntimeEnv): string | null;
  // 这个 runtime 只能跑的那一家模型（Codex 只跑 GPT）。能跑任何一家的 runtime（pi）不写。
  // 家族的名字和认法由 adapter 声明，内核不按 runtime 的名字写分支（spec D8）。
  nativeFamily?: ModelFamilyDefinition;
  // 把派发里的模型名换成 CLI 接受的名字。模型名已经去掉首尾空白，并且不为空。
  // 模型不属于这个 runtime 时抛错，这样在创建 Run 之前就拒绝它。
  resolve(model: string): string;
}

// 一个 runtime 在 registry 里的登记项（spec D8，工单 12）。
// 内核按 runtime id 从 registry 读这些知识，不按 runtime 的名字写分支。
// 新增一个 runtime：写一个 AgentRuntime 和它的 RuntimeAdapter，再在 registry 的装配处登记。
export interface RuntimeAdapter<Options = unknown> {
  // Fixed noninteractive SSH worker command. The remote account supplies its own configuration.
  readonly sshCommand?: readonly string[];
  readonly id: RuntimeId;
  // 给人看的名字。失败标题、检查点和通知都用它。
  readonly displayName: string;
  readonly capabilities: RuntimeCapabilities;
  readonly models: RuntimeModelRules;
  // usage 事件是否带 USD 成本。配置了 USD 预算的工单只能派给带成本的 runtime。
  readonly reportsCost: boolean;
  // 类型化失败的分类（spec D1）。内核只对没有类型的失败调用它，例如进程退出却没有终止事件。
  classifyFailure(evidence: FailureEvidence): TypedFailure;
  // 本机目录用：这个 CLI 的可执行文件。找不到时返回 null。cwd 是项目的根目录。
  locateExecutable(cwd: string): string | null;
  // 模型目录：问 CLI 自己接受哪些模型和 effort 档位（model-discovery.ts）。只读，不读凭据。
  // 没有它，或者它返回 ok=false 时，这个 runtime 的目录是 unknown。
  discoverModels?(context: { cwd: string; env?: RuntimeEnv; timeoutMs?: number }): Promise<ModelDiscovery>;
  // child 命令里的 $TMPDIR 和后台命令输出的位置（给 Lead 的 read_run_events 用）。它们和 Lead 的沙箱 $TMPDIR 不同。
  // tempDir 是这次执行的临时目录（RuntimeStartRequest.tempDir）。CLI 在它下面另建目录时，adapter 用它换算出命令里的 $TMPDIR。
  // 没有它时，命令里的 $TMPDIR 就是 tempDir，没有后台命令的输出位置。
  tempFiles?(context: { workdir: string | null; sessionId: string | null; tempDir: string }): { tmpdir: string; tasks: string | null } | null;
  // 按 daemon 的默认配置创建一个可以启动的实例。options 覆盖默认配置。
  create(options?: Options): AgentRuntime;
  // For portable execution, exclude extensions that require the Gateway database.
  createWorker?(options?: Options): AgentRuntime;
}
