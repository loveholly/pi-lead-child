// 工单以外的 UI 操作的定义（仓库 AGENTS.md「UI Actions」，.scratch/ui-action-parity/plan.md P01）。形状照工单操作
// （ticket-actions/types.ts）：每个操作只定义一次，写明目标类型、输入（protocol 的 UI_ACTION_INPUT_SCHEMAS）、谁能做、
// 是否对外、是否不可逆、用户去哪里点、现在能不能做（available）、真正执行（run）。页面（HTTP）和 Lead（list_actions、
// perform_action）都经过 index.ts 的 runUiAction，所以两个入口做同样的检查，记同样的账本，只是 actor 不同。
import type { RuntimeDisabledBy, RuntimeId, RuntimeSwitchBy } from "@pi-lead-child/core";
import type {
  ActionPermission, AutoBudgetDto, AutoBudgetLimits, ChannelCardAction, ConnectionDto, LocalMcpLaunch, StartConnectionResponse, ChannelCardDto, ChannelPolicyParams, ChannelPolicyReplayResult, ChannelPolicyTestRequest, ChannelPolicyTestResult,
  BackgroundJobState, BackgroundModelState, CompactLeadContextRequest, CompactLeadContextResult, FollowUpActionResult, LeadModelCatalog, LeadQueue, LeadModelChoice, LeadModelSwitchResult, MemoryHindsightDto, MemoryTestResponse,
  HandbookRehearsal, HandbookRehearsalRequest, ModelSettingsDto, SetSummaryModelRequest, SummaryModelSlot,
  RuntimeSettingsDto, RuntimeSettingsRequest, SaveFastModelRequest, SaveModelProviderRequest, Scope, SetBrainChainRequest,
  SchedulerSnapshot, SetFastChainRequest, SignalSourceDto, TimerOrigin, UiActionTargetType, UserActionRequest,
  CancelSubscriptionLoginRequest, RemoveSubscriptionAccountRequest, RenameSubscriptionAccountRequest, SetSubscriptionScheduleRequest,
  SetSubscriptionStrategyRequest, StartSubscriptionLoginRequest, SubmitSubscriptionLoginCodeRequest, SubscriptionsDto,
} from "@pi-lead-child/protocol";
import type { Db, OwnerActionInput } from "@pi-lead-child/store";
import type {
  ChannelEditedMessage, ChannelOpenCard, ChannelReaction, ChannelSentMessage, ChannelSignInFailure,
} from "../channels/types.js";
import type { ActionAttribution } from "../ticket-actions/attribution.js";
import type { SmartTextComplete } from "../smart-model/types.js";
import type { TicketActionHost } from "../ticket-actions/lifecycle.js";
import type { PullRequestRunner } from "../coordinator/delivery.js";
import type { NotesMemory } from "../memory/notes-memory.js";
import type { WidgetCommandRunner } from "../pipeline/widget-source-runner.js";
import type { SignalCollectResult } from "../pipeline/signal-source-runner.js";
import type { ExternalContentSource, RuleChangeConfirm } from "./external-content.js";
import {
  TicketActionError,
  type Availability, type TicketActionAuthority, type TicketActionCaller, type TicketActionErrorCode,
} from "../ticket-actions/types.js";

// 谁在调用：和工单操作一样。页面是你本人（带上发出请求的凭证和来源），Lead 带上当前这一轮的 id。
// externalContent：这一轮带着外部内容（external-content.ts），写明是哪些。daemon 记，Lead 改不了。没有时为 null 或不给。
// confirmation：用户在改规则的确认卡上点了「确认这一次」，系统凭这张卡、以 Lead 代用户的名义执行卡上存下的那一个操作
// （rule-change-confirmations.ts）。只有确认卡的执行会给它；操作层只认卡上存下的操作和参数。Lead 的工具不给它。
// timerOrigin：这次动定时器是谁要求的（timers.ts，spec D16）。Lead 的工具按这一轮的来历算，模型改不了；不给时按 by 算。
export type UiActionCaller =
  | Extract<TicketActionCaller, { kind: "user" }>
  | (Extract<TicketActionCaller, { kind: "lead" }> & {
    externalContent?: readonly ExternalContentSource[] | null;
    confirmation?: { id: string; bindingId: number };
    timerOrigin?: TimerOrigin | null;
  });
export type UiActionAuthority = TicketActionAuthority;

// 执行器的开关（apps/daemon 的 runtime-settings.ts 的 RuntimeSettings）。设置页和 Lead 都经过操作层调它的 update。
export interface RuntimeSwitchService {
  get(): RuntimeSettingsDto;
  // 这个执行器是谁停用的。没停用、或者来历不明时为 null（按用户停用的处理）。
  disabledBy(runtime: RuntimeId): RuntimeDisabledBy | null;
  update(request: RuntimeSettingsRequest, by: RuntimeSwitchBy): Promise<RuntimeSettingsDto>;
  // 停用的模型家族（工单 #647，runtime 的 model-family.ts）。没有时操作报「还没有启动」。
  modelFamilies?(): ModelFamilyEntry[];
  updateModelFamily?(request: ModelFamilySwitchRequest, by: RuntimeSwitchBy): Promise<ModelFamilyEntry[]>;
  // 用户定的缺省执行者和核查员（工单 #735，runtime 的 agent-defaults.ts）。没有时操作报「还没有启动」。
  agentDefaults?(): AgentDefaultEntry[];
  updateAgentDefault?(request: AgentDefaultRequest, by: RuntimeSwitchBy): Promise<AgentDefaultEntry[]>;
}

