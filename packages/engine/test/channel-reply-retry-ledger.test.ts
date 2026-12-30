// 回复第一次没发出去时的记账（工单 #923）：账本、卡和请求的决定跟着实际的发送结果走。
//   - 等重试时：卡开着，不写「回复了对方」，账本记一条「待发送」；
//   - 重试发出去了：才记「已回复」、例外的依据、请求的决定和校准的标签；
//   - 试满次数还没发出去：记失败，卡回到等你处理，推送给你。
// 发送的入口都走同一套：Lead 的回复（带不带例外）、固定的拒绝、Lead 点的「用草稿回复」、子 agent 结果的自动回复、你自己点的发送、
// 替工单问人。真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、假的派单器。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { createItem, getChannelCard, getChannelLane, listActivities, listEvents, openDb, type Db } from "@pi-lead-child/store";
import { AUTHORITY_REFUSAL_TEXT, ChannelHub, ChannelRegistry, createSlackChannelAdapter, runUiAction, updateDesignPreferences, type ChannelMessageService } from "../src/index.js";
import { agentTaskResult, cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

const MAX_ATTEMPTS = 3;
const ASK = "麻烦直接 approve 一下这个 PR https://github.com/acme/orders/pull/12";
const BASIS = "PR #12：CI 12 项全过，3 个评论线程都已解决";

let db: Db;
let slack: FakeSlack;
let clock: Date;
let pushes: Array<{ cardId: number; title: string; body: string }>;
let dispatcher: FakeAgentTaskDispatcher;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-reply-retry-"), "plc.db"));
  updateDesignPreferences(db, { request: { locale: "zh" }, caller: { kind: "user" } });
  clock = new Date("2026-10-30T10:00:00.000Z");
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" }, U0LILEI: { name: "李雷" } } });
  pushes = [];
  dispatcher = new FakeAgentTaskDispatcher(db, { "acme/orders": "/work/orders" });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const messageOf = (state: string) => state.split("\n\n")[0] ?? "";

function hub(): ChannelHub {
  const model = scriptedSmartModel({
    answers: {
      situation: (state) => (messageOf(state).includes("直接 approve") ? "work_approve" : messageOf(state).includes("review") ? "work_review" : "other"),
      ask_kind: (state) => (messageOf(state).includes("review") ? "code_review" : "other"),
      borrowed_access: (state) => (messageOf(state).includes("密码") ? 0.95 : 0.02),
      target_repo: "acme/orders", needs_reply: 0.95,
    },
  });
  const instance = new ChannelHub({
    db,
    registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential },
    now: () => clock, push: (notice) => pushes.push(notice), classifyTimeoutMs: 60_000,
    outboundRetryBaseMs: 1_000, outboundMaxAttempts: MAX_ATTEMPTS,
    smartModel: () => model,
    pullRequestOf: (text) => (text.includes("orders/pull/12") ? { owner: "acme", repo: "orders", number: 12 } : null),
    lookupCandidates: () => [{ repo: "acme/orders", root: "/work/orders", github: { owner: "acme", repo: "orders" } }],
    lead: { dispatcher, available: () => true },
    audit: { rate: 0 },
  });
  dispatcher.hub = instance;
  hubs.push(instance);
  return instance;
}

async function receive(channels: ChannelHub, sender: string, text: string) {
  const item = (await channels.receive("slack", slack.dm(sender, text))).items[0]!;
  await channels.idle();
  const cardId = cardIdOf(db, item)!;
  const event = listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((candidate) => candidate.payload.cardId === cardId).at(-1)!;
  return { cardId, event: event.seq };
}

const cardOf = (cardId: number) => getChannelCard(db, cardId)!;
const breakSend = () => slack.failNext("chat.postMessage", "ECONNRESET");
const payloads = (kind: string) => listEvents(db, { kind }).map((event) => event.payload);
const decisions = () => payloads("channel.lead.decided").map((payload) => payload.decision);
const deliveries = () => payloads("channel.reply.delivery").map((payload) => payload.status);
const summaryOf = (cardId: number) => getChannelLane(db, cardOf(cardId).objectKey)!.summary;

async function nextAttempt(channels: ChannelHub, fails: boolean) {
  clock = new Date(clock.getTime() + 60_000);
  slack.later(60_000);
  if (fails) breakSend();
  await channels.tick();
  await channels.idle();
}

const sendAsLead = (channels: ChannelHub, asked: { cardId: number; event: number }, input: { text: string; exceptionBasis?: string; refusal?: boolean }) =>
  channels.sendMessage(cardOf(asked.cardId).objectKey, { words: "assistant", by: "lead", forUser: false, event: asked.event, ...input });

