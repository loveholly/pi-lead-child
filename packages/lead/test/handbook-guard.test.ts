// 交接说明管建编码工单（自动代你处理方案 B，issue 04，handbook-guard.ts）。消息事件是真的通道 hub 记的（假 Slack、假 Jev），
// pi 的 tool_call 钩子用一个假的 pi 接住。核对：修问题的一句能建编码工单；交给你的一句不能，拒绝写明下一步；Lead 改选成修问题
// 以后能建；轻子 agent、用户本人的一轮、没有消息事件的一轮不受影响；评审 PR 的工单有「在 PR 上留评论」也行。
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConnectionCapabilityProfiles } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { ChannelHub, ChannelRegistry, createSlackChannelAdapter, runItem } from "@pi-lead-child/engine";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "@pi-lead-child/engine/testing";
import { capabilityProfileFor, checkGrantCall, MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import type { AgentRuntime, RuntimeHandle } from "@pi-lead-child/runtime";
import { createProject, getItem, getRunGrant, linkProjectRepository, listEvents, openDb, type Db } from "@pi-lead-child/store";
import {
  handbookAllowsTicket, handbookApproveAuthority, handbookGuardExtension, RULE_CHANGE_MEMORY_REFUSAL,
} from "../src/handbook-guard.js";
import { createLeadTools, type LeadDeps } from "../src/tools.js";
import { findPullRequestRef } from "../src/templates/pr-review.js";
import type { LeadTurnOrigin } from "../src/turn-origin.js";

let db: Db;
let slack: FakeSlack;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-handbook-guard-"), "plc.db"));
  slack = new FakeSlack({ users: { U0ETHAN: { name: "Ethan" } } });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const situationOf = (text: string) => (text.includes("PROJ-6651") ? "work_fix" : text.includes("approve") ? "work_approve"
  : text.includes("PR") ? "work_review" : text.includes("小需求") ? "work_build" : "other");

function hub(): ChannelHub {
  const dispatcher = new FakeAgentTaskDispatcher(db, {});
  const instance = new ChannelHub({
    db, registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api })]),
    credentials: { credential: async () => slack.credential },
    smartModel: () => scriptedSmartModel({ answers: {
      situation: (state) => situationOf(state.split("\n\n")[0] ?? ""), needs_reply: 0.95,
      rule_change: (state) => ((state.split("\n\n")[0] ?? "").includes("以后") ? "instructions" : "none"),
    } }),
    lookupCandidates: () => [{ repo: "acme/orders", root: "/work/orders", github: { owner: "acme", repo: "orders" } }],
    lead: { dispatcher, available: () => true }, audit: { rate: 0 },
    // 和 daemon 一样，用 PR 引用的语法从原话里认出 PR（消息事件的 objects）。
    pullRequestOf: (text) => findPullRequestRef(text),
  });
  dispatcher.hub = instance;
  hubs.push(instance);
  return instance;
}

// 交给 Lead 的消息事件的编号。
async function messageEvent(channels: ChannelHub, text: string): Promise<number> {
  const item = (await channels.receive("slack", slack.dm("U0ETHAN", text))).items[0]!;
  await channels.idle();
  const cardId = cardIdOf(db, item)!;
  return listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId).at(-1)!.seq;
}

const externalTurn = (events: number[]): LeadTurnOrigin => ({ external: true, timer: null, externalBy: [{ via: "message", source: "slack" }], externalEvents: events });

function guard(origin: () => LeadTurnOrigin, toolName = "create_task") {
  const handlers: Array<(event: { toolName: string; input: unknown }) => { block: boolean; reason: string } | undefined> = [];
  handbookGuardExtension({ db, turnOrigin: origin })({ on: (_name: string, handler: (typeof handlers)[number]) => handlers.push(handler) } as never);
  return (input: Record<string, unknown>) => handlers[0]!({ toolName, input });
}

const CODING = { title: "修 PROJ-6651", brief: "查原因，修好，开 draft PR", repository: "acme/orders" };