// 一个角色的缺省（工单 #735）：执行者或核查员。value 为 null 是没定（各入口按原来的规则选）。
export interface AgentDefaultEntry {
  role: "executor" | "reviewer";
  value: { runtime: RuntimeId; model: string | null; effort: string | null } | null;
  // 定了、但现在被停用的执行器或模型家族挡住：为什么。各入口这时按规则挑下一个允许的候选。
  blocked: string | null;
  setBy: RuntimeDisabledBy | null;
}

// 定或者清掉一个角色的缺省。value 为 null 是清掉。
export interface AgentDefaultRequest {
  role: "executor" | "reviewer";
  value: { runtime: string; model?: string | null; effort?: string | null } | null;
}

// 一家模型的开关（工单 #647）。
export interface ModelFamilyEntry {
  id: string;
  label: string;
  enabled: boolean;
  // 谁停用的。没停用、或者来历不明时为 null（按用户停用的处理）。
  disabledBy: RuntimeDisabledBy | null;
}

export interface ModelFamilySwitchRequest {
  family: string;
  enabled: boolean;
}

// 操作层要的服务。它们在 daemon 里建（engine 不 import daemon），由两个入口各自交进来，是同一个对象。
// 没有的服务（测试、还在启动）：用到它的操作报「还没有启动」。
export interface UiActionServices {
  // Only the signed local desktop / temporary CLI admin route supplies this capability.
  providerAccess?: (input: import("@pi-lead-child/protocol").ProviderCommand) => Promise<unknown>;
  phoneAccess?: (input: import("@pi-lead-child/protocol").UiActionInputOf<"phone_access","manage">) => Promise<unknown>;
  localSsh?: (input: import("@pi-lead-child/protocol").SshRequest) => Promise<import("@pi-lead-child/protocol").SshView>;
  runtimeSettings?: RuntimeSwitchService;
  // 外部消息卡（daemon 的通道 hub）。通道在 Lead 会话之后才建好，没有接任何来源时没有它。
  channelCards?: ChannelCardActionService;
  // 往外部来源的一个对话里直接发消息（通道 hub 的 sendMessage），不经过卡片。和 channelCards 同时有。
  channelMessages?: ChannelMessageService;
  // 自动代你处理的「测一条消息」（通道 hub 的 testPolicy）：要快模型和来源的上下文。和 channelCards 同时有。
  channelPolicyTests?: ChannelPolicyTestService;
  // 交接说明的「预演一条消息」（通道 hub 的 rehearseHandbook）：要快模型。和 channelCards 同时有。
  channelHandbookRehearsal?: { rehearse(request: HandbookRehearsalRequest): Promise<HandbookRehearsal> };
  // Lead 自己的模型（daemon 的 lead-models.ts）。Lead 的会话建好以后才有。
  leadModels?: LeadModelService;
  // Lead's context: compact it on request (daemon's server.ts, 2026-11-18). Only after Lead's session is built.
  leadContext?: LeadContextService;
  // The model that background work uses (lead's background-model.ts, daemon's server.ts, 2026-11-20): the cheap models
  // now and the resolved choice. Without it, Lead cannot choose a background or shadow model (nothing to check against).
  backgroundModels?: BackgroundModelService;
  // Lead 忙时排着的外部消息（daemon 的 lead-input.ts，工单 10）。Lead 的会话建好以后才有。
  leadQueue?: LeadQueueService;
  // Lead 忙时用户排着的追问（daemon 的 server.ts，用户 2026-10-28）。Lead 的会话建好以后才有。
  followUps?: FollowUpQueueService;
  // Lead 调度器现在的样子（daemon 的调度器，lead-scheduler spec D12）：只读，GET /v1/lead/scheduler 用。Lead 的会话建好以后才有。
  leadScheduler?: { snapshot(): SchedulerSnapshot };
  // 设置 → 模型（daemon 的 model-settings.ts，2026-10-29）。Lead 的会话建好以后才有（换大脑的模型要用会话）。
  modelSettings?: ModelSettingsService;
  // 设置 → 模型的订阅（daemon 的 subscriptions.ts，模型配置方案 C 的 S2）。Lead 的会话建好以后才有。
  subscriptions?: SubscriptionsService;
  // 设置 → 记忆的 Hindsight 部分（daemon 的 memory-controller.ts，2026-10-29）。daemon 托管记忆服务时才有。
  memorySettings?: MemorySettingsService;
  // Lead 的笔记记忆（daemon 的 NotesMemory：写 notes，再交给 Hindsight）。常驻偏好的改、删、撤销经过它。
  // 没有时（测试）操作层用一个不接后端的 NotesMemory：笔记照样写进 notes，daemon 下一次同步再交给 Hindsight。
  notesMemory?: NotesMemory;
  // 控件的数据源跑命令用的（daemon 里是 Lead 的 bash 沙箱，和后台检查同一个）。建、改数据源时先跑一次，看输出能不能画成卡。
  // 没有时（测试、没接沙箱）带数据源的建和改被拒绝。
  widgetCommands?: WidgetCommandRunner;
  // 便宜模型的自由文本补全（Lead 的 SmartModel 的 LLM 后端，和把对话整理成事实的是同一个）。代回复风格的提炼用它。
  // Lead 的会话建好以后才有；没有 LLM 后端时返回 null。
  textModel?: () => SmartTextComplete | null;
  // 工单操作的宿主（daemon 的用户操作服务，和页面上的工单操作是同一个）：确认卡放行 Lead 被拦下的工单操作时用它。
  ticketActions?: { host: TicketActionHost; pullRequestRunner?: PullRequestRunner };
  // Lead 自己装 MCP 和 skill（2026-11-02，.scratch/lead-self-install/spec.md）。daemon 交进来；没有的部分，用到它的操作报还没有启动。
  installs?: InstallServices;
  // PLC 的数据目录：核查证据的补挂（review-evidence.ts）把图片存进它的 attachments/。没有时报「还没有启动」。
  dataDir?: string;
  // 来源的连接方式（daemon 的通道设置，2026-11-02）：登录、换方式、「代你往来源里写」开关。通道接好以后才有。
  channelConnections?: ChannelConnectionService;
  // 来源的固定订阅（设置 → 消息通道 → 固定订阅，2026-11-25）。daemon 的通道设置；通道没有启动时没有。
  channelSubscriptions?: ChannelSubscriptionService;
  // 信号源（daemon 的 signal-source-runner，用户 2026-11-12）：试跑一次、马上跑一次。连接中心和 Lead 的沙箱接好以后才有；
  // 没有时（测试、没接沙箱）建、试跑、改命令、马上跑被拒绝，暂停、恢复、删除照常。
  signalSources?: SignalSourceService;
  // Topics (daemon's topics.ts, user 2026-11-25): the live sessions of the topics. Only after Lead's session is built.
  // Without it (tests) a topic that was opened without an opening has none, and nothing answers in it.
  topics?: TopicsService;
  // The budget for automatic model calls (daemon's server.ts, ticket #553): read the limits, write them to config.json and
  // apply them at once. Only after Lead's session is built.
  autoBudget?: AutoBudgetService;
  // 常设规则（工单 #634，standing-approvals.ts）：建规则时判断底线要的。daemon 交进来；没有时建规则被拒绝（还没有启动）。
  standingApprovals?: StandingApprovalServices;
}

