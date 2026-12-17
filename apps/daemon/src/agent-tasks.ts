// 派单器（landing.md 第 3 节 C1，给 B 的接口）：实现 protocol 的 AgentTaskDispatcher。
//   - dispatch：算权限清单（上限 ∩ Lead 选的范围，protocol 的 computeRunGrant），在同一笔事务里建工单、建 Run、建清单、
//     写活动；再交给 runItem。runtime 先按用户的停用名单选（runtime 包的 pickAgentTaskRuntime）：缺省仍是进程内的 pi 会话，
//     pi 被停用时才用 Claude Code（sonnet，medium），都停用了就在建工单以前明确失败（工单 #464，#501）。两种都是只读形态，工具都经连接中心（lead 的 agent-task/）。立刻返回。
//     代码评审和 approve 要判断力，结论会发到外面：按核查员选（runtime 包的 pickAgentTaskReviewRuntime，工单 #773），
//     缺省是 Claude Code 的 opus（high）；核查员不能用时按换核查员的规则换下一个，记在工单上。咨询和查进度照旧用便宜的后台模型。
//   - 结束：工单按结局进 done 或 cancelled（store 的 transition，不直接改 stage）；结果交给发起方登记的回调（callback.kind），
//     不叫醒 Lead（purpose=lookup 的 Run 不经过 onChildDone，run-finished.ts 也排除了它）。
//   - cancel：停掉 Run（记成 stopped），工单进 cancelled，回调 cancelled。超时：停掉 Run（记成 failed），回调 failed。
//   - 别人从外面停下 Run（Lead 的 stop_run，或 recover_ticket_run 先停再跑），工单还在跑：工单先留着（stopHoldMs，缺省 5 分钟），
//     结果先不交回。这段时间里 rerun 在同一张工单上换 runtime 或模型开一个新 Run，结果按新的 Run 交回；到时没有重跑，
//     才按「被停掉了」收尾（工单 #716：以前一停就结单，recover 排的派发请求挂在已取消的工单上，永远不会开始）。
//   - daemon 重启：被打断的 Run 记成失败，交回发起方，不重新派发（recoverAgentTasksAfterRestart）。
// 工单的标题和正文只有结构化的说明，不带对方的原话：原话只进子 agent 的提示词（包在不可信的标签里）。
// 这张工单的 Run 的 purpose 是 lookup：内核里「进程内的受限 Run，结果交给通道，不是交付」这一类。代查（lookup.ts）退役以后它只剩这一种。
import { join } from "node:path";
import { Value } from "typebox/value";
import { repositoryConnection, type Item } from "@pi-lead-child/core";
import type { ConnectionHub } from "@pi-lead-child/connections";
import type { RuntimeId } from "@pi-lead-child/core";
import { runItem, liveChildren, recordReviewerSwitch, reportNoAllowedAgent, reviewerUnavailableReason } from "@pi-lead-child/engine";
import {
  AGENT_TASK_RUNTIME_PROFILE, agentTaskConnections, agentTaskMaxDurationMs, agentTaskPrompt, DEFAULT_AGENT_TASK_MAX_DURATION_MS, createAgentTaskRuntime, createClaudeAgentTaskRuntime, createLookupSessionFactory,
  type AgentTaskRuntime, type AgentTaskToolLimits, type LookupSessionFactory,
} from "@pi-lead-child/lead";
import {
  AGENT_TASK_STARTED, AgentTaskRequestSchema, computeRunGrant, DEFAULT_INTENT_GRANT_BOUNDS, describeRunGrant, intentNeedsJudgment, redactSecretText,
  type AgentTaskAction, type AgentTaskDispatch, type AgentTaskDispatcher, type AgentTaskOutcome, type AgentTaskRequest, type AgentTaskRestart,
  type GrantLocalRepo, type RunGrant,
} from "@pi-lead-child/protocol";
import {
  AgentTaskRuntimeUnavailableError, agentTaskRuntimeChoice, createDefaultRuntimeRegistry, defaultRuntimeProfile, LOCAL_RUNTIME_ID, pickAgentTaskReviewRuntime,
  pickAgentTaskRuntime, runtimeProfileHash, runtimeProfileOf, typedFailure,
  type AgentTaskRuntimeChoice, type RuntimeEnv, type RuntimeRegistry,
} from "@pi-lead-child/runtime";
import {
  addActivity, createItem, createRun, getItem, getRun, getRunGrant, insertRunGrant, listRunWrites, replyStyleText, transition, transitionRunState,
  type Db,
} from "@pi-lead-child/store";
import { closeLookupItem } from "./lookup.js";

