// 工单 #619：同事私信请 review，收件判断是要干活，Lead 先回了 :eyes:，系统就把卡记成「已处理」，派活没有发生，也没人发现。
// 决策边界：
//   - 要干活的卡上，Lead 只回表情只算「已知会」（事件叫醒的一轮和用户这一轮都一样）：卡不结束，请求不记成「回了表情」，还能派活；
//     用户亲手回的表情照旧结束卡；
//   - 收尾、知会的消息回表情照旧结束卡；
//   - 卡状态的文案分清：用户亲自处理、Lead 回了表情、已派活、已回复；
//   - 要干活的卡晾过时限（没派活、没回复）时，用到时限升级的格式再交给 Lead 一次，每个请求一次。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、假的派单器。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { EVENT_ESCALATED_KIND, getChannelCard, getChannelLane, listEvents, openDb, type ChannelCard, type Db } from "@pi-lead-child/store";
import {
  CHANNEL_WORK_IDLE_MS, CHANNEL_WORK_RESURFACE_LOOKBACK_MS, cardStateLabel, ChannelHub, ChannelRegistry, createSlackChannelAdapter,
  type ChannelHubOptions,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel, type ScriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let clock: Date;
let dispatcher: FakeAgentTaskDispatcher;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-work-ack-"), "plc.db"));
  clock = new Date("2026-12-04T08:00:00.000Z");
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" }, U0NINA: { name: "Nina" } } });
  dispatcher = new FakeAgentTaskDispatcher(db, { "acme/orders": "/work/orders" });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const messageOf = (state: string) => state.split("\n\n")[0] ?? "";
// 原话里有 review 是请你 review（要干活）；「好的」「ok」是收尾。
const jev = () => scriptedSmartModel({
  answers: {
    ask_kind: (state) => (messageOf(state).includes("review") ? "code_review" : "closing"), closing_kind: "remark",
    reaction_emoji: "ok_hand", handling_verb: "reviewing", needs_user_now: 0.05, target_repo: "acme/orders",
  },
});
const pullRequestOf = (text: string) => (text.includes("acme/orders#12") ? { owner: "acme", repo: "orders", number: 12 } : null);

function hub(model: ScriptedSmartModel, options: Partial<ChannelHubOptions> = {}): ChannelHub {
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

async function receive(channels: ChannelHub, delivery: ReturnType<FakeSlack["dm"]>) {
  const item = (await channels.receive("slack", delivery)).items[0]!;
  await channels.idle();
  return { ...item, cardId: cardIdOf(db, item)! };
}

const eventOf = (cardId: number) => listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId).at(-1)!.seq;
const decisionsOf = (cardId: number) => listEvents(db, { kind: "channel.lead.decided" }).filter((event) => event.payload.cardId === cardId);
const laneSummary = (cardId: number) => getChannelLane(db, getChannelCard(db, cardId)!.objectKey)!.summary;
const resurfaced = () => listEvents(db, { kind: EVENT_ESCALATED_KIND });
const objectKeyOf = (cardId: number) => getChannelCard(db, cardId)!.objectKey;
const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };

