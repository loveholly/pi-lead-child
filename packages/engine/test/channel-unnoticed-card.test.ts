// 工单 #739：同事私信开了一张不推送、只放进会话卡的卡（quietSkip），之后 47 轮对话把它淹没了 4 个多小时。Lead 每一轮的当前局面
// 都写着「在会话卡里等用户处理」，所以一直没提醒用户；分身对后来的消息记了 told_user，也只在卡上放了草稿。用户根本不知道有这张卡。
// 决策边界：
//   - 当前局面分清两种 open 卡：推送过、或者 Lead 在主会话里说过的；没提醒过用户的（明写「没提醒过用户」和等了多久）；
//   - 账本记下提醒过用户没有：推送成功、主会话的 told_user 记一笔；分身的 told_user 不算；
//   - 没提醒过用户的卡等满阈值（缺省 30 分钟，只算工作时间）交给 Lead 一次，同一条消息不重复交，对方又来新消息时重新计时；
//   - 消息已经交给过 Lead（分身记了 told_user）的，用时限升级的格式再交一次，指着那条消息事件。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、Lead 照 daemon 那样接上。人名和话都是编的。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { EVENT_ESCALATED_KIND, getChannelCard, listEvents, openDb, type Db } from "@pi-lead-child/store";
import {
  CHANNEL_UNNOTICED_LOOKBACK_MS, CHANNEL_UNNOTICED_REMIND_MS, cardStateLabel, ChannelHub, ChannelRegistry, createSlackChannelAdapter,
  waitedText, workingMsBetween, type ChannelHubOptions,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let clock: Date;
let pushes: Array<{ cardId: number }>;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-unnoticed-"), "plc.db"));
  // 2026-12-16 是周三。用本机时区的时刻：工作时间按本机时区算，测试在哪个时区跑都一样。
  clock = new Date(2026, 11, 16, 11, 49);
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" }, U0NINA: { name: "Nina" } } });
  pushes = [];
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const NOTICE = "FYI, the staging deploy for PROJ-123 is done.";
const NOTICE_2 = "Also, the retro moved to Thursday afternoon.";
const QUESTION = "Could you check why the nightly build failed?";
const needsReply = (state: string) => ((state.split("\n\n")[0] ?? "").includes("Could you") ? 0.9 : 0.05);

function setup(options: Partial<ChannelHubOptions> = {}): ChannelHub {
  const model = scriptedSmartModel({ answers: { ask_kind: "other", needs_reply: needsReply } });
  const dispatcher = new FakeAgentTaskDispatcher(db, {});
  const hub = new ChannelHub({
    db, registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential }, now: () => clock, smartModel: () => model,
    classifyTimeoutMs: 60_000, audit: { rate: 0 }, push: (notice) => pushes.push(notice),
    lead: { dispatcher, available: () => true, taken: () => false },
    ...options,
  });
  dispatcher.hub = hub;
  hubs.push(hub);
  return hub;
}

async function receive(hub: ChannelHub, from: string, text: string) {
  const item = (await hub.receive("slack", slack.dm(from, text))).items[0]!;
  await hub.idle();
  const card = getChannelCard(db, cardIdOf(db, item)!)!;
  return { ...item, card };
}

const later = (ms: number) => { clock = new Date(clock.getTime() + ms); };
async function tick(hub: ChannelHub) {
  await hub.tick();
  await hub.idle();
}
const messageEventsOf = (cardId: number) => listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId);
const escalatedOf = (cardId: number) => listEvents(db, { kind: EVENT_ESCALATED_KIND })
  .filter((event) => event.payload.cardId === cardId && event.payload.reason === "channel_card_unnoticed");
const laneLine = (hub: ChannelHub, objectKey: string) => hub.laneLines([objectKey]).get(objectKey) ?? "";