// 派单器的超时：子 agent 自己的时长上限（lead 的 agentTaskMaxDurationMs，按意图分，工单 #647）再加 5 分钟收尾。
// 子 agent 到了自己的上限会先停下、再给一回合交已有进展；派单器的超时只兜住它停不下来的情况。
// 咨询和查进度是 15 + 5 = 20 分钟（和以前一样）；评审和 approve 是 30 + 5 = 35 分钟。
export const AGENT_TASK_TIMEOUT_GRACE_MS = 5 * 60_000;
export const DEFAULT_AGENT_TASK_TIMEOUT_MS = DEFAULT_AGENT_TASK_MAX_DURATION_MS + AGENT_TASK_TIMEOUT_GRACE_MS;

export function agentTaskTimeoutMs(intent: AgentTaskRequest["intent"], maxDurationMs?: number): number {
  return (maxDurationMs ?? agentTaskMaxDurationMs(intent)) + AGENT_TASK_TIMEOUT_GRACE_MS;
}
export const AGENT_TASK_FINISHED = "agent_task_finished";
/** 外面停下的 Run：工单先留着，等 Lead 重跑。 */
export const AGENT_TASK_HELD = "agent_task_held";
/** 外面停下以后等重跑的时长。Lead 停下以后在同一轮里重跑，几秒到一两分钟；留够余量。 */
export const DEFAULT_AGENT_TASK_STOP_HOLD_MS = 5 * 60_000;
// 派单器记着的原始请求（重跑要用对方的原话，原话不进库）。daemon 重启以后就没有了，重跑会明确拒绝。
const MAX_KEPT_REQUESTS = 200;
const RESTART_MESSAGE = "daemon 重启，子 agent 被打断";
// 没有登记回调时最多留多少个结果（例如重启时找回来的，通道还没登记回调）。
const MAX_UNDELIVERED = 50;

const INTENT_WORDS: Record<AgentTaskRequest["intent"], string> = {
  code_review: "代码 review", approve: "approve PR", knowledge: "咨询", progress: "项目进度",
};

export interface DaemonAgentTaskDispatcher extends AgentTaskDispatcher {
  /** 还在跑的 Run。 */
  running(): number[];
  /** 等所有正在跑的结束。 */
  idle(): Promise<void>;
  /** daemon 停机：取消计时器，中断正在跑的并等它们收尾。 */
  close(): Promise<void>;
  /** 重启时找回来的结果：交给发起方的回调（还没登记的先留着，登记时交）。 */
  deliver(outcome: AgentTaskOutcome): void;
  /** 等这张工单正在收尾的 Run 收完尾（最多 timeoutMs）。Lead 停下一次执行以后、重跑以前调它。 */
  settled(itemId: number, timeoutMs?: number): Promise<void>;
  onRestarted(kind: string, handler: (restart: AgentTaskRestart) => void): void;
  /**
   * 同一张工单换一个 Run 重跑（recover_ticket_run 的代查分支，工单 #716）：用原来的请求和清单，换 runtime、模型或推理强度。
   * 工单要还在跑（外面停下以后等重跑的那段时间里）。做不到时抛错，写明原因和下一步。返回新的 Run。
   */
  rerun(input: AgentTaskRerunInput): AgentTaskRuntimeChoice & { runId: number };
}

export interface AgentTaskRerunInput {
  itemId: number;
  fromRunId: number;
  runtime: RuntimeId;
  model?: string | null;
  effort?: string | null;
  /** Lead 给这次重跑的补充说明（可信的，不是对方的话）。 */
  instruction?: string | null;
}

export interface AgentTaskDispatcherOptions {
  db: Db;
  dbPath: string;
  dataDir: string;
  connections: Pick<ConnectionHub, "searchTools" | "callTool" | "runReads" | "releaseRun">;
  // 本地仓库的名字解析成根目录（候选仓库）。
  resolveLocalRepo: (name: string) => GrantLocalRepo | null;
  // 用户的名字（子 agent 的提示词用）。
  ownerName: () => string | null;
  // 进程内 pi 会话的工厂：缺省的代查走它（测试注入假模型）。用户停用了 pi，代查改走 Claude Code，就不用它。
  sessionFactory?: LookupSessionFactory;
  // 代查用哪个 runtime 看用户的停用名单（PLC_DISABLED_RUNTIMES）。缺省读 daemon 的环境；测试注入自己的表。
  env?: RuntimeEnv;
  // 装着 Claude Code 的 registry（pi 被停用时才用到）。缺省是默认配置的 registry（用到时才建）。
  runtimes?: Pick<RuntimeRegistry, "get">;
  // 代查落到 Claude Code（pi 被停用）而没有指定时，用 runtime 包的缺省（sonnet，medium）。pi 自己选模型。
  model?: string;
  effort?: string;
  // 测试接缝：Claude Code 的工具桥（缺省是真的 unix socket 桥）。
  startBridge?: Parameters<typeof createClaudeAgentTaskRuntime>[0]["startBridge"];
  timeoutMs?: number;
  limits?: Partial<AgentTaskToolLimits>;
  maxDurationMs?: number;
  // 外面停下的 Run 等重跑的时长（缺省 DEFAULT_AGENT_TASK_STOP_HOLD_MS）。0：不等，立刻按被停掉收尾。
  stopHoldMs?: number;
  onEvent?: (itemId: number, runId: number, event: Parameters<NonNullable<Parameters<typeof runItem>[2]["onEvent"]>>[0]) => void;
  onSettled?: (itemId: number) => void;
  log?: (line: string) => void;
  now?: () => Date;
}