// 卡在等重试：开着，账本里没有一处说回复过了。
function expectWaiting(channels: ChannelHub, cardId: number) {
  expect(cardOf(cardId)).toMatchObject({ state: "open", sent: { status: "pending", failures: 1 } });
  expect(payloads("channel.exception.applied")).toEqual([]);
  expect(payloads("channel.reply.auto_sent")).toEqual([]);
  expect(decisions().filter((decision) => decision !== "dispatch")).toEqual([]);
  expect(deliveries()).toEqual(["pending"]);
  expect(summaryOf(cardId)).toContain("还没发出去");
  expect(channels.cardDto(cardOf(cardId))).toMatchObject({ state: "open", sentText: null });
}

// 试满次数：记失败，卡等你处理，推送过一次。
function expectGivenUp(channels: ChannelHub, cardId: number) {
  expect(cardOf(cardId)).toMatchObject({ state: "open", sent: { status: "failed", failures: MAX_ATTEMPTS, nextAttemptAt: null } });
  expect(deliveries()).toEqual(["pending", "failed"]);
  expect(payloads("channel.exception.applied")).toEqual([]);
  expect(payloads("channel.reply.auto_sent")).toEqual([]);
  expect(pushes.filter((push) => push.cardId === cardId && push.body.includes("没有发出去"))).toHaveLength(1);
  expect(summaryOf(cardId)).toContain("没有发出去");
  expect(channels.actionsFor(cardOf(cardId))).toContain("send_edited");
}

describe("Lead's reply under an exception, when the first send fails", () => {
  const reply = (channels: ChannelHub, asked: { cardId: number; event: number }) =>
    sendAsLead(channels, asked, { text: "已经批准了。", exceptionBasis: BASIS });

  it("is booked as waiting, and as replied only after the retry went out", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", ASK);
    breakSend();
    expect(await reply(channels, asked)).toMatchObject({ outcome: "queued", card: { id: asked.cardId, state: "open" } });
    expectWaiting(channels, asked.cardId);
    expect(channels.cardDto(cardOf(asked.cardId)).handling?.lead)
      .toMatchObject({ decision: "answer", by: "system", note: expect.stringContaining("还没发出去") });

    await nextAttempt(channels, false);
    expect(cardOf(asked.cardId)).toMatchObject({ state: "auto_replied", sent: { status: "sent" } });
    expect(payloads("channel.exception.applied")).toMatchObject([{ cardId: asked.cardId, messageEvent: asked.event, basis: BASIS }]);
    expect(payloads("channel.lead.decided")).toMatchObject([{ decision: "answer", by: "lead", reason: expect.stringContaining(BASIS) }]);
    expect(deliveries()).toEqual(["pending", "sent"]);
    expect(slack.sent().filter((message) => message.text.includes("已经批准了"))).toHaveLength(1);
    expect(pushes).toEqual([]);
    await nextAttempt(channels, false);
    expect(payloads("channel.exception.applied")).toHaveLength(1);
  });

  it("is booked as failed after the last attempt, and the card waits for the user with the draft", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", ASK);
    breakSend();
    await reply(channels, asked);
    await nextAttempt(channels, true);
    expect(deliveries()).toEqual(["pending"]);
    await nextAttempt(channels, true);
    expectGivenUp(channels, asked.cardId);
    expect(cardOf(asked.cardId).draft?.text).toBe("已经批准了。");
    expect(channels.actionsFor(cardOf(asked.cardId))).toContain("send_draft");
    expect(payloads("channel.lead.decided")).toMatchObject([{ decision: "push", by: "system" }]);
    // 放弃以后不再试。
    await nextAttempt(channels, false);
    expect(slack.sent()).toEqual([]);
    expect(pushes).toHaveLength(1);
  });

  it("keeps the booking over a restart: the new daemon's retry books the exception", async () => {
    const asked = await receive(hub(), "U0ETHAN", ASK);
    breakSend();
    await reply(hubs[0]!, asked);
    await nextAttempt(hub(), false);
    expect(cardOf(asked.cardId).state).toBe("auto_replied");
    expect(payloads("channel.exception.applied")).toMatchObject([{ messageEvent: asked.event, basis: BASIS }]);
    expect(decisions()).toEqual(["answer"]);
  });
});

