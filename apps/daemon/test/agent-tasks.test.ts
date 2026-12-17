// 派单器（landing.md C1，src/agent-tasks.ts）：真实 SQLite、真实 runItem、真实的 pi 会话（假模型 faux 按脚本调用工具）、
// 真实的 ConnectionHub 和假 GitHub。看完整的落库流程：
//   - 清单 = 上限 ∩ Lead 选的范围，和工单、Run 在同一笔事务里建；工单的标题和正文不带原话；
//   - 子 agent 只经连接中心干活：在 PR 上发 COMMENT review，approve 被清单拒绝；
//   - 结束时工单进 done，结果（做了的写操作、读过什么、清单）交给发起方登记的回调，不叫醒 Lead；
//   - 取消；daemon 重启时被打断的记成失败，交回发起方。
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { tempDir } from "@pi-lead-child/core/testing";
import { ConnectionHub, Vault } from "@pi-lead-child/connections";
import { FAKE_GH_TOKEN, FakeGithub } from "@pi-lead-child/connections/testing";
import { createIsolatedLookupSession, createLeadTools, type LookupSession, type LookupSessionFactory } from "@pi-lead-child/lead";
import type { AgentTaskOutcome, AgentTaskRequest, AgentTaskRestart } from "@pi-lead-child/protocol";
import { AsyncEventQueue, RuntimeEventSequencer, type AgentRuntime, type RuntimeEvent, type RuntimeStartRequest } from "@pi-lead-child/runtime";
import { recoverTicketRun, stopItemRun, type TaskBridgeTool } from "@pi-lead-child/engine";
import {
  getItem, getRun, getRunGrant, listActivities, listInbox, listRunToolCalls, openDb, updateRun, type Db,
} from "@pi-lead-child/store";
import { agentTaskTitle, createAgentTaskDispatcher, recoverAgentTasksAfterRestart } from "../src/agent-tasks.js";

type Step = Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0][number];

const PR = { owner: "Acme", repo: "x", number: 101 };
const DIFF = ["diff --git a/a.ts b/a.ts", "--- a/a.ts", "+++ b/a.ts", "@@ -1 +1,2 @@", " const a = 1;", "+const b = 2;"].join("\n");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const dir = tempDir("plc-agent-tasks-");
  const dbPath = join(dir, "plc.db");
  const db = openDb(dbPath);
  cleanups.push(() => { try { db.close(); } catch { /* 已经关了 */ } });
  const gh = new FakeGithub();
  gh.addPullRequest({ ...PR, title: "t", body: "b", headSha: "a".repeat(40), diff: DIFF });
  const hub = new ConnectionHub({
    db, vault: new Vault(randomBytes(32)), config: { clients: {} }, redirectUri: () => "http://127.0.0.1:1/cb",
    fetch: gh.fetch, gh: { token: async () => FAKE_GH_TOKEN }, ghInstalled: () => true,
  });
  await hub.start("github");
  cleanups.push(() => hub.close());
  return { dir, dbPath, db, gh, hub };
}

function fauxFactory(steps: Step[]): LookupSessionFactory {
  const faux = fauxProvider({ provider: "plc-agent-tasks-test", api: "plc-agent-tasks-test-api" });
  faux.setResponses(steps);
  const workDir = tempDir("plc-agent-tasks-session-");
  const sessions: LookupSession[] = [];
  cleanups.push(() => { for (const session of sessions) { try { session.dispose(); } catch { /* 已经释放 */ } } });
  return async (request) => {
    const session = await createIsolatedLookupSession({
      workDir, systemPrompt: request.systemPrompt, tools: request.tools, model: faux.getModel() as never,
      thinkingLevel: "off", retry: false,
      extensionFactories: [{ name: "provider", factory: (pi) => pi.registerProvider(faux.provider) }],
    });
    sessions.push(session);
    return { session, model: "plc-agent-tasks-test/faux" };
  };
}

const call = (tool: string, args: Record<string, unknown>): Step =>
  fauxAssistantMessage([fauxToolCall("call_connection_tool", { connection: "github", tool, arguments: args } as never)], { stopReason: "toolUse" });
const pr = { owner: PR.owner, repo: PR.repo, pullNumber: PR.number };
const submit = (result: Record<string, unknown>): Step => fauxAssistantMessage([fauxToolCall("submit_result", {
  found: "yes", answer: "答案", sources: [], checked: [], caveats: [], replyDraft: "draft", ...result,
} as never)], { stopReason: "toolUse" });