describe("a card that needs work is not ended by Lead's reaction alone", () => {
  it("keeps a review request open after Lead reacts :eyes:, says so on the card, and still lets Lead dispatch", async () => {
    const channels = hub(jev());
    const delivery = slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12");
    const item = await receive(channels, delivery);
    expect(listEvents(db, { kind: MESSAGE_EVENT_KIND }).at(-1)).toMatchObject({ payload: { ceiling: { authority: "work" } } });

    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    await channels.idle();
    // 表情回上了，卡不结束：只算已知会。
    expect(slack.messageOf(delivery).reactions).toEqual([{ name: "eyes", users: [slack.credential.account] }]);
    expect(reacted.card).toMatchObject({ id: item.cardId, state: "open", note: expect.stringContaining("已知会") });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open", resolution: null });
    // 请求没有记成「回了表情」：还在等 Lead 派活、回复或者写明理由。
    expect(decisionsOf(item.cardId)).toEqual([]);
    expect(channels.cardForLead(item.cardId)).toMatchObject({ request: { stage: "intake", intent: "code_review" } });
    // 当前局面照实写：Lead 只回了表情，还没派活，也没回复。
    expect(laneSummary(item.cardId)).toContain("Lead 只回了表情 :eyes:（已知会），还没派活，也没回复对方");
    expect(laneSummary(item.cardId)).not.toContain("照用户的话做完");

    // 派活照常可以：卡跟着派出去的工单走。
    const task = await channels.leadDispatch(eventOf(item.cardId), { summary: "review acme/orders#12" });
    await channels.idle();
    expect(dispatcher.requests).toHaveLength(1);
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open" });
    expect(laneSummary(item.cardId)).toContain(`已派活（工单 #${task.itemId}）`);
  });

  // 核查发现（03b91eb）：Lead 在用户这一轮里的任何动作都记成 lead for user via turn:…，分不出用户有没有让回。
  // 漏单那次的 :eyes: 就是在用户这一轮里回的，所以这里也只算已知会。
  it("keeps the card open for a reaction Lead makes in the user's own turn as well", async () => {
    const channels = hub(jev());
    const item = await receive(channels, slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12"));
    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead for user via turn:t-1" });
    expect(reacted.card).toMatchObject({ id: item.cardId, state: "open", note: expect.stringContaining("已知会") });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "open", resolution: null });
    expect(decisionsOf(item.cardId)).toEqual([]);
    // 写明理由记下处置以后，卡才结束。要干活的卡记不用回以前先改选一句（工单 #868）。
    channels.leadRepick(eventOf(item.cardId), { situation: "notice", reason: "用户说这个 PR 他自己看" });
    await channels.leadDisposed(eventOf(item.cardId), { disposition: "no_action", reason: "用户说这个 PR 他自己看" });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "handled" });
  });

  it("ends the card when the user reacts personally, and says the user handled it", async () => {
    const channels = hub(jev());
    const item = await receive(channels, slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12"));
    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "user" });
    expect(reacted.card).toMatchObject({ state: "handled" });
    expect(laneSummary(item.cardId)).toContain("用户亲自回了表情 :eyes:，卡已结束");
  });

  it("still ends a closing message's card when Lead reacts ✅, and says Lead reacted", async () => {
    const channels = hub(jev());
    const delivery = slack.dm("U0ETHAN", "好的");
    const item = await receive(channels, delivery);
    expect(listEvents(db, { kind: MESSAGE_EVENT_KIND }).at(-1)).toMatchObject({ payload: { ceiling: { authority: "react" } } });
    const reacted = await channels.react(objectKeyOf(item.cardId), { emoji: "white_check_mark", by: "lead" });
    await channels.idle();
    expect(reacted.card).toMatchObject({ id: item.cardId, state: "handled" });
    expect(getChannelCard(db, item.cardId)).toMatchObject({
      state: "handled", resolution: { by: "lead", action: "handled", detail: { reactedWith: "white_check_mark" } },
    });
    expect(decisionsOf(item.cardId)).toMatchObject([{ payload: { decision: "react", by: "lead" } }]);
    expect(laneSummary(item.cardId)).toContain("Lead 回了表情 :white_check_mark:，卡已结束，没有回复对方");
    // 结束了的卡不会再冒出来。
    later(CHANNEL_WORK_IDLE_MS + 60_000);
    await channels.tick();
    expect(resurfaced()).toEqual([]);
  });
});