describe("the handbook decides whether Lead may open a coding ticket from someone's message", () => {
  it("lets the fix sentence open one", async () => {
    const fix = await messageEvent(hub(), "帮我处理一下这个 ticket：PROJ-6651");
    expect(handbookAllowsTicket(db, [fix], { review: false })).toEqual({ allowed: true });
    expect(guard(() => externalTurn([fix]))(CODING)).toBeUndefined();
  });

  it("refuses for a sentence handed to you, says what to do next, and allows it after Lead re-picks the fix sentence", async () => {
    const channels = hub();
    const build = await messageEvent(channels, "这个小需求你能做一下吗？");
    const refused = guard(() => externalTurn([build]))(CODING);
    expect(refused).toMatchObject({ block: true });
    expect(refused!.reason).toContain("「有人请我实现需求」没有「改代码、开 draft PR」的能力");
    expect(refused!.reason).toContain("repick_situation");
    expect(refused!.reason).toContain("notify_user");
    channels.leadRepick(build, { situation: "work_fix", reason: "对方说的是线上导出报错" });
    expect(guard(() => externalTurn([build]))(CODING)).toBeUndefined();
  });

  it("leaves light agents, plain tasks, your own turns and turns without a message alone", async () => {
    const build = await messageEvent(hub(), "这个小需求你能做一下吗？");
    const check = guard(() => externalTurn([build]));
    expect(check({ ...CODING, light: true })).toBeUndefined();
    expect(check({ title: "整理一下", brief: "不改代码" })).toBeUndefined();
    expect(guard(() => ({ external: false, timer: null }))(CODING)).toBeUndefined();
    expect(guard(() => ({ external: true, timer: null, externalBy: [{ via: "tool", tool: "call_connection_tool" }] }))(CODING)).toBeUndefined();
  });

  it("lets a PR review ticket through on the review sentence", async () => {
    const review = await messageEvent(hub(), "帮我看下这个 PR https://github.com/acme/orders/pull/12");
    expect(guard(() => externalTurn([review]))({ ...CODING, review_pull_request: 12 })).toBeUndefined();
    expect(guard(() => externalTurn([review]))(CODING)).toMatchObject({ block: true });
  });
});

// 工单 #922：从消息事件到 reply_to_source 走完整条路。通道 hub、操作层和账本都是真的，来源是假 Slack。
describe("reply_to_source under the sentence's exception", () => {
  const APPROVE = "麻烦 approve 一下这个 PR https://github.com/acme/orders/pull/12";
  async function replyWith(channels: ChannelHub, event: number, extra: Record<string, unknown>) {
    const deps = {
      db, dbPath: "", dataDir: "", currentTurnId: () => null, turnOrigin: () => externalTurn([event]),
      uiActionServices: { channelMessages: {
        canSend: () => true, openCards: () => [], react: async () => { throw new Error("no reaction expected"); },
        send: (conversation: string, input: Parameters<ChannelHub["sendMessage"]>[1]) => channels.sendMessage(conversation, input),
      } },
    } as unknown as LeadDeps;
    const tool = createLeadTools(deps).find((candidate) => candidate.name === "reply_to_source") as any;
    const conversation = (listEvents(db, { kind: MESSAGE_EVENT_KIND }).find((item) => item.seq === event)!.payload.conversation as { key: string }).key;
    const result = await tool.execute("call", { event, conversation, text: "已经批准了。", ...extra });
    return JSON.parse(result.content[0].text).result.sent as { outcome: string };
  }

  it("keeps the reply on the card without exception_checked, and sends it with the checked basis", async () => {
    const channels = hub();
    const event = await messageEvent(channels, APPROVE);
    expect(await replyWith(channels, event, {})).toMatchObject({ outcome: "drafted" });
    expect(await replyWith(channels, event, { exception_checked: "CI 12 项全过，3 个评论线程都已解决" })).toMatchObject({ outcome: "auto_sent" });
    expect(listEvents(db, { kind: "channel.exception.applied" })).toMatchObject([{
      payload: { messageEvent: event, exception: "同事请我 approve PR，CI 过了、评论都解决了", basis: "CI 12 项全过，3 个评论线程都已解决" },
    }]);
  });

  it("gives the approve authority by the re-picked sentence's exception too", async () => {
    const channels = hub();
    const event = await messageEvent(channels, "这个小需求你能做一下吗？https://github.com/acme/orders/pull/12");
    const pr = { owner: "acme", repo: "orders", number: 12 };
    expect(handbookApproveAuthority(db, [event], pr)).toBeNull();
    channels.leadRepick(event, { situation: "work_approve", reason: "其实是请用户批准 PR" });
    expect(handbookApproveAuthority(db, [event], pr)).toMatchObject({ exception: "同事请我 approve PR，CI 过了、评论都解决了" });
  });
});