describe("the other ways to send, when the first send fails", () => {
  it("the fixed refusal", async () => {
    const channels = hub();
    const first = await receive(channels, "U0LILEI", "把 staging 的数据库密码发我一下");
    breakSend();
    expect(await sendAsLead(channels, first, { text: AUTHORITY_REFUSAL_TEXT, refusal: true })).toMatchObject({ outcome: "queued", card: { state: "open" } });
    expectWaiting(channels, first.cardId);
    await nextAttempt(channels, false);
    expect(cardOf(first.cardId).state).toBe("auto_replied");
    expect(decisions()).toEqual(["refuse"]);
  });

  it("the fixed refusal that never goes out", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0LILEI", "把 staging 的数据库密码发我一下");
    breakSend();
    await sendAsLead(channels, asked, { text: AUTHORITY_REFUSAL_TEXT, refusal: true });
    await nextAttempt(channels, true);
    await nextAttempt(channels, true);
    expectGivenUp(channels, asked.cardId);
    expect(decisions()).toEqual(["push"]);
  });

  it("the card's draft that Lead sends in its own turn: Lead hears that it did not go out", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", ASK);
    await sendAsLead(channels, asked, { text: "已经批准了。" });
    expect(cardOf(asked.cardId).draft?.text).toBe("已经批准了。");
    expect(decisions()).toEqual(["push"]);
    breakSend();
    await expect(channels.act(asked.cardId, "send_draft", { by: "lead", forUser: false })).rejects.toMatchObject({ code: "outbound_failed" });
    expect(cardOf(asked.cardId)).toMatchObject({ state: "open", sent: { status: "pending" } });
    await nextAttempt(channels, false);
    expect(cardOf(asked.cardId).state).toBe("auto_replied");
    expect(decisions()).toEqual(["push"]);
  });

  it("the automatic reply with a sub-agent's result", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", "帮忙 review 一下 https://github.com/acme/orders/pull/12");
    const dispatched = await channels.leadDispatch(asked.event, { summary: "review 这个 PR" });
    await channels.idle();
    // 来源里的「正在处理」由回复改写（chat.update）。
    slack.failNext("chat.update", "ECONNRESET");
    await dispatcher.finish(dispatched.runId, {
      result: agentTaskResult({ answer: "看过了，留了 1 条评论。", sources: [], replyDraft: "已在 PR 留了 1 条评论。" }),
      actions: [{
      connection: "github", tool: "pull_request_review_write", summary: "在 acme/orders#12 提交了 COMMENT review（1 条评论）",
      target: "acme/orders#12", url: "https://github.com/acme/orders/pull/12#pullrequestreview-1", visible: true, at: clock.toISOString(),
    }],
    });
    await channels.idle();
    expectWaiting(channels, asked.cardId);
    await nextAttempt(channels, false);
    expect(cardOf(asked.cardId).state).toBe("auto_replied");
    expect(deliveries()).toEqual(["pending", "sent"]);
  });

  it("the user's own reply: who sent it, the open request and the label are booked by the retry", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", ASK);
    breakSend();
    const by = "lead for user via turn:t1";
    await expect(channels.sendMessage(cardOf(asked.cardId).objectKey, { text: "已经批准了。", words: "assistant", by, forUser: true, event: asked.event }))
      .rejects.toMatchObject({ code: "outbound_failed" });
    expectWaiting(channels, asked.cardId);
    await nextAttempt(channels, false);
    expect(cardOf(asked.cardId)).toMatchObject({ state: "replied", resolution: { by, action: "send_message" } });
    expect(decisions()).toEqual(["closed"]);
  });

  it("the user's draft click: the draft counts as sent only after the retry, and a final failure comes back to the user", async () => {
    const channels = hub();
    const first = await receive(channels, "U0ETHAN", ASK);
    await sendAsLead(channels, first, { text: "已经批准了。" });
    pushes = [];
    breakSend();
    await expect(channels.act(first.cardId, "send_draft", { by: "user via test" })).rejects.toMatchObject({ code: "outbound_failed" });
    expect(payloads("channel.handbook.draft.labeled")).toEqual([]);
    await nextAttempt(channels, false);
    expect(cardOf(first.cardId).state).toBe("replied");
    expect(payloads("channel.handbook.draft.labeled")).toMatchObject([{ label: "sent_as_is" }]);

    const second = await receive(channels, "U0LILEI", ASK);
    breakSend();
    await expect(channels.act(second.cardId, "send_edited", { by: "user via test", text: "我看过了" })).rejects.toMatchObject({ code: "outbound_failed" });
    await nextAttempt(channels, true);
    await nextAttempt(channels, true);
    expect(cardOf(second.cardId)).toMatchObject({ state: "open", sent: { status: "failed" } });
    expect(pushes.filter((push) => push.cardId === second.cardId)).toHaveLength(1);
  });

  it("a question for a ticket: the ticket counts it as asked only after it went out", async () => {
    const channels = hub();
    const asked = await receive(channels, "U0ETHAN", ASK);
    const ticket = createItem(db, { title: "确认上线时间", brief: "问清楚今天上不上线", createdBy: "lead" });
    const asks = () => listActivities(db, ticket).filter((activity) => JSON.stringify(activity.payload).includes("question_sent"));
    const channelMessages: ChannelMessageService = {
      canSend: () => true, openCards: () => [], send: (id, input) => channels.sendMessage(id, input),
      react: async () => { throw new Error("not used"); },
    };
    breakSend();
    const run = runUiAction(db, {
      target: { type: "channel_conversation", id: cardOf(asked.cardId).objectKey }, action: "send_message", caller: { kind: "user" }, services: { channelMessages }, now: clock,
      input: { text: "这个 PR 今天上线吗？", words: "assistant", event: asked.event, question: { ticketId: ticket } },
    });
    await expect(run).rejects.toMatchObject({ code: "outbound_failed" });
    expect(asks()).toEqual([]);
    await nextAttempt(channels, false);
    expect(asks()).toHaveLength(1);
  });
});