export interface StandingApprovalServices {
  // 筛查一条命令（lead 的 hands.ts 的 screenForStanding）。认凭证路径的函数在 lead 包里，engine 拿不到，所以由 daemon 交进来。
  screenHostCommand(input: { command: string; cwd: string; spendsMoney: boolean }): {
    hits: ReadonlyArray<{ rule: string }>; logged: ReadonlyArray<{ rule: string }>;
  };
  // 一次连接写入的确认（connections hub 的 confirmation）。没有、或者已经从内存里删掉时为 null。
  connectionConfirmation(id: string): { key: string; label: string; tool: string; state: string } | null;
  // 这个连接的这个工具是不是声明了会删除或覆盖（MCP 注解 destructiveHint: true）。
  isDestructiveTool(key: string, tool: string): boolean;
}

export interface AutoBudgetService {
  get(): AutoBudgetDto;
  // Writes config.json (lead.autoBudget) and applies the limits to the running budget. Returns the new state.
  set(limits: AutoBudgetLimits): AutoBudgetDto;
}

export interface TopicsService {
  // The topic was opened without an opening: its own session writes one as the first turn. Returns before the model answers.
  generateOpening(topicId: number, options: { bindingId: number | null }): void;
  // The topic was closed: release its live session.
  closed(topicId: number): void;
  // Is this model (provider/id with an optional effort suffix) one that Lead can use? Throws an Error that says why not
  // and which ones are available. The topic's session switches to its model at its next turn.
  checkModel(spec: string): Promise<void>;
}

export interface SignalSourceService {
  // 调连接、跑命令、解析条目，不写事件。
  collect(source: Pick<SignalSourceDto, "name" | "fetch" | "command">): Promise<SignalCollectResult>;
  // 马上跑一次（写事件）。
  runNow(name: string): Promise<{ ok: true; emitted: number } | { ok: false; error: string }>;
}

/** 一个来源的连接方式现在的样子（没有密钥）。 */
export interface ChannelConnectionState {
  source: string;
  label: string;
  // 现在用的方式。
  mode: string;
  // 能选的方式：要不要登录、要不要单独打开「代你写」。
  modes: Array<{ mode: string; needsSignIn: boolean; writesSwitch: boolean }>;
  // 现在的方式要单独打开「代你往来源里写」时，开关的值；不需要时是 null。
  writes: boolean | null;
  // 现在不能往来源里写的原因（ChannelAdapter.writesBlocked）。能写时是 null。
  writesBlocked: string | null;
  // 最近一次登录：等你登录、成功、失败、取消。没有登录过时是 null。expiresAt 是还在等时窗口关掉的时间。
  // code 是没有成功的原因（设置页按它写话），error 是给 Lead 和日志的一句话。
  signIn: {
    mode: string; state: "waiting" | "done" | "failed" | "cancelled"; startedAt: string; expiresAt: string | null;
    code: ChannelSignInFailure | null; error: string | null;
  } | null;
}

// 来源的连接方式（daemon 的 channel-settings.ts）。设置页和 Lead 都经过操作层调它。不对的输入、不认识的来源抛 UiActionError。
export interface ChannelConnectionService {
  state(source: string): ChannelConnectionState | null;
  // 打开登录窗口（不等用户登录完）。登录成功、检查通过以后保存密钥、换到这种方式、重连。
  signIn(source: string, mode: string): ChannelConnectionState;
  cancelSignIn(source: string): ChannelConnectionState;
  // 换到一种不用登录的方式，并重连。
  useMode(source: string, mode: string): Promise<ChannelConnectionState>;
  setWrites(source: string, allowed: boolean): ChannelConnectionState;
}