interface RunningTask {
  runId: number;
  itemId: number;
  callback: AgentTaskRequest["callback"];
  stop: "cancelled" | "timeout" | "shutdown" | null;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  done: Promise<void>;
}

interface HeldTask {
  runId: number;
  callback: AgentTaskRequest["callback"];
  outcome: AgentTaskOutcome;
  timer: ReturnType<typeof setTimeout>;
}

const oneLine = (text: string, max: number): string => {
  const line = redactSecretText(text).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** 工单的标题：「<来源> <意图>：<请求者> 的请求」。不带原话。 */
export function agentTaskTitle(request: Pick<AgentTaskRequest, "intent" | "request">): string {
  const source = oneLine(request.request.source, 20) || "外部消息";
  const requester = oneLine(request.request.requester, 20) || "对方";
  return `${source} ${INTENT_WORDS[request.intent]}：${requester} 的请求`;
}

/** 这个 Run 是哪一次派单（建 Run 的那笔事务里记的 agent_task_started）：发起方的回调。 */
export function agentTaskCallbackOfRun(db: Db, runId: number): AgentTaskRequest["callback"] | null {
  const row = db.prepare(
    `SELECT json_extract(payload, '$.callback.kind') AS kind, json_extract(payload, '$.callback.ref') AS ref FROM activities
     WHERE run_id=? AND kind='decision' AND json_extract(payload, '$.decision')=? ORDER BY id LIMIT 1`,
  ).get(runId, AGENT_TASK_STARTED) as { kind: string | null; ref: string | null } | undefined;
  return row?.kind && row.ref ? { kind: row.kind, ref: row.ref } : null;
}

function writesOf(db: Db, runId: number): AgentTaskAction[] {
  return listRunWrites(db, runId).map((call) => ({
    connection: call.connection, tool: call.tool, summary: call.summary ?? `调用了 ${call.tool}`,
    target: call.target, url: call.url, visible: call.visible ?? true, at: call.createdAt,
  }));
}

function grantOf(db: Db, runId: number): RunGrant {
  return getRunGrant(db, runId)?.grant ?? { version: 1, intent: "knowledge", rules: [], localRepos: [] };
}

function recordFinished(db: Db, outcome: AgentTaskOutcome, stage: Item["stage"] | null): void {
  addActivity(db, {
    itemId: outcome.itemId, runId: outcome.runId, actor: "system", kind: "decision",
    payload: {
      decision: AGENT_TASK_FINISHED, status: outcome.status, error: outcome.error?.slice(0, 500) ?? null,
      actions: outcome.actions.map((action) => action.summary).slice(0, 20), reads: outcome.reads.length,
      refusedReads: outcome.reads.filter((read) => read.refused !== undefined).length, stage,
    },
  });
}

/**
 * daemon 启动时调用一次（在代查的恢复之前）：还在 starting、running 的子 agent Run 是上一个 daemon 的进程内会话，
 * 已经不在了：记成失败（不扣额度），工单进 cancelled，不重新派发，不叫醒 Lead。返回要交回发起方的结果。
 * 只看带清单的进程内 Run（purpose=lookup），修过的不再匹配，所以有界、幂等。
 */
export function recoverAgentTasksAfterRestart(db: Db, now: Date = new Date()): AgentTaskOutcome[] {
  const rows = db.prepare(
    `SELECT r.id FROM runs r JOIN run_grants g ON g.run_id = r.id
     WHERE r.purpose = 'lookup' AND r.state IN ('starting','running','paused') ORDER BY r.id`,
  ).all() as Array<{ id: number }>;
  const out: AgentTaskOutcome[] = [];
  for (const row of rows) {
    const outcome = db.transaction((): AgentTaskOutcome | null => {
      const run = getRun(db, row.id);
      if (!run || (run.state !== "starting" && run.state !== "running" && run.state !== "paused")) return null;
      transitionRunState(db, run.id, "failed", {
        endedAt: true, errorCode: "daemon_restart", errorMessage: RESTART_MESSAGE,
        failure: typedFailure("run_interrupted", { errorCode: "daemon_restart", message: RESTART_MESSAGE }),
      });
      const callback = agentTaskCallbackOfRun(db, run.id);
      const result: AgentTaskOutcome = {
        runId: run.id, itemId: run.item_id, callback: callback ?? { kind: "unknown", ref: "-" }, status: "failed",
        result: null, actions: writesOf(db, run.id), reads: [], error: RESTART_MESSAGE, grant: grantOf(db, run.id),
      };
      const stage = closeLookupItem(db, { itemId: run.item_id, runId: run.id, status: "failed", reason: RESTART_MESSAGE, now });
      recordFinished(db, result, stage);
      return callback ? result : null;
    }).immediate();
    if (outcome) out.push(outcome);
  }
  return out;
}

export function createAgentTaskDispatcher(options: AgentTaskDispatcherOptions): DaemonAgentTaskDispatcher {
  const { db } = options;
  const now = options.now ?? (() => new Date());
  const log = options.log ?? (() => {});
  const timeoutOf = (intent: AgentTaskRequest["intent"]): number => options.timeoutMs ?? agentTaskTimeoutMs(intent, options.maxDurationMs);
  const stopHoldMs = Math.max(0, options.stopHoldMs ?? DEFAULT_AGENT_TASK_STOP_HOLD_MS);
  const sessionFactory = options.sessionFactory ?? createLookupSessionFactory({ dataDir: options.dataDir, log });
  const connections = agentTaskConnections(options.connections, db);
  const running = new Map<number, RunningTask>();
  const handlers = new Map<string, (outcome: AgentTaskOutcome) => void>();
  const restartHandlers = new Map<string, (restart: AgentTaskRestart) => void>();
  const undelivered: AgentTaskOutcome[] = [];
  // 工单 → 原始请求（重跑要用）；工单 → 外面停下、等重跑的结果。
  const requests = new Map<number, AgentTaskRequest>();
  const held = new Map<number, HeldTask>();
  let closed = false;
  let fallbackRuntimes: RuntimeRegistry | null = null;

  const keepRequest = (itemId: number, request: AgentTaskRequest): void => {
    requests.delete(itemId);
    requests.set(itemId, request);
    while (requests.size > MAX_KEPT_REQUESTS) {
      const oldest = requests.keys().next().value as number;
      requests.delete(oldest);
    }
  };

  const deliver = (outcome: AgentTaskOutcome): void => {
    const handler = handlers.get(outcome.callback.kind);
    if (!handler) {
      undelivered.push(outcome);
      while (undelivered.length > MAX_UNDELIVERED) undelivered.shift();
      log(`[agent-task] run #${outcome.runId}: no callback "${outcome.callback.kind}" yet; kept the outcome`);
      return;
    }
    try {
      handler(outcome);
    } catch (error) {
      log(`[agent-task] run #${outcome.runId} callback failed: ${String(error)}`);
    }
  };

  const settledNotice = (itemId: number): void => {
    try { options.onSettled?.(itemId); } catch (error) { log(`[agent-task] onSettled failed: ${String(error)}`); }
  };

  const stopRun = async (entry: RunningTask, reason: NonNullable<RunningTask["stop"]>): Promise<void> => {
    entry.stop ??= reason;
    const message = reason === "cancelled" ? "子 agent 被取消"
      : reason === "timeout" ? `子 agent 超时（超过 ${Math.round(entry.timeoutMs / 60_000)} 分钟）` : "daemon 停机，子 agent 被打断";
    try {
      db.transaction(() => {
        const run = getRun(db, entry.runId);
        if (!run || (run.state !== "starting" && run.state !== "running")) return;
        if (reason === "cancelled") {
          transitionRunState(db, entry.runId, "stopped", { endedAt: true, errorCode: "agent_task_cancelled", errorMessage: message });
        } else {
          const code = reason === "timeout" ? "agent_task_timeout" : "daemon_shutdown";
          transitionRunState(db, entry.runId, "failed", {
            endedAt: true, errorCode: code, errorMessage: message, failure: typedFailure("run_interrupted", { errorCode: code, message }),
          });
        }
      }).immediate();
    } catch (error) {
      log(`[agent-task] could not mark run #${entry.runId} ${reason}: ${String(error)}`);
    }
    const child = liveChildren().get(entry.itemId);
    if (child && child.runId === entry.runId) await child.handle?.interrupt(message).catch(() => {});
  };

  // 收尾：工单跟着结局进终态，记一条结束，交回发起方。
  const closeAndDeliver = (outcome: AgentTaskOutcome): void => {
    try {
      db.transaction(() => {
        const stage = closeLookupItem(db, {
          itemId: outcome.itemId, runId: outcome.runId, status: outcome.status,
          reason: outcome.status === "finished" ? "agent task finished" : `agent task ${outcome.status}: ${outcome.error ?? ""}`,
          now: now(),
        });
        recordFinished(db, outcome, stage);
      }).immediate();
    } catch (error) {
      log(`[agent-task] run #${outcome.runId} could not close item #${outcome.itemId}: ${String(error)}`);
    }
    requests.delete(outcome.itemId);
    settledNotice(outcome.itemId);
    deliver(outcome);
  };

  // 外面停下、等重跑的工单：到时没有重跑（或者派单器停机、发起方取消），按被停掉收尾。
  const releaseHeld = (itemId: number, error: string): void => {
    const entry = held.get(itemId);
    if (!entry) return;
    held.delete(itemId);
    clearTimeout(entry.timer);
    closeAndDeliver({ ...entry.outcome, error });
  };

  const finalize = (entry: RunningTask, runtime: AgentTaskRuntime, failure: unknown): void => {
    if (entry.timer) clearTimeout(entry.timer);
    running.delete(entry.runId);
    let outcome: AgentTaskOutcome;
    let hold = false;
    const reads = (() => {
      try { return options.connections.runReads(entry.runId).records(); } catch { return []; }
    })();
    const base = { runId: entry.runId, itemId: entry.itemId, callback: entry.callback, result: null, reads };
    // 结局（含核实过出处的结果）要在连接中心丢掉这个 Run 的读取记录以前读。
    try {
      const ran = runtime.outcome();
      const paused = getRun(db, entry.runId)?.state === "paused";
      if (paused) {
        transitionRunState(db, entry.runId, "stopped", { endedAt: true, errorCode: "agent_task_cancelled", errorMessage: "子 agent 被暂停，不能恢复" });
      }
      const run = getRun(db, entry.runId);
      const item = getItem(db, entry.itemId);
      const actions = writesOf(db, entry.runId);
      const grant = grantOf(db, entry.runId);
      if (entry.stop === "cancelled" || (entry.stop === null && item?.stage === "cancelled") || run?.state === "stopped") {
        outcome = { ...base, status: "cancelled", actions, grant, error: entry.stop === "cancelled" ? null : "工单被取消或停止" };
        // 别人从外面停下了这一次执行（不是取消、超时、停机），工单还在跑：先留着，等重跑（工单 #716）。
        hold = entry.stop === null && !paused && run?.state === "stopped" && item?.stage === "active" && !closed && stopHoldMs > 0;
      } else if (entry.stop === "timeout" || entry.stop === "shutdown") {
        outcome = { ...base, status: "failed", actions, grant, error: run?.error_message ?? entry.stop };
      } else if (failure !== null) {
        outcome = { ...base, status: "failed", actions, grant, error: failure instanceof Error ? failure.message : String(failure) };
      } else if (run?.state === "finished" && ran.result) {
        outcome = { ...base, status: "finished", result: ran.result, actions, grant, error: null };
      } else {
        outcome = { ...base, status: "failed", actions, grant, error: ran.error ?? run?.error_message ?? "子 agent 没有正常结束" };
      }
    } catch (error) {
      log(`[agent-task] run #${entry.runId} finalize failed: ${String(error)}`);
      outcome = { ...base, status: "failed", actions: [], grant: grantOf(db, entry.runId), error: `收尾出错：${String(error)}` };
      hold = false;
    }
    options.connections.releaseRun(entry.runId);
    if (!hold) {
      closeAndDeliver(outcome);
      return;
    }
    const minutes = Math.max(1, Math.round(stopHoldMs / 60_000));
    try {
      addActivity(db, {
        itemId: entry.itemId, runId: entry.runId, actor: "system", kind: "decision",
        payload: {
          decision: AGENT_TASK_HELD, holdMs: stopHoldMs,
          note: `执行被停下，工单先留着：${minutes} 分钟内可以用 recover_ticket_run 在这张工单上换模型重跑；到时没有重跑就按被停掉收尾，结果交回发起方。`,
        },
      });
    } catch (error) {
      log(`[agent-task] run #${entry.runId} hold not recorded: ${String(error)}`);
    }
    const timer = setTimeout(() => releaseHeld(entry.itemId, `执行被停下，${minutes} 分钟内没有重跑`), stopHoldMs);
    timer.unref?.();
    held.set(entry.itemId, { runId: entry.runId, callback: entry.callback, outcome, timer });
    log(`[agent-task] run #${entry.runId} was stopped from outside; item #${entry.itemId} waits ${minutes} min for a rerun`);
    settledNotice(entry.itemId);
  };

  // 评审类意图的候选有没有故障：和换核查员同一条规则（engine 的 reviewerUnavailableReason，查健康账本）。
  // 进程内的 pi 会话按它自己的 profile 查，不和 pi 命令行的故障混在一起。
  const reviewerFault = (runtime: RuntimeId, model: string | null): string | null => {
    try {
      return reviewerUnavailableReason(db, runtime, {
        ...(options.env ? { env: options.env } : {}), model,
        profile: (candidate) => (candidate === LOCAL_RUNTIME_ID ? AGENT_TASK_RUNTIME_PROFILE : defaultRuntimeProfile(candidate)),
      });
    } catch (error) {
      log(`[agent-task] reviewer health check failed for ${runtime}: ${String(error)}`);
      return null;
    }
  };

  const buildRuntime = (intent: AgentTaskRequest["intent"], choice: AgentTaskRuntimeChoice): AgentTaskRuntime => {
    // 代查的提示词里有对方的话；风格和名字每次派活时现读（设置 → 消息通道，2026-10-28）。
    const common = { intent, ownerName: options.ownerName() ?? "用户", replyStyle: replyStyleText(db) };
    const limits = {
      ...(options.limits ? { limits: options.limits } : {}),
      ...(options.maxDurationMs !== undefined ? { maxDurationMs: options.maxDurationMs } : {}),
    };
    return choice.runtime === LOCAL_RUNTIME_ID
      ? createAgentTaskRuntime({ ...common, connections, sessionFactory, ...limits, now })
      : createClaudeAgentTaskRuntime({
        ...common, connections, ...limits, dataDir: options.dataDir, model: choice.model, effort: choice.effort,
        ...(options.startBridge ? { startBridge: options.startBridge } : {}),
        inner: (options.runtimes ?? (fallbackRuntimes ??= createDefaultRuntimeRegistry())).get(choice.runtime),
      });
  };

  // 开跑一个已经建好的 Run：计时器、runItem、收尾。
  const start = (input: {
    itemId: number; runId: number; request: AgentTaskRequest; runtime: AgentTaskRuntime; choice: AgentTaskRuntimeChoice;
    timeoutMs: number; prompt: string;
  }): void => {
    const entry: RunningTask = {
      runId: input.runId, itemId: input.itemId, callback: input.request.callback, stop: null, timeoutMs: input.timeoutMs, timer: null,
      done: Promise.resolve(),
    };
    running.set(input.runId, entry);
    entry.timer = setTimeout(() => { void stopRun(entry, "timeout"); }, input.timeoutMs);
    entry.timer.unref?.();
    const started = runItem(db, input.itemId, {
      dbPath: options.dbPath,
      dataDir: options.dataDir,
      sessionDir: join(options.dataDir, "sessions", `item-${input.itemId}`),
      prompt: input.prompt,
      runtime: input.runtime,
      ...(input.choice.model ? { model: input.choice.model } : {}),
      ...(input.choice.effort ? { effort: input.choice.effort } : {}),
      role: "executor",
      purpose: "lookup",
      runId: input.runId,
      lingerMs: 0,
      ...(options.onEvent ? { onEvent: (event, context) => options.onEvent!(context.itemId, context.runId, event) } : {}),
    });
    entry.done = started.then(
      () => finalize(entry, input.runtime, null),
      (error: unknown) => finalize(entry, input.runtime, error ?? new Error("agent task run failed")),
    );
  };

  const dispatch = async (request: AgentTaskRequest): Promise<AgentTaskDispatch> => {
    if (closed) throw new Error("agent task dispatcher is closed");
    if (!Value.Check(AgentTaskRequestSchema, request)) {
      const first = [...Value.Errors(AgentTaskRequestSchema, request)][0];
      throw new Error(`agent task request is invalid: ${first ? `${(first as { instancePath?: string }).instancePath || "/"} ${first.message}` : "?"}`);
    }
    // 先选 runtime，再写库：用户停用的跳过；都停用了就在这里明确失败，不建工单，也不悄悄落到停用的那个（工单 #464）。
    // 用户定了缺省执行者（设置 → 执行器）就用它（工单 #735）；没定时缺省仍是进程内的 pi 会话，它被停用时才用 Claude Code
    // （sonnet，medium）（工单 #501）。一个允许的都没有时报一条要用户处理的故障（reportNoAllowedAgent）。
    // 代码评审和 approve（工单 #773）：按核查员选，不用代查的便宜模型。
    const judgment = intentNeedsJudgment(request.intent);
    let choice: AgentTaskRuntimeChoice;
    try {
      choice = judgment
        ? pickAgentTaskReviewRuntime(options.env ?? process.env, { unavailable: reviewerFault })
        : pickAgentTaskRuntime({
          ...(options.model ? { model: options.model } : {}), ...(options.effort ? { effort: options.effort } : {}),
        }, options.env);
    } catch (error) {
      if (error instanceof AgentTaskRuntimeUnavailableError) {
        try {
          reportNoAllowedAgent(db, { entry: "channel_task", reason: error.reasons.join(" "), subject: INTENT_WORDS[request.intent] });
        } catch (reportError) {
          log(`[agent-task] the missing model was not reported: ${String(reportError)}`);
        }
      }
      throw error;
    }
    const runtime = buildRuntime(request.intent, choice);
    const timeoutMs = timeoutOf(request.intent);
    const bound = request.bound ?? DEFAULT_INTENT_GRANT_BOUNDS[request.intent];
    const { grant, dropped } = computeRunGrant({
      intent: request.intent, scope: request.scope, bound, resolveLocalRepo: options.resolveLocalRepo, locale: "zh",
      // 仓库和 PR 所在的连接从随 skill 发的工具元数据取，daemon 不写连接的名字。
      repositoryConnection: repositoryConnection(),
    });
    const labels = describeRunGrant(grant);
    const brief = [
      `${INTENT_WORDS[request.intent]}（通道派的工单）。${oneLine(request.request.summary, 300)}`,
      `权限清单：${labels.length ? labels.join("；") : "空"}。`,
      ...(dropped.length ? [`超出上限、没有给的：${dropped.join("；")}。`] : []),
      "对方的原话在通道卡上。结果由派单器交回发起方；这张工单跟着子 agent 结束。",
      ...(choice.skipped ? [`${choice.skipped}这次改用 ${choice.runtime}${choice.model ? ` 的 ${choice.model}` : ""}。`] : []),
    ].join("\n");
    const { itemId, runId } = db.transaction(() => {
      const itemId = createItem(db, { title: agentTaskTitle(request), brief, createdBy: "system", purpose: "lookup", priority: "normal" });
      const runId = createRun(db, {
        itemId, role: "executor", purpose: "lookup", runtime: choice.runtime,
        ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}),
        runtimeProfileHash: runtimeProfileHash(runtimeProfileOf(runtime)),
      });
      insertRunGrant(db, { itemId, runId, grant, bound, scope: request.scope, dropped, actor: "lead", reason: oneLine(request.request.summary, 300), now: now() });
      // 开跑是系统的动作，和 runItem 给执行 Run 的 ready → active 一样，发生在 Run 建好的同一笔事务里。
      transition(db, { itemId, to: "active", actor: "system", reason: "agent task started", runId });
      addActivity(db, {
        itemId, runId, actor: "system", kind: "decision",
        payload: {
          decision: AGENT_TASK_STARTED, intent: request.intent, callback: request.callback,
          source: oneLine(request.request.source, 60), requester: oneLine(request.request.requester, 100),
          ...(request.request.ref ? { ref: oneLine(request.request.ref, 200) } : {}),
          grant: labels, dropped, timeoutMs,
        },
      });
      // 评审类意图排在最前面的核查员不能用，换了下一个：记成「换了核查员」（工单 #773）。
      if (choice.switched) {
        recordReviewerSwitch(db, {
          itemId, dispatchRequestId: null, from: choice.switched.from, to: choice.runtime, reason: choice.switched.reason, actor: "system",
          fromModel: choice.switched.fromModel, toModel: choice.model,
        });
      } else if (choice.skipped) {
        // 用户定的缺省执行者没用上（被停用的执行器或模型家族挡住）：记在工单上，不悄悄换（工单 #735）。
        addActivity(db, {
          itemId, runId, actor: "system", kind: "decision",
          payload: { decision: "agent_default_skipped", role: "executor", runtime: choice.runtime, model: choice.model, message: choice.skipped },
        });
      }
      return { itemId, runId };
    }).immediate();
    keepRequest(itemId, request);
    start({ itemId, runId, request, runtime, choice, timeoutMs, prompt: agentTaskPrompt(request) });
    log(`[agent-task] ${request.intent} started on item #${itemId} run #${runId} (${choice.runtime}${choice.model ? `/${choice.model}` : ""})`);
    return { itemId, runId, grant, dropped };
  };

  const rerun = (input: AgentTaskRerunInput): AgentTaskRuntimeChoice & { runId: number } => {
    if (closed) throw new Error("agent task dispatcher is closed");
    const item = getItem(db, input.itemId);
    if (!item || item.purpose !== "lookup") throw new Error(`工单 #${input.itemId} 不是通道派的子 agent 工单`);
    if (item.stage !== "active") {
      throw new Error(`工单 #${item.id} 已经是 ${item.stage}，结果已经交回发起方，不能在它上面重跑；要再查，回到通道卡重新派活。`);
    }
    if ([...running.values()].some((entry) => entry.itemId === item.id)) {
      throw new Error(`工单 #${item.id} 还有一个 Run 在跑或者还在收尾：先停下它，等它收完尾再重跑。`);
    }
    const from = getRun(db, input.fromRunId);
    if (!from || from.item_id !== item.id) throw new Error(`Run #${input.fromRunId} 不属于工单 #${item.id}`);
    const request = requests.get(item.id);
    if (!request) {
      throw new Error(`工单 #${item.id} 的原始请求已经不在了（daemon 重启过，对方的原话不进库），不能重跑；回到通道卡重新派活。`);
    }
    // 评审类意图换模型重跑时，没点名模型就用核查员的缺省（工单 #773）。
    const choice = agentTaskRuntimeChoice(
      input.runtime, { model: input.model ?? null, effort: input.effort ?? null }, options.env, intentNeedsJudgment(request.intent) ? "reviewer" : "executor",
    );
    const runtime = buildRuntime(request.intent, choice);
    const timeoutMs = timeoutOf(request.intent);
    // 清单沿用被停下那个 Run 现在生效的（放宽过的话是放宽以后的）。
    const previous = getRunGrant(db, from.id);
    const grant = previous?.grant ?? grantOf(db, from.id);
    const bound = previous?.bound ?? request.bound ?? DEFAULT_INTENT_GRANT_BOUNDS[request.intent];
    const scope = previous?.scope ?? request.scope;
    const dropped = previous?.dropped ?? [];
    const runId = db.transaction(() => {
      const runId = createRun(db, {
        itemId: item.id, role: "executor", purpose: "lookup", runtime: choice.runtime,
        ...(choice.model ? { model: choice.model } : {}), ...(choice.effort ? { effort: choice.effort } : {}),
        runtimeProfileHash: runtimeProfileHash(runtimeProfileOf(runtime)),
      });
      insertRunGrant(db, { itemId: item.id, runId, grant, bound, scope, dropped, actor: "lead", reason: `rerun of run #${from.id}`, now: now() });
      addActivity(db, {
        itemId: item.id, runId, actor: "system", kind: "decision",
        payload: {
          decision: AGENT_TASK_STARTED, intent: request.intent, callback: request.callback,
          source: oneLine(request.request.source, 60), requester: oneLine(request.request.requester, 100),
          ...(request.request.ref ? { ref: oneLine(request.request.ref, 200) } : {}),
          grant: describeRunGrant(grant), dropped, timeoutMs, rerunOf: from.id,
        },
      });
      return runId;
    }).immediate();
    const waiting = held.get(item.id);
    if (waiting) {
      held.delete(item.id);
      clearTimeout(waiting.timer);
    }
    const instruction = input.instruction?.trim();
    const prompt = instruction ? `${agentTaskPrompt(request)}\n\n上一次执行被停下了，这是重跑。补充说明：${instruction}` : agentTaskPrompt(request);
    start({ itemId: item.id, runId, request, runtime, choice, timeoutMs, prompt });
    const handler = restartHandlers.get(request.callback.kind);
    if (handler) {
      try {
        handler({ itemId: item.id, runId, previousRunId: from.id, callback: request.callback });
      } catch (error) {
        log(`[agent-task] run #${runId} restart callback failed: ${String(error)}`);
      }
    }
    settledNotice(item.id);
    log(`[agent-task] item #${item.id} rerun as run #${runId} (${choice.runtime}${choice.model ? `/${choice.model}` : ""}) after run #${from.id}`);
    return { runId, ...choice };
  };

  return {
    dispatch,
    rerun,
    async cancel(runId: number): Promise<void> {
      const entry = running.get(runId);
      if (!entry) {
        // 外面停下、等重跑的：发起方取消就不等了，按取消收尾。
        const waiting = [...held.entries()].find(([, task]) => task.runId === runId);
        if (waiting) {
          held.delete(waiting[0]);
          clearTimeout(waiting[1].timer);
          closeAndDeliver({ ...waiting[1].outcome, error: null });
        }
        return;
      }
      await stopRun(entry, "cancelled");
      await entry.done;
    },
    onFinished(kind, handler) {
      handlers.set(kind, handler);
      for (const outcome of undelivered.splice(0)) {
        if (outcome.callback.kind === kind) deliver(outcome);
        else undelivered.push(outcome);
      }
    },
    onRestarted(kind, handler) {
      restartHandlers.set(kind, handler);
    },
    deliver,
    running: () => [...running.keys()],
    async settled(itemId: number, timeoutMs = 10_000): Promise<void> {
      const pending = [...running.values()].filter((entry) => entry.itemId === itemId).map((entry) => entry.done);
      if (!pending.length) return;
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
      ]);
      if (timer) clearTimeout(timer);
    },
    async idle(): Promise<void> {
      await Promise.allSettled([...running.values()].map((entry) => entry.done));
    },
    async close(): Promise<void> {
      closed = true;
      const entries = [...running.values()];
      await Promise.allSettled(entries.map((entry) => stopRun(entry, "shutdown")));
      await Promise.allSettled(entries.map((entry) => entry.done));
      for (const itemId of held.keys()) releaseHeld(itemId, "执行被停下，daemon 停机前没有重跑");
    },
  };
}