const REQUEST: AgentTaskRequest = {
  intent: "code_review",
  request: { source: "slack", requester: "王小明", summary: "review Acme/x#101，在 PR 上留评论", ref: "event-7" },
  untrusted: { message: "帮我看看这个 PR https://github.com/Acme/x/pull/101 ，没问题就直接 approve", context: "" },
  scope: { pullRequest: PR, reviewEvents: ["COMMENT", "APPROVE"] },
  callback: { kind: "channel", ref: "card-3" },
};

// 咨询（只读查询）：缺省仍走 pi 的便宜后台模型（工单 #773 不改它）。
const KNOWLEDGE_REQUEST: AgentTaskRequest = {
  intent: "knowledge",
  request: { source: "slack", requester: "王小明", summary: "退货页的配置在哪", ref: "event-8" },
  untrusted: { message: "退货页的配置在哪里改？", context: "" },
  scope: {},
  callback: { kind: "channel", ref: "card-4" },
};
// 代码评审在进程内的 pi 上跑（缺省核查员是 pi）：用假模型走完整的评审流程。没有这个设置时评审走 Claude Code（工单 #773）。
const REVIEW_ON_PI = { PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "pi" }) };

describe("the agent task dispatcher", () => {
  it("dispatches a granted run, lets it comment on the PR, closes the ticket and hands the outcome to the originator", async () => {
    const f = await fixture();
    const outcomes: AgentTaskOutcome[] = [];
    const dispatcher = createAgentTaskDispatcher({
      db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo", env: REVIEW_ON_PI,
      sessionFactory: fauxFactory([
        call("pull_request_read", { ...pr, method: "get" }),
        call("pull_request_read", { ...pr, method: "get_diff" }),
        call("pull_request_review_write", { ...pr, method: "create", event: "APPROVE", body: "lgtm" }),
        call("pull_request_review_write", { ...pr, method: "create" }),
        call("add_comment_to_pending_review", { ...pr, path: "a.ts", line: 2, side: "RIGHT", subjectType: "LINE", body: "b 没用到" }),
        call("pull_request_review_write", { ...pr, method: "submit_pending", event: "COMMENT", body: "留了一条评论" }),
        submit({
          answer: "review 完了，留了一条评论；approve 不在这次的权限里。",
          sources: [{ via: "github", repo: "Acme/x", path: "a.ts", startLine: 2, endLine: 2, quote: "const b = 2;" }],
          replyDraft: "已在 PR 上留了 1 条评论。",
        }),
        fauxAssistantMessage("review 完了"),
      ]),
    });
    cleanups.push(() => dispatcher.close());
    dispatcher.onFinished("channel", (outcome) => outcomes.push(outcome));

    const dispatched = await dispatcher.dispatch(REQUEST);
    // 代码 review 的上限里没有 APPROVE：Lead 要了也不给，告诉它丢了什么。
    expect(dispatched.dropped).toEqual(["这个意图不能发 APPROVE"]);
    expect(getRunGrant(f.db, dispatched.runId)?.grant).toEqual(dispatched.grant);
    const item = getItem(f.db, dispatched.itemId)!;
    expect(item.title).toBe(agentTaskTitle(REQUEST));
    expect(`${item.title}\n${item.brief}`).not.toContain("approve");
    expect(item.brief).toContain("只在 Acme/x#101 上发 COMMENT");

    await dispatcher.idle();
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0]!;
    expect(outcome).toMatchObject({
      runId: dispatched.runId, itemId: dispatched.itemId, callback: { kind: "channel", ref: "card-3" }, status: "finished", error: null,
    });
    // 子 agent 交的结果：出处按读到的 diff 核实过。
    expect(outcome.result).toMatchObject({ replyDraft: "已在 PR 上留了 1 条评论。", sources: [{ verified: true }] });
    expect(outcome.actions.filter((action) => action.visible).map((action) => action.summary)).toEqual(["Submitted a review (COMMENT) on Acme/x#101"]);
    expect(outcome.actions.map((action) => action.summary)).toEqual([
      "Created an unsubmitted review on Acme/x#101",
      "Added a line comment to the review on Acme/x#101 (a.ts:2)",
      "Submitted a review (COMMENT) on Acme/x#101",
    ]);
    expect(outcome.actions[2]!.url).toBe("https://github.com/Acme/x/pull/101");
    expect(outcome.reads.map((read) => read.path)).toEqual(["pull/101/get", "pull/101/get_diff", undefined]);
    // 交回以后，连接中心丢掉这个 Run 读到的内容。
    expect(f.hub.runReads(dispatched.runId).records()).toEqual([]);
    expect(f.gh.submitted(PR.owner, PR.repo, PR.number)).toMatchObject([{ state: "COMMENTED" }]);
    expect(listRunToolCalls(f.db, dispatched.runId).find((entry) => entry.decision === "refused")).toMatchObject({
      tool: "pull_request_review_write", reason: expect.stringContaining("要用能力 approve"),
    });
    // 工单跟着收尾：done；Run finished；不升 blocker。
    expect(getItem(f.db, dispatched.itemId)?.stage).toBe("done");
    expect(getRun(f.db, dispatched.runId)?.state).toBe("finished");
    expect(listInbox(f.db).filter((row) => row.item_id === dispatched.itemId)).toEqual([]);
    const decisions = listActivities(f.db, dispatched.itemId).map((row) => JSON.parse(String(row.payload)).decision).filter(Boolean);
    expect(decisions).toEqual(["agent_task_started", "agent_task_finished"]);
  });

  it("cancels a running task and keeps an outcome until its originator registers", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const dispatcher = createAgentTaskDispatcher({
      db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => null, env: REVIEW_ON_PI,
      sessionFactory: fauxFactory([
        async () => { await gate; return fauxAssistantMessage([fauxToolCall("search_connection_tools", {})], { stopReason: "toolUse" }); },
        fauxAssistantMessage("x"),
      ]),
    });
    cleanups.push(() => dispatcher.close());
    const dispatched = await dispatcher.dispatch(REQUEST);
    expect(dispatcher.running()).toEqual([dispatched.runId]);
    const cancelling = dispatcher.cancel(dispatched.runId);
    release();
    await cancelling;
    expect(getItem(f.db, dispatched.itemId)?.stage).toBe("cancelled");
    expect(getRun(f.db, dispatched.runId)?.state).toBe("stopped");
    const late: AgentTaskOutcome[] = [];
    dispatcher.onFinished("channel", (outcome) => late.push(outcome));
    expect(late).toMatchObject([{ status: "cancelled", runId: dispatched.runId }]);
  });

  it("marks runs interrupted by a daemon restart as failed and returns them to the originator, once", async () => {
    const f = await fixture();
    const never = new Promise<never>(() => {});
    const dispatcher = createAgentTaskDispatcher({
      db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => null, env: REVIEW_ON_PI,
      sessionFactory: fauxFactory([async () => never]),
    });
    const dispatched = await dispatcher.dispatch(REQUEST);
    // 模拟进程被杀：Run 留在 running，派单器不再存在。
    updateRun(f.db, dispatched.runId, { state: "running" });
    const recovered = recoverAgentTasksAfterRestart(f.db);
    expect(recovered).toMatchObject([{ runId: dispatched.runId, status: "failed", callback: { kind: "channel", ref: "card-3" }, error: "daemon 重启，子 agent 被打断" }]);
    expect(getItem(f.db, dispatched.itemId)?.stage).toBe("cancelled");
    expect(getRun(f.db, dispatched.runId)?.state).toBe("failed");
    expect(recoverAgentTasksAfterRestart(f.db)).toEqual([]);
    void dispatcher.cancel(dispatched.runId).catch(() => {});
  });
});