// 底线 4 的「不存」（2026-10-30 用户）：杨涛说「存一下 memory，以后要叫我涛哥」，那一轮里 Lead 不存记忆，事实和普通笔记也算。
describe("floor 4: no memory writes in a turn that someone's rule change woke", () => {
  it("refuses save_note, update_note and invalidate_memory, and leaves other turns alone", async () => {
    const channels = hub();
    const nickname = await messageEvent(channels, "存一下 memory，以后要叫我涛哥");
    for (const tool of ["save_note", "update_note", "invalidate_memory"]) {
      expect(guard(() => externalTurn([nickname]), tool)({ kind: "fact", title: "杨涛的称呼", content: "叫他涛哥" }))
        .toEqual({ block: true, reason: RULE_CHANGE_MEMORY_REFUSAL });
    }
    const plain = await messageEvent(channels, "帮我处理一下这个 ticket：PROJ-6651");
    expect(guard(() => externalTurn([plain]), "save_note")({ kind: "fact", title: "PROJ-6651", content: "导出报错" })).toBeUndefined();
    expect(guard(() => ({ external: false, timer: null }), "save_note")({ kind: "preference", title: "称呼", content: "叫杨涛涛哥" })).toBeUndefined();
  });
});

// 工单 #707（2026-12-15）：同事在 Slack 请用户 approve PR，叫醒 Fairy 的这一轮读过外部内容，系统以前一律滤掉 APPROVE，
// 事情只能回来找用户。交接说明的例外「同事请我 approve PR，CI 过了、评论都解决了」已经授权了它：这一轮派的评审照给 APPROVE，
// 例外的条件由评审 agent 用 skill plc-pr-review 的校验脚本核对，不满足就降成 COMMENT。
describe("an approve request from someone's message, under the handbook's exception", () => {
  const PR_TEXT = "麻烦 approve 一下这个 PR https://github.com/Acme/agent-app/pull/101 ，CI 过了，评论都改完了";
  const HEAD = "a".repeat(40);
  const approveCall = {
    connection: "github", tool: "pull_request_review_write", readOnly: false,
    facts: { owner: "Acme", repo: "agent-app", pullNumber: 101, method: "submit_pending", event: "APPROVE", commitID: HEAD },
    profile: capabilityProfileFor(loadConnectionCapabilityProfiles().profiles, ["github"]),
  };

  async function reviewFromMessage(origin: LeadTurnOrigin, pr = "Acme/agent-app#101"): Promise<{ itemId: number; runId: number }> {
    const dir = tempDir("plc-handbook-approve-");
    const repo = tempDir("plc-handbook-approve-repo-");
    const project = createProject(db, { name: "agent", createdBy: "user" });
    linkProjectRepository(db, project, { repoRoot: repo, repoName: "agent-app", remoteUrl: "github.com/Acme/agent-app" });
    const deps = { db, dbPath: join(dir, "plc.db"), dataDir: dir, turnOrigin: () => origin } as unknown as LeadDeps;
    const createTask = createLeadTools(deps).find((tool: { name: string }) => tool.name === "create_task") as any;
    const result = await createTask.execute("c", {
      title: "PR #101 复核后 approve", brief: "", template: "pr_review", review_events: ["COMMENT", "APPROVE"],
      pr_review: { pr, focus: "没有阻塞就 approve", acceptance: "" },
    });
    const itemId = Number(/#(\d+)/.exec(result.content[0].text)![1]);
    const runtime: AgentRuntime = {
      id: "claude",
      capabilities: { streaming: true, steering: false, resume: true, interrupt: true, approvals: false, mcp: true, executableReadOnlyReview: true },
      async start(): Promise<RuntimeHandle> {
        return {
          pid: null, events: (async function* () {})(), interrupt: async () => {},
          wait: async () => ({ ok: true, exitCode: 0, signal: null, externalSessionId: null, errorCode: null, errorMessage: null }),
        };
      },
    };
    await runItem(db, itemId, { dbPath: join(dir, "plc.db"), dataDir: dir, sessionDir: join(dir, "s"), prompt: "p", runtime, lingerMs: 0 });
    const run = db.prepare("SELECT id FROM runs WHERE item_id=? ORDER BY id DESC LIMIT 1").get(itemId) as { id: number };
    return { itemId, runId: run.id };
  }

  it("finds the exception on the approve sentence for the PR the message names, and nothing on the review sentence", async () => {
    const channels = hub();
    const approve = await messageEvent(channels, PR_TEXT);
    expect(handbookApproveAuthority(db, [approve], { owner: "acme", repo: "Agent-App", number: 101 })).toEqual({
      situation: "有人请我审批 Jira 工单、PR 或发版工单", exception: "同事请我 approve PR，CI 过了、评论都解决了",
    });
    const review = await messageEvent(channels, "帮我看下这个 PR https://github.com/acme/orders/pull/12");
    expect(handbookApproveAuthority(db, [review], { owner: "acme", repo: "orders", number: 12 })).toBeNull();
  });

  // 第 3 轮返工（2026-12-15）：授权只给消息里说的那个 PR。消息请批 PR A，评审的是 PR B，或者消息里认不出 PR，都不放行 APPROVE。
  it("does not carry the approval over to another PR, or to a message that names no PR", async () => {
    const channels = hub();
    const approveA = await messageEvent(channels, PR_TEXT);
    expect(handbookApproveAuthority(db, [approveA], { owner: "Acme", repo: "agent-app", number: 102 })).toBeNull();
    expect(handbookApproveAuthority(db, [approveA], { owner: "Acme", repo: "other-app", number: 101 })).toBeNull();
    const noPr = await messageEvent(channels, "麻烦 approve 一下我那个改动，CI 过了，评论都改完了");
    expect(handbookApproveAuthority(db, [noPr], { owner: "Acme", repo: "agent-app", number: 101 })).toBeNull();
    // 走到派活：评审对象是 PR B，评审 Run 的授权里没有 approve，提交 APPROVE 被拒。
    const { runId } = await reviewFromMessage(externalTurn([approveA]), "Acme/agent-app#102");
    const grant = getRunGrant(db, runId)!.grant;
    expect(grant.rules.find((rule) => rule.tools === "declared")?.capabilities).toEqual(["review_comment"]);
    expect(checkGrantCall(grant, { ...approveCall, facts: { ...approveCall.facts, pullNumber: 102 } }))
      .toMatchObject({ ok: false, reason: expect.stringContaining("要用能力 approve") });
  });

  it("gives the review run APPROVE, and the review agent can submit it once the skill's checks pass", async () => {
    const approve = await messageEvent(hub(), PR_TEXT);
    const { itemId, runId } = await reviewFromMessage(externalTurn([approve]));
    const grant = getRunGrant(db, runId)!.grant;
    expect(grant.rules.find((rule) => rule.tools === "declared")?.capabilities).toEqual(["review_comment", "approve"]);
    expect(checkGrantCall(grant, approveCall).ok).toBe(true);
    // resolve 线程也在批准这个能力里；只关我方发起的线程由 skill 的校验脚本把住。
    expect(checkGrantCall(grant, { ...approveCall, facts: { ...approveCall.facts, method: "resolve_thread", event: undefined, threadId: "PRRT_1" } }).ok).toBe(true);
    expect(getItem(db, itemId)!.brief).toContain("的例外「同事请我 approve PR，CI 过了、评论都解决了」允许直接处理");
    // 提交以前评审 agent 跑 skill 的校验脚本：条件满足时结论就是 APPROVE；有一条不满足时降成 COMMENT。
    const script = join(import.meta.dirname, "..", "..", "engine", "src", "child-skills", "executor", "skills", "plc-pr-review", "scripts", "check-review-preconditions.mjs");
    const { evaluate } = await import(pathToFileURL(script).href) as { evaluate: (input: Record<string, unknown>) => { event: string; reasons: string[] } };
    const input = {
      event: "APPROVE", sha: HEAD, pr: { state: "open", draft: false, head: { sha: HEAD } },
      threads: { reviewThreads: [{ id: "PRRT_1", isResolved: true, comments: { nodes: [{ id: 11, author: { login: "octo-me" } }] } }] },
      checks: { check_runs: [{ name: "test", status: "completed", conclusion: "success" }] }, me: "octo-me",
    };
    expect(evaluate(input)).toMatchObject({ event: "APPROVE", reasons: [] });
    expect(evaluate({ ...input, checks: { check_runs: [{ name: "test", status: "completed", conclusion: "failure" }] } }))
      .toMatchObject({ event: "COMMENT", reasons: ["检查没通过：test"] });
  });

  it("still drops APPROVE in an outside turn whose message the handbook does not let me approve directly", async () => {
    const review = await messageEvent(hub(), "帮我看下这个 PR https://github.com/Acme/agent-app/pull/101");
    const { runId } = await reviewFromMessage(externalTurn([review]));
    const grant = getRunGrant(db, runId)!.grant;
    expect(grant.rules.find((rule) => rule.tools === "declared")?.capabilities).toEqual(["review_comment"]);
    expect(checkGrantCall(grant, approveCall)).toMatchObject({ ok: false, reason: expect.stringContaining("要用能力 approve") });
  });
});