describe("a quiet card the user was never told about", () => {
  it("says so in Lead's situation through many turns, and goes to Lead once at the threshold", async () => {
    const hub = setup();
    const quiet = await receive(hub, "U0ETHAN", NOTICE);
    expect(quiet.card).toMatchObject({ state: "open", delivery: "card" });
    expect(pushes).toEqual([]);
    expect(messageEventsOf(quiet.card.id)).toEqual([]);

    // 很多轮对话：每一轮 Lead 的当前局面都写着没提醒过用户，和到现在等了多久。到阈值以前不交给 Lead。
    for (let turn = 1; turn <= 5; turn += 1) {
      later(5 * 60_000);
      await tick(hub);
      const line = laneLine(hub, quiet.objectKey);
      expect(line).toContain("没提醒过用户");
      expect(line).toContain("11:49 起在等");
      expect(line).toContain(`已经等了 ${turn * 5} 分钟`);
      expect(line).not.toContain("等用户处理");
      expect(messageEventsOf(quiet.card.id)).toEqual([]);
    }
    // 存下来的道的摘要只写从几点起，不写会过时的「等了多久」。
    expect(hub.laneLines([]).get(quiet.objectKey)).toContain("没提醒过用户");

    // 到 30 分钟：交给 Lead 一次（tell 级的消息事件，Lead 用平常的工具处理）。
    later(5 * 60_000);
    await tick(hub);
    const handed = messageEventsOf(quiet.card.id);
    expect(handed).toHaveLength(1);
    expect(handed[0]).toMatchObject({ level: "tell", payload: { forSeq: quiet.seq, cardId: quiet.card.id, ceiling: { authority: "remind" } } });
    expect(String(handed[0]!.payload.summary)).toContain("没提醒过用户");
    expect(String(handed[0]!.payload.summary)).toContain("等了 30 分钟");
    expect(String(handed[0]!.payload.summary)).toContain("notify_user");
    expect(pushes).toEqual([]);

    // 再过很多轮，Lead 没处理：同一条消息不再交。局面照旧写没提醒过用户。
    for (let turn = 0; turn < 42; turn += 1) {
      later(5 * 60_000);
      await tick(hub);
    }
    expect(messageEventsOf(quiet.card.id)).toHaveLength(1);
    expect(escalatedOf(quiet.card.id)).toEqual([]);
    expect(laneLine(hub, quiet.objectKey)).toContain("没提醒过用户");

    // Lead 在主会话里告诉了用户（told_user）：算提醒过，措辞换成等用户处理。
    await hub.leadDisposed(handed[0]!.seq, { disposition: "told_user", reason: "在会话里告诉了用户", draft: "Thanks, noted." });
    const told = laneLine(hub, quiet.objectKey);
    expect(told).toContain("等用户处理");
    expect(told).toContain("Lead 在主会话里说过");
    expect(told).not.toContain("没提醒过用户");
  });

  it("restarts the clock when the other side sends a new message, and hands the card over again", async () => {
    const hub = setup();
    const quiet = await receive(hub, "U0ETHAN", NOTICE);
    later(CHANNEL_UNNOTICED_REMIND_MS + 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toHaveLength(1);
    await hub.leadDisposed(messageEventsOf(quiet.card.id)[0]!.seq, { disposition: "told_user", reason: "说过了", draft: "OK" });
    expect(laneLine(hub, quiet.objectKey)).not.toContain("没提醒过用户");

    // 对方又来一条，并进同一张卡：又是没提醒过，从新消息算起。
    later(60_000);
    const second = await receive(hub, "U0ETHAN", NOTICE_2);
    expect(second.card.id).toBe(quiet.card.id);
    expect(laneLine(hub, quiet.objectKey)).toContain("没提醒过用户");
    later(CHANNEL_UNNOTICED_REMIND_MS - 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toHaveLength(1);
    later(2 * 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id).map((event) => event.payload.forSeq)).toEqual([quiet.seq, second.seq]);
  });

  it("counts working hours only: a card from Friday evening goes to Lead on Monday morning", async () => {
    clock = new Date(2026, 11, 18, 18, 50);
    const hub = setup();
    const quiet = await receive(hub, "U0ETHAN", NOTICE);
    later(60 * 60_000); // 周五 19:50：只算了 10 分钟。
    await tick(hub);
    clock = new Date(2026, 11, 21, 9, 15); // 周一 9:15：10 + 15 分钟。
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toEqual([]);
    clock = new Date(2026, 11, 21, 9, 21); // 周一 9:21：31 分钟。
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toHaveLength(1);
  });

  it("uses the configured threshold and all hours when working hours are off", async () => {
    clock = new Date(2026, 11, 19, 23, 0); // 周六深夜。
    const hub = setup({ unnoticedRemind: { afterMs: 5 * 60_000, workHours: null } });
    const quiet = await receive(hub, "U0ETHAN", NOTICE);
    later(4 * 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toEqual([]);
    later(2 * 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toHaveLength(1);
  });

  it("does not raise cards older than the lookback window (no flood on rollout)", async () => {
    const hub = setup({ unnoticedRemind: { workHours: null } });
    const quiet = await receive(hub, "U0ETHAN", NOTICE);
    later(CHANNEL_UNNOTICED_LOOKBACK_MS + 60_000);
    await tick(hub);
    expect(messageEventsOf(quiet.card.id)).toEqual([]);
    expect(laneLine(hub, quiet.objectKey)).toContain("没提醒过用户");
  });
});

describe("cards that did reach the user", () => {
  it("words a pushed card differently and never hands it over again", async () => {
    const hub = setup();
    const asked = await receive(hub, "U0NINA", QUESTION);
    const event = messageEventsOf(asked.card.id).at(-1)!;
    // Lead 还没定：卡没提醒过用户，但 Lead 手上有它，不再交。
    expect(laneLine(hub, asked.objectKey)).toContain("没提醒过用户");
    hub.leadNotify(event.seq, { note: "Nina 问夜间构建为什么失败", draft: "I will take a look." });
    expect(pushes).toEqual([expect.objectContaining({ cardId: asked.card.id })]);
    const line = laneLine(hub, asked.objectKey);
    expect(line).toContain("等用户处理");
    expect(line).toContain("推送过");
    expect(line).not.toContain("没提醒过用户");
    later(CHANNEL_UNNOTICED_REMIND_MS * 4);
    await tick(hub);
    expect(messageEventsOf(asked.card.id)).toHaveLength(1);
    expect(escalatedOf(asked.card.id)).toEqual([]);
  });

  it("does not count the shadow's told_user: the card goes back to Lead at the threshold, pointing at the message event", async () => {
    const hub = setup();
    const asked = await receive(hub, "U0NINA", QUESTION);
    const event = messageEventsOf(asked.card.id).at(-1)!;
    // 分身记 told_user：只在卡上放草稿，会话里没有一句话。
    await hub.leadDisposed(event.seq, { disposition: "told_user", reason: "卡留给用户", draft: "Let me check.", via: "shadow" });
    expect(getChannelCard(db, asked.card.id)).toMatchObject({ state: "open", draft: { text: "Let me check." } });
    expect(laneLine(hub, asked.objectKey)).toContain("没提醒过用户");
    expect(listEvents(db, { kind: MESSAGE_EVENT_KIND }).find((row) => row.seq === event.seq)?.dispositionDetail).toMatchObject({ via: "shadow" });

    later(CHANNEL_UNNOTICED_REMIND_MS + 60_000);
    await tick(hub);
    expect(messageEventsOf(asked.card.id)).toHaveLength(1);
    const escalated = escalatedOf(asked.card.id);
    expect(escalated).toMatchObject([{
      level: "tell", payload: { escalatedSeq: event.seq, messageEvent: event.seq, cardId: asked.card.id, reason: "channel_card_unnoticed" },
    }]);
    expect(String(escalated[0]!.payload.summary)).toContain("没提醒过用户");
    // 只交一次。
    later(CHANNEL_UNNOTICED_REMIND_MS);
    await tick(hub);
    expect(escalatedOf(asked.card.id)).toHaveLength(1);
    // 主会话照提醒告诉了用户：算提醒过。
    await hub.leadDisposed(event.seq, { disposition: "told_user", reason: "在会话里说了", draft: "Let me check." });
    expect(laneLine(hub, asked.objectKey)).toContain("Lead 在主会话里说过");
  });
});

describe("the card state words", () => {
  it("separate a card the user was never told about from one that was pushed", () => {
    const card = {
      id: 7, laneId: 1, source: "slack", objectKey: "slack:D0ETHAN:main", version: 1, state: "open", delivery: "card",
      firstSeq: 1, lastSeq: 1, messageCount: 1, sender: { id: "U0ETHAN", name: "Ethan", trust: "colleague" }, excerpt: "",
      replyTarget: {}, draft: null, gate: null, sent: null, snoozedUntil: null, revokeUntil: null, resolvedAt: null, resolution: null,
      createdAt: "2026-12-16T03:49:00.000Z", updatedAt: "2026-12-16T03:49:00.000Z",
    } as const;
    const unnoticed = cardStateLabel({ ...card }, { notice: { notified: false, since: "11:49", waitedMs: (4 * 60 + 5) * 60_000 } });
    expect(unnoticed).toBe("放在会话卡里，没提醒过用户（没推送，Lead 也没在主会话里说过），11:49 起在等，已经等了 4 小时 5 分钟");
    expect(cardStateLabel({ ...card }, { notice: { notified: true, via: "push" } })).toBe("在会话卡里等用户处理（推送过）");
    expect(cardStateLabel({ ...card }, { notice: { notified: true, via: "lead_told" } })).toBe("在会话卡里等用户处理（Lead 在主会话里说过）");
    // 没给提醒的事实时照旧。
    expect(cardStateLabel({ ...card })).toBe("在会话卡里等用户处理");
  });
});

describe("working time", () => {
  it("adds up only the overlap with the working hours, day by day in local time", () => {
    const hours = { days: [1, 2, 3, 4, 5], start: 9 * 60, end: 19 * 60 };
    const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime();
    expect(workingMsBetween(at(16, 10), at(16, 10, 30), hours)).toBe(30 * 60_000);
    expect(workingMsBetween(at(16, 8), at(16, 9, 10), hours)).toBe(10 * 60_000);
    expect(workingMsBetween(at(18, 18, 50), at(21, 9, 20), hours)).toBe(30 * 60_000);
    expect(workingMsBetween(at(19, 10), at(20, 18), hours)).toBe(0);
    expect(workingMsBetween(at(16, 10), at(16, 9), hours)).toBe(0);
    expect(workingMsBetween(at(19, 10), at(19, 11), null)).toBe(60 * 60_000);
    expect(waitedText(30_000)).toBe("不到 1 分钟");
    expect(waitedText(30 * 60_000)).toBe("30 分钟");
    expect(waitedText(26 * 60 * 60_000)).toBe("1 天 2 小时");
  });
});