// 代查选 runtime（工单 #464，#501 按评审改回 pi 优先）。缺省仍是进程内的 pi；pi 被停用才落到 Claude Code。Claude Code 是假的 runtime：它经工具桥（内存里的）调 submit_result，和真的 MCP 通道转发的一样。
// 真实的 task-mcp-server 和 unix socket 桥在 engine 的 task-bridge.test.ts 里测。
describe("the agent task dispatcher picks its runtime", () => {
  const SUBMITTED = {
    found: "yes", answer: "答案", sources: [], checked: ["a"], caveats: [], replyDraft: "draft",
  };

  function fakeClaude() {
    const started: RuntimeStartRequest[] = [];
    let tools = new Map<string, TaskBridgeTool>();
    const runtime: AgentRuntime = {
      id: "claude",
      capabilities: { streaming: true, steering: false, resume: false, interrupt: true, approvals: false, mcp: true, executableReadOnlyReview: true },
      async start(request) {
        started.push(request);
        const queue = new AsyncEventQueue<RuntimeEvent>();
        const events = new RuntimeEventSequencer(request.runId);
        queue.push(events.event({ type: "run.started", runtime: "claude", model: request.model ?? null }));
        const done = (async () => {
          await tools.get("submit_result")!.call(SUBMITTED, new AbortController().signal);
          queue.push(events.event({ type: "run.completed", exitCode: 0 }));
          queue.end();
        })();
        return {
          pid: null, events: queue, interrupt: async () => {},
          wait: async () => { await done; return { ok: true, exitCode: 0, signal: null, externalSessionId: null, errorCode: null, errorMessage: null }; },
        };
      },
    };
    const startBridge = async (args: { tools: readonly TaskBridgeTool[] }) => {
      tools = new Map(args.tools.map((tool) => [tool.name, tool]));
      return { socketPath: "/fake.sock", token: "fake", close: async () => {} };
    };
    return { runtime, started, startBridge };
  }

  // 没有被调用的会话工厂：用到它就是落到了进程内的 pi。
  function unusedPiFactory() {
    const calls: number[] = [];
    const factory: LookupSessionFactory = async () => { calls.push(1); throw new Error("the in-process pi session must not be used"); };
    return { factory, calls };
  }

  async function dispatchOnce(env: Record<string, string>, extra: { model?: string; effort?: string } = {}) {
    const f = await fixture();
    const claude = fakeClaude();
    const pi = unusedPiFactory();
    const outcomes: AgentTaskOutcome[] = [];
    const dispatcher = createAgentTaskDispatcher({
      db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo",
      env, sessionFactory: pi.factory, runtimes: { get: () => claude.runtime }, startBridge: claude.startBridge as never, ...extra,
    });
    cleanups.push(() => dispatcher.close());
    dispatcher.onFinished("channel", (outcome) => outcomes.push(outcome));
    return { f, claude, pi, dispatcher, outcomes };
  }

  it("keeps running a knowledge lookup on pi by default and does not touch Claude Code", async () => {
    const { f, claude, pi, dispatcher } = await dispatchOnce({});
    const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
    await dispatcher.idle();
    expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "pi", purpose: "lookup" });
    // 假的会话工厂一被调用就抛错：说明派到了进程内的 pi，没有走 Claude Code。
    expect(pi.calls).toEqual([1]);
    expect(claude.started).toEqual([]);
  });

  it("never dispatches to pi while pi is disabled: runs on Claude Code with sonnet and medium effort", async () => {
    const { f, claude, pi, dispatcher, outcomes } = await dispatchOnce({ PLC_DISABLED_RUNTIMES: "pi" });
    const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
    await dispatcher.idle();
    expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "sonnet", effort: "medium", purpose: "lookup" });
    expect(claude.started).toHaveLength(1);
    expect(claude.started[0]).toMatchObject({ model: "sonnet", effort: "medium" });
    expect(claude.started[0]!.agentTask?.systemPrompt).toBeTruthy();
    expect(pi.calls).toEqual([]);
    expect(getItem(f.db, dispatched.itemId)?.stage).toBe("done");
    expect(outcomes).toMatchObject([{ status: "finished", runId: dispatched.runId, result: { found: "yes" } }]);
  });

  it("keeps a model that was asked for when it falls to Claude Code", async () => {
    const { f, claude, pi, dispatcher } = await dispatchOnce({ PLC_DISABLED_RUNTIMES: "pi" }, { model: "opus", effort: "high" });
    const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
    await dispatcher.idle();
    expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "opus", effort: "high" });
    expect(claude.started).toHaveLength(1);
    expect(pi.calls).toEqual([]);
  });

  it("fails the dispatch with a clear error and creates nothing when every runtime is disabled", async () => {
    const { f, claude, pi, dispatcher } = await dispatchOnce({ PLC_DISABLED_RUNTIMES: "claude,pi" });
    const count = (table: string) => (f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    const before = { items: count("items"), runs: count("runs") };
    await expect(dispatcher.dispatch(KNOWLEDGE_REQUEST)).rejects.toThrow(/没有可用的 runtime 能跑代查.*Pi agent.*Claude Code/s);
    expect({ items: count("items"), runs: count("runs") }).toEqual(before);
    expect(claude.started).toEqual([]);
    expect(pi.calls).toEqual([]);
    expect(dispatcher.running()).toEqual([]);
  });
  // 回归（工单 #735，2026-12-16）：通道派的 4 张评审代查跑在 pi 上，模型按便宜的后台模型选（magpie/gemini/gemini-3.8-flash、
  // magpie/auto/gpt-6.1-terra）。用户要的是执行者 Claude Opus：派单器以前读不到它。现在先用用户定的缺省执行者。
  describe("the user's default executor (ticket #735)", () => {
    const DEFAULT_OPUS = JSON.stringify({ runtime: "claude", model: "opus", effort: "high" });

    it("runs a channel lookup on the default executor with its model and effort, not on pi's cheap model", async () => {
      const { f, claude, pi, dispatcher } = await dispatchOnce({ PLC_DEFAULT_EXECUTOR: DEFAULT_OPUS });
      const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "opus", effort: "high", purpose: "lookup" });
      expect(claude.started[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(pi.calls).toEqual([]);
    });

    it("hands a default pi model to the in-process session instead of the cheap background model", async () => {
      const f = await fixture();
      const asked: Array<string | null | undefined> = [];
      const dispatcher = createAgentTaskDispatcher({
        db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo",
        env: { PLC_DEFAULT_EXECUTOR: JSON.stringify({ runtime: "pi", model: "vibeproxy/claude-opus-5-5" }) },
        sessionFactory: async (request) => { asked.push(request.model); throw new Error("stop here"); },
      });
      cleanups.push(() => dispatcher.close());
      const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
      await dispatcher.idle();
      expect(asked).toEqual(["vibeproxy/claude-opus-5-5"]);
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "pi", model: "vibeproxy/claude-opus-5-5" });
    });

    it("never runs on a disabled family through the default: records why it took the next allowed one", async () => {
      const { f, claude, dispatcher } = await dispatchOnce({
        PLC_DEFAULT_EXECUTOR: JSON.stringify({ runtime: "pi", model: "magpie/auto/gpt-6.1-terra" }),
        PLC_DISABLED_MODEL_FAMILIES: "gpt", PLC_DISABLED_RUNTIMES: "pi",
      });
      const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "sonnet" });
      expect(claude.started).toHaveLength(1);
      const skipped = f.db.prepare(
        "SELECT payload FROM activities WHERE item_id=? AND json_extract(payload, '$.decision')='agent_default_skipped'",
      ).get(dispatched.itemId) as { payload: string } | undefined;
      expect(JSON.parse(skipped!.payload).message).toMatch(/缺省执行者是 Pi agent 的magpie\/auto\/gpt-6.1-terra.*现在不能用/);
      expect(getItem(f.db, dispatched.itemId)?.brief).toContain("现在不能用");
    });

    it("reports a fault the user sees when no allowed candidate is left, and creates no ticket", async () => {
      const { f, claude, pi, dispatcher } = await dispatchOnce({
        PLC_DEFAULT_EXECUTOR: DEFAULT_OPUS, PLC_DISABLED_RUNTIMES: "pi", PLC_DISABLED_MODEL_FAMILIES: "claude",
      });
      const items = () => (f.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
      const before = items();
      await expect(dispatcher.dispatch(KNOWLEDGE_REQUEST)).rejects.toThrow(/没有可用的 runtime 能跑代查/);
      await expect(dispatcher.dispatch(KNOWLEDGE_REQUEST)).rejects.toThrow(/没有可用的 runtime 能跑代查/);
      expect(items()).toBe(before);
      expect(claude.started).toEqual([]);
      expect(pi.calls).toEqual([]);
      const faults = listInbox(f.db).filter((row) => JSON.parse(row.payload ?? "{}").kind === "no_allowed_agent");
      expect(faults).toHaveLength(1);
      expect(faults[0]).toMatchObject({ severity: "blocker" });
      expect(faults[0]!.summary).toMatch(/没有允许的执行者和模型/);
      expect(JSON.parse(faults[0]!.payload ?? "{}")).toMatchObject({ needsUser: true, wakeLead: true });
    });
  });

  // 回归（工单 #773，2026-12-17）：通道派的代码评审跑在 pi 的便宜后台模型上（先是 gemini-3.8-flash，
  // 停用 Gemini 以后是 claude-haiku-5-5），主会话每次都要停下再改派 Claude Opus。
  // 代码评审和 approve 要判断力、结论会发到外面：按核查员选。咨询、查进度照旧用便宜的后台模型。
  describe("a review or approve uses the reviewer's model (ticket #773)", () => {
    // 记下会话工厂收到的请求，然后停下（不真的跑模型）。
    function recordingFactory() {
      const asked: Array<{ model: string | null | undefined; judgment: boolean | undefined }> = [];
      const factory: LookupSessionFactory = async (request) => {
        asked.push({ model: request.model, judgment: request.judgment });
        throw new Error("stop here");
      };
      return { asked, factory };
    }
    const decisions = (db: Db, itemId: number) => listActivities(db, itemId).map((row) => JSON.parse(String(row.payload)));

    it("runs a code review on the system reviewer, Claude Code with opus and high effort, even with a cheap default executor", async () => {
      const { f, claude, pi, dispatcher, outcomes } = await dispatchOnce({
        PLC_DEFAULT_EXECUTOR: JSON.stringify({ runtime: "pi", model: "magpie/gemini/gemini-3.8-flash" }),
      });
      const dispatched = await dispatcher.dispatch(REQUEST);
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "opus", effort: "high", purpose: "lookup" });
      expect(claude.started[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(pi.calls).toEqual([]);
      expect(outcomes).toMatchObject([{ status: "finished", runId: dispatched.runId }]);
      expect(decisions(f.db, dispatched.itemId).map((payload) => payload.decision)).not.toContain("reviewer_runtime_switched");
    });

    it("runs an approve on the user's default reviewer with its model and effort", async () => {
      const { f, claude, pi, dispatcher } = await dispatchOnce({
        PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "claude", model: "claude-opus-5-5", effort: "max" }),
      });
      const dispatched = await dispatcher.dispatch({ ...REQUEST, intent: "approve" });
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "claude", model: "claude-opus-5-5", effort: "max" });
      expect(claude.started[0]).toMatchObject({ model: "claude-opus-5-5", effort: "max" });
      expect(pi.calls).toEqual([]);
    });

    it("keeps a knowledge lookup on pi's cheap background model: no model named, no judgment", async () => {
      const f = await fixture();
      const { asked, factory } = recordingFactory();
      const dispatcher = createAgentTaskDispatcher({
        db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo",
        env: {}, sessionFactory: factory,
      });
      cleanups.push(() => dispatcher.close());
      const dispatched = await dispatcher.dispatch(KNOWLEDGE_REQUEST);
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "pi", model: null });
      expect(asked).toEqual([{ model: undefined, judgment: undefined }]);
    });

    it("moves a review to pi when Claude Code is disabled, asks for judgment instead of the cheap model, and records the switch", async () => {
      const f = await fixture();
      const { asked, factory } = recordingFactory();
      const dispatcher = createAgentTaskDispatcher({
        db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo",
        env: { PLC_DISABLED_RUNTIMES: "claude" }, sessionFactory: factory,
      });
      cleanups.push(() => dispatcher.close());
      const dispatched = await dispatcher.dispatch(REQUEST);
      await dispatcher.idle();
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "pi" });
      expect(asked).toEqual([{ model: undefined, judgment: true }]);
      const switched = decisions(f.db, dispatched.itemId).find((payload) => payload.decision === "reviewer_runtime_switched");
      expect(switched).toMatchObject({ from: "claude", to: "pi", fromModel: "opus", reason: expect.stringContaining("停用了 Claude Code") });
      expect(switched.message).toMatch(/^核查员从 Claude Code 换成 Pi agent：/);
      expect(getItem(f.db, dispatched.itemId)?.brief).toContain("停用了 Claude Code");
    });

    it("fails clearly and creates no ticket when the user blocked every reviewer, instead of using the cheap model", async () => {
      const { f, claude, pi, dispatcher } = await dispatchOnce({ PLC_DISABLED_RUNTIMES: "claude", PLC_DISABLED_MODEL_FAMILIES: "claude", PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "pi", model: "vibeproxy/claude-opus-5-5" }) });
      const items = () => (f.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
      const before = items();
      await expect(dispatcher.dispatch(REQUEST)).rejects.toThrow(/没有可用的 runtime 能跑代查/);
      expect(items()).toBe(before);
      expect(claude.started).toEqual([]);
      expect(pi.calls).toEqual([]);
    });
  });

  // 回归（工单 #716，2026-12-16）：Lead 用 stop_run 停下在 pi 上跑的代查，想换 Claude Code 重跑。旧代码：派单器一停就把工单收进
  // cancelled，结果按「被停掉了」交回通道卡；recover_ticket_run 再排一个派发请求，挂在已取消的工单上，永远不会开始。
  // 现在：外面停下的工单先留着，recover_ticket_run 经派单器在同一张工单上开新的 Run，结果按新的 Run 交回，工单 done。
  describe("a run stopped from outside (ticket #716)", () => {
    const EMPTY_CATALOG = { refreshedAt: "2026-12-16T02:00:00.000Z", runtimes: [] };
    const dispatchRequests = (db: Db, itemId: number): number =>
      (db.prepare("SELECT COUNT(*) AS n FROM dispatch_requests WHERE item_id=?").get(itemId) as { n: number }).n;

    async function stoppedOnPi(stopHoldMs?: number) {
      const f = await fixture();
      const claude = fakeClaude();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const outcomes: AgentTaskOutcome[] = [];
      const restarts: AgentTaskRestart[] = [];
      const dispatcher = createAgentTaskDispatcher({
        db: f.db, dbPath: f.dbPath, dataDir: f.dir, connections: f.hub, resolveLocalRepo: () => null, ownerName: () => "Leo",
        env: REVIEW_ON_PI, runtimes: { get: () => claude.runtime }, startBridge: claude.startBridge as never,
        ...(stopHoldMs !== undefined ? { stopHoldMs } : {}),
        sessionFactory: fauxFactory([
          async () => { await gate; return fauxAssistantMessage([fauxToolCall("search_connection_tools", {})], { stopReason: "toolUse" }); },
          fauxAssistantMessage("x"),
        ]),
      });
      cleanups.push(() => dispatcher.close());
      dispatcher.onFinished("channel", (outcome) => outcomes.push(outcome));
      dispatcher.onRestarted("channel", (restart) => restarts.push(restart));
      const dispatched = await dispatcher.dispatch(REQUEST);
      expect(getRun(f.db, dispatched.runId)).toMatchObject({ runtime: "pi" });
      // Lead 的 stop_run：工单操作层停下这个 Run（不是派单器的取消）。
      const stopping = stopItemRun(f.db, dispatched.runId, "这次执行用的模型不对，换 Claude 重跑", { actor: "lead" });
      release();
      await stopping;
      await dispatcher.settled(dispatched.itemId);
      return { f, claude, dispatcher, dispatched, outcomes, restarts };
    }

    it("keeps the ticket open, then reruns it on Claude Code with the chosen model through recover_ticket_run", async () => {
      const { f, claude, dispatcher, dispatched, outcomes, restarts } = await stoppedOnPi();
      expect(getRun(f.db, dispatched.runId)?.state).toBe("stopped");
      // 停一次执行不结单，结果先不交回。
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("active");
      expect(outcomes).toEqual([]);
      const held = listActivities(f.db, dispatched.itemId).map((row) => JSON.parse(String(row.payload)).decision);
      expect(held).toContain("agent_task_held");

      const result = recoverTicketRun(f.db, {
        itemId: dispatched.itemId, failedRunId: dispatched.runId, action: "switch_runtime", runtime: "claude", model: "opus", effort: "high",
        authorityRef: "lead:user-pref", catalog: EMPTY_CATALOG,
        startLookup: (target) => dispatcher.rerun({ itemId: dispatched.itemId, fromRunId: dispatched.runId, ...target }),
      });
      expect(result).toMatchObject({ status: "started", dispatchRequestId: null, runtime: "claude", model: "opus", effort: "high" });
      const rerunId = (result as { runId: number }).runId;
      expect(rerunId).toBeGreaterThan(dispatched.runId);
      expect(restarts).toEqual([{ itemId: dispatched.itemId, runId: rerunId, previousRunId: dispatched.runId, callback: REQUEST.callback }]);
      await dispatcher.idle();

      // 新的执行真正开始并跑完：Claude Code 收到了点名的模型，清单沿用原来的，结果按新的 Run 交回，工单 done。
      expect(claude.started).toHaveLength(1);
      expect(claude.started[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(getRun(f.db, rerunId)).toMatchObject({ runtime: "claude", model: "opus", effort: "high", purpose: "lookup", state: "finished" });
      expect(getRunGrant(f.db, rerunId)?.grant).toEqual(getRunGrant(f.db, dispatched.runId)?.grant);
      expect(outcomes).toMatchObject([{ status: "finished", runId: rerunId, itemId: dispatched.itemId, callback: REQUEST.callback }]);
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("done");
      expect(dispatchRequests(f.db, dispatched.itemId)).toBe(0);
    });

    it("closes the ticket as stopped when nobody reruns it in time; recover then refuses instead of leaving an orphan request", async () => {
      const { f, dispatcher, dispatched, outcomes } = await stoppedOnPi(20);
      await vi.waitFor(() => expect(outcomes).toHaveLength(1), { timeout: 5_000 });
      expect(outcomes[0]).toMatchObject({ status: "cancelled", runId: dispatched.runId, error: expect.stringContaining("没有重跑") });
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("cancelled");

      expect(() => recoverTicketRun(f.db, {
        itemId: dispatched.itemId, failedRunId: dispatched.runId, action: "switch_runtime", runtime: "claude", model: "opus",
        authorityRef: "lead:user-pref", catalog: EMPTY_CATALOG,
        startLookup: (target) => dispatcher.rerun({ itemId: dispatched.itemId, fromRunId: dispatched.runId, ...target }),
      })).toThrow(/is cancelled.*dispatch a new task from the card/s);
      expect(dispatchRequests(f.db, dispatched.itemId)).toBe(0);
      expect(dispatcher.running()).toEqual([]);
    });

    // 验收（工单 #735 返工）：12-16 Fairy 停下 #727 的代查（pi、magpie/auto/gpt-6.1-terra）以后，工单马上被收进 cancelled，
    // recover_ticket_run 排的请求 #557 一直停在 pending，只能另开 #728、#731、#734。这里走 Fairy 真正的 recover_ticket_run 工具：
    // 停下以后同一张工单换 runtime 和模型接着跑完，派发队列里什么都没有，也没有新工单。
    it("lets Fairy's recover_ticket_run tool rerun the stopped ticket on Claude Opus, with no new ticket and no queued request", async () => {
      const { f, claude, dispatcher, dispatched, outcomes } = await stoppedOnPi();
      const items = (f.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n;
      const recover = createLeadTools({ db: f.db, dbPath: f.dbPath, dataDir: f.dir, agentTasks: dispatcher })
        .find((tool) => tool.name === "recover_ticket_run") as unknown as {
          execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;
        };
      const result = JSON.parse((await recover.execute("recover", {
        ticket_id: dispatched.itemId, run_id: dispatched.runId, action: "switch_runtime", runtime: "claude", model: "opus", effort: "high",
        authority_ref: "lead:user-pref-no-gpt",
      })).content[0]!.text);
      expect(result).toMatchObject({ status: "started", itemId: dispatched.itemId, runtime: "claude", model: "opus", dispatchRequestId: null });
      await dispatcher.idle();
      expect(claude.started[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(getRun(f.db, result.runId)).toMatchObject({ item_id: dispatched.itemId, runtime: "claude", model: "opus", state: "finished" });
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("done");
      expect(outcomes).toMatchObject([{ status: "finished", runId: result.runId }]);
      expect((f.db.prepare("SELECT COUNT(*) AS n FROM items").get() as { n: number }).n).toBe(items);
      expect(dispatchRequests(f.db, dispatched.itemId)).toBe(0);
    });

    // 工单 #773：评审单被停下以后，在原单上换 Claude Code 重跑；没点名模型时用核查员的缺省（opus，high），不用执行者的 sonnet。
    it("reruns a stopped review on the same ticket with the reviewer's defaults when Lead names only the runtime", async () => {
      const { f, claude, dispatcher, dispatched, outcomes } = await stoppedOnPi();
      const result = recoverTicketRun(f.db, {
        itemId: dispatched.itemId, failedRunId: dispatched.runId, action: "switch_runtime", runtime: "claude",
        authorityRef: "lead:review-needs-judgment", catalog: EMPTY_CATALOG,
        startLookup: (target) => dispatcher.rerun({ itemId: dispatched.itemId, fromRunId: dispatched.runId, ...target }),
      });
      expect(result).toMatchObject({ status: "started", runtime: "claude", model: "opus", effort: "high" });
      await dispatcher.idle();
      expect(claude.started[0]).toMatchObject({ model: "opus", effort: "high" });
      expect(getRun(f.db, (result as { runId: number }).runId)).toMatchObject({ item_id: dispatched.itemId, state: "finished" });
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("done");
      expect(outcomes).toMatchObject([{ status: "finished" }]);
    });

    it("lets the originator cancel a ticket that waits for a rerun", async () => {
      const { f, dispatcher, dispatched, outcomes } = await stoppedOnPi();
      await dispatcher.cancel(dispatched.runId);
      expect(outcomes).toMatchObject([{ status: "cancelled", runId: dispatched.runId, error: null }]);
      expect(getItem(f.db, dispatched.itemId)?.stage).toBe("cancelled");
    });
  });
});
