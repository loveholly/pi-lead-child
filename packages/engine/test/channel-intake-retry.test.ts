// 工单 #743：同事在 thread 里请用户重新 approve 一个 PR，收件判断没做成（决策模型和兜底的 LLM 都超时），意图是空的。
// 系统把卡当成普通消息交给 Lead，Lead 回了 :eyes:，卡就结束了；之后没有派活、没有回复，请求丢了。
// 决策边界：
//   - 收件判断没做成的卡按「可能要干活」处理：Lead 只回表情只算已知会，卡不结束；派活、回复、写明理由以后才结束；
//   - 交给 Lead 的消息事件写明这张卡不会因为回表情结束；
//   - 收件判断带退避重试（1、2、4、8、16 分钟，最多 5 次）；做成以后补上意图，换掉那条「没认出意图」的消息事件；
//   - 卡结束了、Lead 定了以后不再重试。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、假的派单器。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { EVENT_ESCALATED_KIND, getChannelCard, getEvent, listEvents, openDb, type Db } from "@pi-lead-child/store";
import {
  CHANNEL_INTAKE_RETRY_BASE_MS, CHANNEL_INTAKE_RETRY_MAX, CHANNEL_WORK_IDLE_MS, ChannelHub, ChannelRegistry, createSlackChannelAdapter, type ChannelHubOptions,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let clock: Date;
let dispatcher: FakeAgentTaskDispatcher;
// 收件判断失败的开关：里面有 channel_intake 时决策模型对收件判断抛错（像超时一样，没有回答）。
let failing: string[];
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-intake-retry-"), "plc.db"));
  clock = new Date("2026-12-16T08:09:00.000Z");
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" } } });
  dispatcher = new FakeAgentTaskDispatcher(db, { "acme/orders": "/work/orders" });
  failing = ["channel_intake"];
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const pullRequestOf = (text: string) => (text.includes("acme/orders#12") ? { owner: "acme", repo: "orders", number: 12 } : null);

function hub(options: Partial<ChannelHubOptions> = {}): ChannelHub {
  const model = scriptedSmartModel({
    answers: { ask_kind: "approve", handling_verb: "reviewing", needs_user_now: 0.05, target_repo: "acme/orders" },
    failPurposes: failing,
  });
  const instance = new ChannelHub({
    db,
    registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential },
    now: () => clock, push: () => {}, classifyTimeoutMs: 60_000, outboundRetryBaseMs: 1_000,
    smartModel: () => model, pullRequestOf,
    lookupCandidates: () => [{ repo: "acme/orders", root: "/work/orders", github: { owner: "acme", repo: "orders" } }],
    lead: { dispatcher, available: () => true },
    audit: { rate: 0 },
    ...options,
  });
  dispatcher.hub = instance;
  hubs.push(instance);
  return instance;
}

async function receive(channels: ChannelHub, text: string) {
  const item = (await channels.receive("slack", slack.dm("U0ETHAN", text))).items[0]!;
  await channels.idle();
  return { ...item, cardId: cardIdOf(db, item)! };
}

const messageEvents = (cardId: number) => listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId);
const intakes = () => listEvents(db, { kind: "channel.intake.decided" });
const retries = () => intakes().filter((event) => typeof event.payload.retry === "number");
const decisionsOf = (cardId: number) => listEvents(db, { kind: "channel.lead.decided" }).filter((event) => event.payload.cardId === cardId);
const objectKeyOf = (cardId: number) => getChannelCard(db, cardId)!.objectKey;
const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };
async function tick(channels: ChannelHub) {
  await channels.tick();
  await channels.idle();
}

// 每一拍最多每 30 秒查一遍要重试的消息。
const SCAN_MS = 30_000;
const TEXT = "新提交把 approve 冲掉了，麻烦再 approve 一下 acme/orders#12";