/** 一个来源的固定订阅现在的样子（2026-11-25）。 */
export interface ChannelSubscriptionsState {
  source: string;
  label: string;
  // 条目的写法（来源给的，ChannelSubscriptionControl.entryHint）。
  entryHint: string;
  // 固定订阅的对话：不管最近有没有对话都算订阅。
  pinned: string[];
  // 配置里的排除名单（只读）：优先于固定订阅。
  excluded: string[];
}

// 来源的固定订阅（daemon 的 channel-settings.ts）。设置页和 Lead 都经过操作层调它。不对的输入、不认识的来源抛 UiActionError。
export interface ChannelSubscriptionService {
  subscriptions(source: string): ChannelSubscriptionsState | null;
  // 加一条（已经有同一个时不变）、删一条（没有时抛 invalid_input）。马上生效：来源每次判断订阅时现读。
  pin(source: string, entry: string): ChannelSubscriptionsState;
  unpin(source: string, entry: string): ChannelSubscriptionsState;
}

// 加、授权、断开连接（packages/connections 的 ConnectionHub，daemon 包一层：hub 的 ConnectionError 换成 UiActionError）。
export interface ConnectionInstallService {
  // 一个连接现在的样子（设置页的同一份 DTO）。没有这个 key 时为 null。
  get(key: string): ConnectionDto | null;
  // 加远程 MCP：不要授权时直接连上；要授权时先建行，等用户授权。
  requestRemote(url: string, meta: { actor: "user" | "lead"; reason: string }): Promise<{
    state: "connected" | "needs_authorization"; connection: ConnectionDto; toolCount: number | null;
    // 这一行在这次以前就连着（或者在等重新授权）：不是这次加的。
    existing: boolean;
  }>;
  // 开始授权流程（页面打开 authorizeUrl）。和 POST /v1/connections/<key>/start 是同一个函数。
  start(key: string): Promise<StartConnectionResponse>;
  // 断开：吊销令牌、停掉本地进程；请求过还没授权的撤回。和 POST /v1/connections/<key>/disconnect 是同一个函数。
  disconnect(key: string): Promise<ConnectionDto>;
  // 加本地 MCP：按固定好的启动参数起进程、读工具。起不来时抛错，不留下行。
  addLocal(launch: LocalMcpLaunch, meta: { actor: "user" | "lead"; reason: string }): Promise<{ connection: ConnectionDto; toolCount: number }>;
}