describe("a card that needs work and sits idle goes back to Lead", () => {
  it("escalates once after the deadline when nothing was dispatched or replied, and stops when the card ends", async () => {
    const channels = hub(jev());
    const item = await receive(channels, slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12"));
    await channels.react(objectKeyOf(item.cardId), { emoji: "eyes", by: "lead" });
    // 还没到时限：不提醒。
    later(CHANNEL_WORK_IDLE_MS - 60_000);
    await channels.tick();
    expect(resurfaced()).toEqual([]);
    later(2 * 60_000);
    await channels.tick();
    const message = eventOf(item.cardId);
    expect(resurfaced()).toMatchObject([{
      level: "tell", entityKey: objectKeyOf(item.cardId), correlationId: `channel:${objectKeyOf(item.cardId)}`,
      payload: {
        escalatedSeq: message, cardId: item.cardId, messageEvent: message, reason: "channel_work_idle",
        summary: expect.stringContaining("还没有派活，也没有回复对方"),
      },
    }]);
    expect(resurfaced()[0]!.payload.summary).toContain(":eyes:");
    expect(resurfaced()[0]!.payload.summary).toContain("dispatch_agent_task");
    // 每个请求只提醒一次。
    later(10 * 60_000);
    await channels.tick();
    expect(resurfaced()).toHaveLength(1);
    // Lead 写明理由记了处置：卡结束，升级的那条跟着处置掉。要干活的卡记不用回以前先改选一句（工单 #868）。
    channels.leadRepick(message, { situation: "notice", reason: "Nina 已经在评审了" });
    await channels.leadDisposed(message, { disposition: "no_action", reason: "Nina 已经在评审了" });
    expect(getChannelCard(db, item.cardId)).toMatchObject({ state: "handled" });
    expect(resurfaced()[0]!.disposition).not.toBeNull();
    expect(laneSummary(item.cardId)).toContain("Lead 判断不用回，卡已结束");
  });

  it("does not escalate a card whose work was dispatched", async () => {
    const channels = hub(jev());
    const item = await receive(channels, slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12"));
    await channels.leadDispatch(eventOf(item.cardId), { summary: "review acme/orders#12" });
    await channels.idle();
    later(CHANNEL_WORK_IDLE_MS + 60_000);
    await channels.tick();
    expect(resurfaced()).toEqual([]);
  });

  it("does not raise requests older than the lookback window (no flood on rollout)", async () => {
    const channels = hub(jev());
    await receive(channels, slack.dm("U0ETHAN", "帮忙 review 一下 acme/orders#12"));
    later(CHANNEL_WORK_RESURFACE_LOOKBACK_MS + 60_000);
    await channels.tick();
    expect(resurfaced()).toEqual([]);
  });
});

describe("the card's state words say who ended it and how", () => {
  const card = (patch: Partial<ChannelCard>): ChannelCard => ({
    id: 7, state: "handled", delivery: "card", draft: null, snoozedUntil: null, revokeUntil: null, resolution: null, sent: null, ...patch,
  }) as ChannelCard;
  const at = "2026-12-04T08:00:00.000Z";

  it("tells apart the user, Lead's reaction, Lead acting for the user, a dispatch and a reply", () => {
    expect(cardStateLabel(card({ resolution: { by: "user via web", action: "handled", at, detail: { note: "已经回了" } } })))
      .toBe("用户亲自处理过，卡已结束");
    expect(cardStateLabel(card({ resolution: { by: "lead", action: "handled", at, detail: { note: "回了表情 :eyes:", reactedWith: "eyes" } } })))
      .toBe("Lead 回了表情 :eyes:，卡已结束，没有回复对方");
    expect(cardStateLabel(card({ resolution: { by: "lead for user via turn:t-1", action: "handled", at, detail: { note: "私信了 Nina" } } })))
      .toBe("Lead 照用户的话做完了（私信了 Nina），卡已结束");
    expect(cardStateLabel(card({ resolution: { by: "lead", action: "handled", at, detail: { note: "Nina 在评审了" } } })))
      .toBe("Lead 记成已处理（Nina 在评审了），卡已结束");
    expect(cardStateLabel(card({ state: "open" }), { awaiting: { itemId: 42, runId: 9 } })).toBe("已派活（工单 #42），等结果交回再结束");
    expect(cardStateLabel(card({ state: "open" }), { acknowledged: "eyes" })).toContain("Lead 只回了表情 :eyes:（已知会）");
    expect(cardStateLabel(card({ state: "replied", resolution: { by: "lead", action: "send_message", at } }))).toBe("Lead 已回复对方");
    expect(cardStateLabel(card({ state: "replied", resolution: { by: "user", action: "send_draft", at } }))).toBe("用户已回复");
    expect(cardStateLabel(card({ state: "replied", resolution: { by: "user", action: "send_draft", at } }), { dispatched: [42] }))
      .toBe("用户已回复；派过活（工单 #42）");
  });
});