describe("a card whose intake failed is treated as possible work", () => {
  it("tells Lead that a reaction will not end the card, and keeps the card open after Lead reacts :eyes:", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    expect(intakes()).toMatchObject([{ payload: { status: "unavailable", needsReply: null } }]);
    const [message] = messageEvents(item.cardId);
    expect(message).toMatchObject({ level: "tell", payload: { intakeFailed: true, inbound: { intent: null }, ceiling: { authority: "ask" } } });
    expect(message!.payload.summary).toContain("没认出意图");
    expect(message!.payload.summary).toContain("只回表情不会结束它");

    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    await channels.idle();
    // 修复前：卡变成「已处理」，请求记成「回了表情」。
    expect(reacted.card).toMatchObject({ id: item.cardId, state: "open", note: expect.stringContaining("收件判断没有做成") });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open", resolution: null });
    expect(decisionsOf(item.cardId)).toEqual([]);
    expect(listEvents(db, { kind: "channel.card.action" }).at(-1)).toMatchObject({
      payload: { action: "lead_acknowledged", intakeFailed: true, emoji: "eyes" },
    });

    // 写明理由以后卡才结束。
    await channels.leadDisposed(message!.seq, { disposition: "no_action", reason: "用户说他自己去 approve" });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "handled" });
  });

  // 意图是空的：派活的上限只有只读的咨询、进度（权限上限只按收件判断的结论算），要 approve 等重试补上意图。
  it("still lets Lead dispatch read-only work on the card", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    await channels.leadDispatch(messageEvents(item.cardId)[0]!.seq, { summary: "看看 acme/orders#12 的新提交", intent: "knowledge" });
    await channels.idle();
    expect(dispatcher.requests).toHaveLength(1);
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open" });
  });

  // 晾卡提醒（工单 #619）也算它：重试都没做成、Lead 只回了表情时，过了时限再交给 Lead 一次。
  it("goes back to Lead once when it sits idle after Lead's reaction", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    later(CHANNEL_WORK_IDLE_MS + 60_000);
    await tick(channels);
    const raised = listEvents(db, { kind: EVENT_ESCALATED_KIND }).filter((event) => event.payload.reason === "channel_work_idle");
    expect(raised).toMatchObject([{ level: "tell", payload: { cardId: item.cardId, messageEvent: messageEvents(item.cardId)[0]!.seq } }]);
    expect(raised[0]!.payload.summary).toContain("收件判断没做成，可能要干活");
    expect(raised[0]!.payload.summary).toContain(":eyes:");
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open" });
  });

  it("ends the card when the user reacts personally", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "user" });
    expect(reacted.card).toMatchObject({ state: "handled" });
  });
});

describe("a failed intake is retried with backoff", () => {
  it("fills in the intent after a retry succeeds and hands Lead a replacement request; :eyes: then still keeps the card open", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    const first = messageEvents(item.cardId)[0]!;
    // 还没到退避的时间：不重试。
    later(CHANNEL_INTAKE_RETRY_BASE_MS - SCAN_MS - 1_000);
    await tick(channels);
    expect(retries()).toEqual([]);

    // 模型恢复了：第 1 次重试做成。
    failing.splice(0);
    later(SCAN_MS + 2_000);
    await tick(channels);
    expect(retries()).toMatchObject([{ payload: { retry: 1, status: "answered", forSeq: first.payload.forSeq } }]);
    const events = messageEvents(item.cardId);
    expect(events).toHaveLength(2);
    // 旧的「没认出意图」换掉了，新的一条带上意图和要干活的上限，交给 Lead。
    expect(getEvent(db, first.seq)).toMatchObject({ disposition: "superseded" });
    expect(events[1]).toMatchObject({
      level: "tell", payload: { intakeRetry: 1, inbound: { intent: "approve" }, ceiling: { authority: "work" }, forSeq: first.payload.forSeq },
    });
    expect(events[1]!.payload.intakeFailed).toBeUndefined();
    expect(events[1]!.payload.summary).toContain("重试补上了意图");
    expect(channels.cardForLead(item.cardId)).toMatchObject({ request: { stage: "intake", intent: "approve" } });
    expect(listEvents(db, { kind: "channel.authority.decided" })).toMatchObject([{ payload: { cardId: item.cardId, action: "work" } }]);

    // 正常流程：要干活的卡上回表情照样不结束卡。
    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    expect(reacted.card).toMatchObject({ state: "open", note: expect.stringContaining("要干活") });
    // 不再重试。
    later(60 * 60_000);
    await tick(channels);
    expect(retries()).toHaveLength(1);
  });

  it("backs off 1, 2, 4, 8, 16 minutes and stops after the last retry", async () => {
    const channels = hub();
    await receive(channels, TEXT);
    const due: number[] = [];
    for (let retry = 1; retry <= CHANNEL_INTAKE_RETRY_MAX; retry += 1) {
      const wait = CHANNEL_INTAKE_RETRY_BASE_MS * 2 ** (retry - 1);
      later(wait - SCAN_MS - 1_000);
      await tick(channels);
      expect(retries()).toHaveLength(retry - 1);
      later(SCAN_MS + 1_000);
      await tick(channels);
      expect(retries()).toHaveLength(retry);
      due.push(wait / 60_000);
    }
    expect(due).toEqual([1, 2, 4, 8, 16]);
    expect(retries().every((event) => event.payload.status === "unavailable")).toBe(true);
    later(24 * 60 * 60_000 - 60 * 60_000);
    await tick(channels);
    expect(retries()).toHaveLength(CHANNEL_INTAKE_RETRY_MAX);
  });

  it("does not retry after Lead has settled the card", async () => {
    const channels = hub();
    const item = await receive(channels, TEXT);
    await channels.leadDisposed(messageEvents(item.cardId)[0]!.seq, { disposition: "no_action", reason: "用户说他自己去 approve" });
    failing.splice(0);
    later(CHANNEL_INTAKE_RETRY_BASE_MS + 1_000);
    await tick(channels);
    expect(retries()).toEqual([]);
    expect(messageEvents(item.cardId)).toHaveLength(1);
  });
});