// 查 npm、PyPI、GitHub 用的 fetch（测试换成假的）。
export type InstallFetch = (input: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response>;

export interface InstallServices {
  connections?: ConnectionInstallService;
  // PLC 自己的 skill 目录。不给时是 <数据目录>/skills（core 的 dataDir）。
  skillsDir?: string;
  // Lead 自带的 skill 的名字：装的 skill 不能和它们重名。
  reservedSkillNames?: () => readonly string[];
  fetch?: InstallFetch;
  // 本机有没有 npx、uvx（审查 PyPI 包时要 uvx）。不给时都当作有。
  hasExecutable?: (name: "npx" | "uvx") => boolean;
}

// 用户排着的一条追问（protocol 的 lead-follow-ups.ts）。
export interface FollowUpEntry {
  // 用户那一轮的 turn id，也是操作层 follow_up 的目标编号。
  turnId: string;
  // 用户的原话（给 Lead 看时截短）。
  text: string;
  // 用户发出它的时间（ISO）。
  at: string;
  // 它不在 pi 的队列里，要等这一轮结束后单独开一轮（daemon 的 carryOverTurns）：插不进正在跑的这一轮。
  heldForOwnTurn: boolean;
  // heldForOwnTurn 时为什么要单独开一轮，用户能看懂的一句话（不带句号）。不给时按「这一轮读过外部内容」说。
  heldReason?: string | null;
}

// 用户排着的追问（daemon 的 queuedInputs 和 carryOverTurns）。状态栏和 Lead 都经过操作层调它。
// steer、cancel 执行时再核对一次：这条还排着（没有在这期间交给 Lead），否则抛 UiActionError。
export interface FollowUpQueueService {
  // 排着的追问，按用户发出的先后。
  snapshot(): FollowUpEntry[];
  // 插进 Lead 正在做的这一轮：pi 的队列按原来的先后放回去，这一条改成 steer。
  steer(turnId: string): Promise<FollowUpActionResult>;
  // 不再发给 Lead：从 pi 的队列（或者等单独开一轮的队列）里拿掉，这一轮不再被回答。by 写进账本，例如「user via Mac 网页（binding 3）」。
  cancel(turnId: string, by: string): Promise<FollowUpActionResult>;
}

// Lead 忙时排着的外部消息（protocol 的 lead-queue.ts）。状态栏、面板和 Lead 都经过操作层调它。
export interface LeadQueueService {
  // 排着的对话（按 Lead 处理的顺序）和 Lead 在不在一轮里。
  snapshot(): LeadQueue;
  // 排到下一个：这一轮结束以后 Lead 先处理这个对话。返回排好以后的样子。
  moveNext(key: string): LeadQueue;
  // 移出队列：你自己处理。这个对话排着的消息的卡结束（和卡上的「我自己回」一样），Lead 不再处理它们。by 写进卡的账本。
  remove(key: string, by: string): Promise<LeadQueue>;
}

// 设置 → 模型（protocol 的 model-settings.ts）：大脑和直觉的分工、服务商、直觉的每一条。设置页和 Lead 都经过操作层调它。
// 校验不过时抛 UiActionError（invalid_input：说明哪里不对；not_found；unavailable）。
export interface ModelSettingsSummary {
  brain: { chain: string[]; current: string; providers: string[] };
  fast: { chain: string[]; models: Array<{ id: string; name: string; host: string | null; keySet: boolean }>; llmFallback: string | null };
  maxBackups: number;
  // 订阅的账号（SubscriptionsService.summary）。订阅服务没起来时没有。
  subscriptions?: SubscriptionsSummary;
}

export interface ModelSettingsChange {
  // 一句话说改了什么，账本和 Lead 都用它（不带 key）。
  summary: string;
  // 大脑的分工：now 已经换好；after_turn 这一轮结束以后换；unchanged 主用没变。别的改动没有它。
  applied?: "now" | "after_turn" | "unchanged";
  // 要告诉用户的一句话（例如换了主机，原来的 key 删掉了）。没有时为 null。
  note?: string | null;
  // 新加的那一条直觉的编号。
  id?: string;
}

// 设置 → 记忆的 Hindsight 部分（protocol 的 memory-hindsight.ts）：摘要模型、写入情况。设置页和 Lead 都经过操作层调它。
export interface MemorySettingsSummary {
  enabled: boolean;
  summaryModels: Array<{ slot: string; model: string | null; source: string; problem: string | null }>;
  writes: { notes: number; completed: number; pending: number; failed: number; lastError: string | null };
}

export interface MemorySettingsChange {
  // 一句话说改了什么，账本和 Lead 都用它。
  summary: string;
  // 要告诉用户的一句话（例如记忆服务要重启）。没有时为 null。
  note: string | null;
}

export interface MemorySettingsService {
  // 不查 Hindsight 的概要。list_actions 给 Lead 看的就是它。
  summary(): MemorySettingsSummary;
  // 页面用的整份（加上记忆库的统计）。
  hindsight(): Promise<MemoryHindsightDto>;
  setSummaryModel(request: SetSummaryModelRequest): Promise<MemorySettingsChange>;
  testSummaryModel(slot: SummaryModelSlot): Promise<MemoryTestResponse>;
  retryFailedWrites(): Promise<MemorySettingsChange>;
}

export interface ModelSettingsService {
  // 不拉目录的概要。list_actions 给 Lead 看的就是它。
  summary(): ModelSettingsSummary;
  // 页面用的整份（拉各个服务商的目录）。
  get(): Promise<ModelSettingsDto>;
  setBrainChain(request: SetBrainChainRequest): Promise<ModelSettingsChange>;
  saveProvider(request: SaveModelProviderRequest): Promise<ModelSettingsChange>;
  removeProvider(name: string): Promise<ModelSettingsChange>;
  saveFastModel(request: SaveFastModelRequest): Promise<ModelSettingsChange>;
  removeFastModel(id: string): Promise<ModelSettingsChange>;
  setFastChain(request: SetFastChainRequest): Promise<ModelSettingsChange>;
  testFastModel(id: string): Promise<MemoryTestResponse>;
}

// 设置 → 模型的订阅（protocol 的 model-subscriptions.ts）：GitHub Copilot 和 Codex 的账号、登录、换号方式。
// 校验不过时抛 UiActionError。
export interface SubscriptionsSummary {
  // 每种订阅：登录了的账号（provider 名和名字）和换号方式。不查额度。
  subscriptions: Array<{ base: string; accounts: Array<{ provider: string; label: string | null; loggedIn: boolean }>; strategy: string }>;
  // 正在进行的登录。
  logins: Array<{ id: string; provider: string; state: string }>;
}

export interface SubscriptionsChange {
  summary: string;
  note?: string | null;
  // 开始登录时：这次登录的编号，页面据此显示登录地址或者设备码。
  login?: string;
}

export interface SubscriptionsService {
  summary(): SubscriptionsSummary;
  get(): Promise<SubscriptionsDto>;
  startLogin(request: StartSubscriptionLoginRequest): Promise<SubscriptionsChange>;
  submitLoginCode(request: SubmitSubscriptionLoginCodeRequest): Promise<SubscriptionsChange>;
  cancelLogin(request: CancelSubscriptionLoginRequest): Promise<SubscriptionsChange>;
  removeAccount(request: RemoveSubscriptionAccountRequest): Promise<SubscriptionsChange>;
  renameAccount(request: RenameSubscriptionAccountRequest): Promise<SubscriptionsChange>;
  setStrategy(request: SetSubscriptionStrategyRequest): Promise<SubscriptionsChange>;
  setSchedule(request: SetSubscriptionScheduleRequest): Promise<SubscriptionsChange>;
}

// Lead 的模型和推理强度（protocol 的 lead-models.ts）。会话输入框和 Lead 都经过操作层调它的 switch。
export interface LeadModelService {
  // 正在用的和你选的。不拉目录。
  state(): { current: LeadModelChoice; selected: LeadModelChoice };
  // 可选的模型：所有 provider 的目录，带能不能看图、推理强度和额度封禁。
  catalog(): Promise<LeadModelCatalog>;
  // 换模型：查它在不在目录里、推理强度支不支持（不支持时抛错，说明可选的），写进 config.json 的 lead.models（排第一），
  // Lead 空闲时马上换，正在回答时这一轮结束后换。
  switch(choice: LeadModelChoice): Promise<LeadModelSwitchResult>;
  // Lead 的会话此刻挂着的模型（provider/id），带订阅的账号（protocol 的 LeadModelCatalog.inSession）。不知道时为 null。
  // 没有它的服务（测试的替身）：GET /v1/lead/models?live=1 不给这个字段。
  inSession?(): string | null;
}

// The model that background work uses (protocol's background-model.ts). The daemon builds it from Lead's priced catalog.
export interface BackgroundModelService {
  // The setting, the model in use, the cheap models and the skipped ones. Reads the catalog (30 s cache).
  state(): Promise<BackgroundModelState>;
  // The last state without waiting, for list_actions. null before the first read.
  snapshot(): BackgroundModelState | null;
  // The setting changed (background_model.set): users of the model that read it once (Hindsight) pick it up.
  changed?(): void;
  // The health of each background job (engine's background-health.ts): background model, channel memory, Hindsight.
  // Not given: background_model.read returns no jobs.
  jobs?(): BackgroundJobState[];
}

export interface LeadContextService {
  // The model Lead uses now (provider/id) and about how many tokens its context has (null: not known).
  state(): { model: string; tokens: number | null };
  // Compact now or after the current unit (lead_context / compact). byUser: the user asked for it (the page, or Lead in the
  // user's own live turn); the hold rule reads it (lead's manualCompactionHold). An unknown model throws invalid_input.
  compact(request: CompactLeadContextRequest, options: { byUser: boolean }): Promise<CompactLeadContextResult>;
}

export interface ChannelPolicyTestService {
  // 一条消息：请求 A、B 真的打分，再按给的参数算。
  test(source: string, request: ChannelPolicyTestRequest): Promise<ChannelPolicyTestResult>;
  // 过去 24 小时的消息，按 before（现在生效的）和 after（给的）两份参数各算一遍。
  replay(source: string, before: ChannelPolicyParams, after: ChannelPolicyParams): Promise<ChannelPolicyReplayResult>;
}

export interface ChannelMessageService {
  // 这个来源能不能直接发消息。
  canSend(source: string): boolean;
  // 不能往这个来源里写的原因（例如用户关掉了「代你发消息」，ChannelAdapter.writesBlocked）。能写、或者说不出原因时是 null。
  blockedReason?(source: string): string | null;
  // 发一条。出错时抛带 code 的 ChannelActionError（not_found：对话找不到；outbound_failed；unavailable）。
  // 这个对话里等你的卡，只在这条消息回它时结束（工单 #611）；cardId 是这条消息做的那张卡；seenBefore 是你这一轮开始的时间（engine 的 ChannelHub.sendMessage）。
  // forUser：你本人或者 Lead 在你这一轮里代你发。false 是 Lead 自己发的：Lead 判断，署名写 auto-reply，回复等你的卡时留撤回窗口；
  // event 是回复的那条消息事件。refusal：用固定的话拒绝（不是固定的话、授权表不让、外部客户或外部共享的对话时抛 invalid_action）。
  send(conversationId: string, input: {
    text: string; words: "user" | "assistant"; by: string; forUser: boolean; cardId?: number; event?: number; seenBefore?: number | null;
    refusal?: boolean;
    // 回复落点的核对（工单 #589）拦下以后，调用方确认这段话就是回这个对话的：不再核对。
    targetChecked?: boolean;
    // Lead 按交接说明的例外核对条件的依据（工单 #922，engine 的 ChannelHub.sendMessage）。
    exceptionBasis?: string;
    // 替一张工单问的：第一次没发出去、重试才发出去时，由 hub 在发出去以后登记（工单 #923）。
    question?: { ticketId: number; decisionId?: number; actor: "user" | "lead" };
  }): Promise<ChannelSentMessage>;
  // 回一个表情（缺省回对方最后一条）。出错时抛带 code 的 ChannelActionError（invalid_action：表情名不对；not_found；outbound_failed）。
  react(conversationId: string, input: { emoji: string; seq?: number; remove?: boolean; by: string; seenBefore?: number | null }): Promise<ChannelReaction>;
  // 改一条用户自己的账号发的消息（engine 的 ChannelHub.editMessage，2026-11-02）。出错时抛带 code 的 ChannelActionError
  // （invalid_action：文字是空的、是别人的消息；not_found；unavailable；outbound_failed）。没有时不能改消息。
  edit?(conversationId: string, input: {
    ref: string; text: string; words: "user" | "assistant"; by: string; forUser: boolean;
  }): Promise<ChannelEditedMessage>;
  // 还在等你的卡（Lead 发完消息自查用）。
  openCards(): ChannelOpenCard[];
}

// 外部消息卡的动作（engine 的 ChannelHub.act、actionsFor）。by 写进卡的账本，例如「user via Mac 网页（binding 3）」。
// act 出错时抛带 code 的 ChannelActionError（not_found、conflict、invalid_action、outbound_failed、unavailable）。
export interface ChannelCardActionService {
  // 这张卡现在能做的动作（和页面上的按钮是同一份）。
  actionsFor(cardId: number): ChannelCardAction[];
  // forUser：你本人（页面）或者 Lead 在你这一轮里代你做。false 是 Lead 自己做的：回复带 auto-reply 署名（engine 的 ChannelHub.act）。
  act(cardId: number, action: ChannelCardAction, options: {
    by: string; forUser: boolean; expectedVersion?: number; text?: string; note?: string; emoji?: string; react?: boolean;
  }): Promise<ChannelCardDto>;
}

export interface UiActionEnv {
  db: Db;
  services: UiActionServices;
  now: Date;
}

// 一种目标：怎么按编号找到它，给 Lead 看什么。
export interface UiActionTargetKind<T> {
  type: UiActionTargetType;
  // 「执行器」「设备」。
  label: string;
  // 编号长什么样（进工具说明）。
  idHint: string;
  // 找不到时返回 null（操作层报 not_found）。
  load(env: UiActionEnv, id: string): T | null;
  // 一句话的名字，例如「执行器 Codex」。
  name(target: T): string;
  // list_actions 里给 Lead 看的现状。不放密钥。
  describe(target: T): Record<string, unknown>;
}

export interface UiActionRun<T, I> {
  db: Db;
  env: UiActionEnv;
  // 操作之前的目标。
  target: T;
  targetId: string;
  input: I;
  // 为什么做：你给的，或者这个操作的默认说法；Lead 必须给。
  reason: string;
  reasonGiven: boolean;
  by: ActionAttribution;
  authority: UiActionAuthority;
  // Lead 调用时的当前轮次；你本人调用时为 null。它不是授权：授权在 by.onBehalfOf。
  turnId: string | null;
  // Lead 代你做（on_behalf）时你这一轮开始的时间（毫秒）：这以后才出现的你说话时还没见过。别的情况为 null。
  turnStartedAt: number | null;
  // 这次凭的配对凭证：页面入口是发出请求的凭证，Lead 代你做时是那一轮来自的凭证，Lead 自己做时为 null。
  bindingId: number | null;
  // 动定时器的操作：谁要求的（调用方给的 timerOrigin）。没给时为 null，操作按 by 算。
  timerOrigin: TimerOrigin | null;
  // Lead 调用时这一轮带着的外部内容（没有时为 null）。
  externalContent: readonly ExternalContentSource[] | null;
}

export interface UiActionDefinition<T = any, I = any> {
  target: UiActionTargetType;
  id: string;
  label: string;
  // 页面入口要的 scope。
  scope: Scope;
  // 谁能做。多数是固定的；有的按目标现在的状态算（例如启用：Lead 停用的 Lead 自己能启用），那时 permissionNote 写给 Lead 看。
  permission: ActionPermission | ((target: T, env: UiActionEnv) => ActionPermission);
  permissionNote?: string;
  // 只属于用户的这个操作仍然只认用户本人这一轮（ui-actions/authority.ts 第 5 条），例如代回复风格。
  // 别的 Lead 在哪一轮都能做。加它之前先问用户。
  // 按目标算时返回一句话（不带句号），写给 Lead 看：为什么这一次要用户本人；返回 null 表示这次不受限。例如外部消息派的执行
  // 要的审批（工单 #246 第 6 节）。这时用户本人正在说话的一轮读过外部内容也不例外（拒绝，带确认卡）。
  userTurnOnly?: boolean | ((target: T, env: UiActionEnv) => string | null);
  // 授予 Lead 权力、放宽规则的操作（工单 #890，用户 2026-12-24：「设置页里我能操作的，Lead 都要能操作；我在自己这一轮明确说了就是授权」）：
  // 例如放宽交接说明、打开「代你往来源里写」。要和 permission: "user_only" 一起写。Lead 只在用户本人正在说话的一轮
  // （authority.ts 的 isLiveUserTurn）、用户明确要求时代他做，账本记成代用户做；用户设的跟进到点的一轮、外部消息叫醒的一轮、
  // Lead 自己判断时都不行，被拒时只拒绝、不发确认卡。带密钥的操作不用它，照旧 user_direct。
  grantsPower?: boolean;
  // 只对 grantsPower：Lead 代用户做成以后，「Lead 动态」里那张卡上的一句话（做了什么、怎么撤销）：ui_action.performed 升成
  // digest 级。不给时不出卡（例如交接说明：常设指令自己的 standing_order.changed 卡带撤销按钮）。
  onBehalfSummary?(run: UiActionRun<T, I>, result: unknown): string | null;
  // 改规则的操作（external-content.ts）：授权表、投递规则（常设指令）、连接配置、设置页的选项。外部的一轮里 Lead 做不了。
  // 每个操作都要写明。新加的操作属于这几类时写 true。
  changesRules: boolean;
  // 只能收紧的改规则操作（例如 channel_handbook、channel_policy 的 tighten：有一项放宽就整个拒绝）。它只减少 Lead 代你做的事，
  // 外部的一轮也能做（用户 2026-11-25，工单 #533：Lead 在外部消息叫醒的一轮里想收紧交接说明止住刷屏，被改规则的底线拦了）。
  // 要和 changesRules: true 一起写；放宽的检查必须在 run 里，不能只靠这个标记。
  onlyTightens?: boolean;
  // 不改规则、但外部的一轮里也不能替用户做的操作：例如批准 child 的动作（2026-10-28，放开 userTurnOnly 时留下的一条底线：
  // Slack 里的话不能替用户批准）。值是一句话，说这是什么（不带句号），按目标算时返回 null 表示这次不受限。
  // 外部的一轮里和改规则的操作一样：拒绝，带确认卡。
  externalTurnFloor?: string | ((target: T) => string | null);
  // 写进 Lead（和子 agent）提示词的设置，例如代回复风格：带着外部内容的一轮一律拒绝，用户本人正在说话的一轮也一样
  // （AGENTS.md：名字、人格、风格、外观这类设置）。要和 changesRules: true 一起写。
  promptSetting?: boolean;
  // 外部的一轮里被拒时只拒绝，不带确认卡（用户 2026-10-29：「弹确认卡干什么？我什么时候说过要给我弹确认卡了」）：
  // 不存待确认的操作，不推任何要用户点的东西。值是 Lead 下一步怎么做（一句话，不带句号）。
  // 写了它的操作和 promptSetting 一样，用户本人正在说话的一轮读过外部内容也拒绝。
  // 不写时按缺省：改规则的操作、externalTurnFloor 的操作被拒时带确认卡（工单 09）。
  externalRefusalNext?: string;
  // 和 externalRefusalNext 一起写：只拒绝、不带卡，但用户本人正在说话的一轮照常不受外部内容限制（AGENTS.md D10）。
  // 例如 Lead 装 MCP、skill（用户 2026-11-02：用户自己的一轮里 Lead 直接装，外部消息叫醒的一轮一律拒绝）。
  liveUserTurnExempt?: boolean;
  external: boolean;
  // 有的按目标算（例如清理工作区：隔离 worktree 的清理删掉目录，不可逆；共享工作区的不是），那时 permissionNote 写给 Lead 看。
  irreversible: boolean | ((target: T) => boolean);
  // 用户自己去哪里点，例如「设置 → 执行 → 执行器」。Lead 被拒（user_direct、要用户这一轮）时，拒绝里写它。
  // 有的按目标算（例如 Lead 提议的常设指令修改在确认卡上决定）。
  where: string | ((target: T) => string);
  // 给 Lead 的一句话：什么时候用。进 perform_action 的工具说明。
  hint: string;
  // 你没写原因时账本里的说法。
  defaultReason: string;
  available(target: T, env: UiActionEnv): Availability | Promise<Availability>;
  // 要就地确认的操作（不可逆，例如清理隔离 worktree）：确认条上的那一句，说明会发生什么。不用确认时返回 null。
  // 要确认时 input 必须带 confirm: true，否则操作层拒绝（needs_confirmation）。确认的文字来自这里，不由页面或 Lead 写。
  confirm?(target: T): string | null;
  // 只对 delegated：这一次在托管或长期授权范围内。
  delegatedScope?(target: T, env: UiActionEnv): boolean;
  run(run: UiActionRun<T, I>): unknown;
  // Lead 拿到的结果（perform_action 和专用工具的文字和 details）。必须写：run 的结果可能带着不该进 Lead 上下文的东西，
  // 例如审批的原始 payload（child 原样传入，可能有密钥或注入文字）、凭证的哈希。页面入口仍然拿 run 的结果。
  forLead(run: UiActionRun<T, I>, result: unknown): unknown;
  // 只对 Lead 代你做（on_behalf）：目标最晚什么时候出现（毫秒）。它要早于你这一轮开始的时间。你这一轮开始以后才出现的
  // （例如插进这一轮的事件带来的审批），你说话时还没见过，不能算你要求的（审查 2026-10-22 第 2 条）。
  appearedAt?(target: T): number;
  // 只读的操作（例如自动代你处理的「测一条消息」）：什么都没改，不记账本，也不记主人操作。
  readOnly?: boolean;
  // 记进账本（ui_action.performed 的 detail）：这次改了什么。
  detail?(run: UiActionRun<T, I>, result: unknown): Record<string, unknown>;
  // 操作成功以后要记的主人操作（protocol 的 OWNER_ACTIONS）。没有时不给，或者返回 null。
  ownerActionInput?(run: UiActionRun<T, I>, result: unknown): OwnerActionInput | null;
}

export function uiWhereOf<T>(definition: Pick<UiActionDefinition<T>, "where">, target: T): string {
  return typeof definition.where === "string" ? definition.where : definition.where(target);
}

export function uiIrreversibleOf<T>(definition: Pick<UiActionDefinition<T>, "irreversible">, target: T): boolean {
  return typeof definition.irreversible === "boolean" ? definition.irreversible : definition.irreversible(target);
}

export function uiPermissionOf<T>(definition: Pick<UiActionDefinition<T>, "permission">, target: T, env: UiActionEnv): ActionPermission {
  return typeof definition.permission === "string" ? definition.permission : definition.permission(target, env);
}
/** 这一次是不是只认用户本人这一轮，和给 Lead 的原因（按目标算的那句；定义里写 true 时为 null）。 */
export function uiUserTurnOnlyOf<T>(
  definition: Pick<UiActionDefinition<T>, "userTurnOnly">, target: T, env: UiActionEnv,
): { on: boolean; why: string | null } {
  const value = definition.userTurnOnly;
  if (typeof value !== "function") return { on: value === true, why: null };
  const why = value(target, env);
  return { on: why !== null, why };
}


// Lead 被拒时拿到的结构化拒绝：哪个操作、为什么、用户去哪里点。
export interface UiActionRefusal {
  code: Extract<TicketActionErrorCode, "user_direct" | "needs_user_turn" | "external_turn">;
  target: { type: UiActionTargetType; id: string };
  action: string;
  label: string;
  permission: ActionPermission;
  // 用户自己去哪里点。
  where: string;
  message: string;
  // 只对 external_turn：确认卡（工单 09）要用的数据。id 是系统存下这一个操作的确认号。
  confirm?: RuleChangeConfirm & { id?: string };
  // 只对 external_turn：确认卡的 user_action，Lead 原样放进 UserAction。存不下时没有它。
  userAction?: UserActionRequest;
}

// 操作层的拒绝。和工单操作同一类错误（TicketActionError），入口按 code 映射成 HTTP 状态；Lead 被拒时带着 refusal。
export class UiActionError extends TicketActionError {
  constructor(code: TicketActionErrorCode, message: string, readonly refusal: UiActionRefusal | null = null) {
    super(code, message);
    this.name = "UiActionError";
  }
}
