// 工单 #861：Thor 在 thread 里 @ 了用户说「意见都逐条回复了，前 3 个 PR 可以 approve 了」，结尾写「需要你：@Cai @Amos」。
// 授权表定的是要干活，shadow（Lead 的分身）只看了结尾，记成不用回，卡直接关了，主会话和用户都没看到。
// 决策边界（hub 的 leadDisposed，shadowCloseRefusal）：
//   - 授权表定为要干活（work）的卡，shadow 记 no_action 或 handled 时被拒绝，卡留着，交给主会话；
//   - 入站判断按 Slack 用户 ID 认出正文 @ 了用户本人（inbound.mentionsOwner），这样的卡 shadow 也关不掉；
//   - 纯知会、没 @ 用户、授权表也不是要干活的卡，shadow 照旧可以关；主会话照旧自己判断。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel。人名和话都是编的。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { getChannelCard, listEvents, openDb, type Db } from "@pi-lead-child/store";
import {
  CHANNEL_UNNOTICED_REMIND_MS, ChannelActionError, ChannelHub, ChannelRegistry, createSlackChannelAdapter, shadowCloseRefusal,
  slackMentionsUser, type ChannelHubOptions,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let clock: Date;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-shadow-guard-"), "plc.db"));
  // 2026-12-23 是周三，上午：在工作时间里。
  clock = new Date(2026, 11, 23, 10, 0);
  slack = new FakeSlack({
    now: () => clock,
    users: { U0THOR: { name: "Thor" }, U0CAI: { name: "Cai" }, U0AMOS: { name: "Amos" }, U0NINA: { name: "Nina" } },
  });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const APPROVE = "Comments are answered on each PR, the first 3 PRs can be approved now. Needs you: <@U0CAI> <@U0AMOS>";
const NOTICE = "FYI, the staging deploy for PROJ-123 is done.";

function setup(answers: NonNullable<NonNullable<Parameters<typeof scriptedSmartModel>[0]>["answers"]>, options: Partial<ChannelHubOptions> = {}): ChannelHub {
  const model = scriptedSmartModel({ answers });
  const dispatcher = new FakeAgentTaskDispatcher(db, {});
  const hub = new ChannelHub({
    db, registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential }, now: () => clock, smartModel: () => model,
    classifyTimeoutMs: 60_000, audit: { rate: 0 }, push: () => {},
    lead: { dispatcher, available: () => true, taken: () => false },
    ...options,
  });
  dispatcher.hub = hub;
  hubs.push(hub);
  return hub;
}

async function receive(hub: ChannelHub, delivery: Parameters<ChannelHub["receive"]>[1]) {
  const item = (await hub.receive("slack", delivery)).items[0]!;
  await hub.idle();
  return getChannelCard(db, cardIdOf(db, item)!)!;
}

const messageEventsOf = (cardId: number) => listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId);

async function refusal(run: () => Promise<unknown>): Promise<ChannelActionError> {
  const error = await run().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChannelActionError);
  return error as ChannelActionError;
}

describe("the shadow cannot close a card the authority table sent to work", () => {
  it("refuses no_action and handled, keeps the card open, and leaves no disposition", async () => {
    const hub = setup({ ask_kind: "approve", needs_reply: 0.9, needs_user_now: 0.05 });
    const card = await receive(hub, slack.dm("U0THOR", "The first 3 PRs can be approved now, please take a look."));
    const event = messageEventsOf(card.id).at(-1)!;
    expect(event.payload.ceiling).toMatchObject({ authority: "work" });

    for (const disposition of ["no_action", "handled"] as const) {
      const error = await refusal(() => hub.leadDisposed(event.seq, { disposition, reason: "点名的不是用户", via: "shadow" }));
      expect(error.code).toBe("invalid_action");
      expect(error.message).toContain("授权表定的是要干活");
      expect(error.message).toContain("finish_shadow 的 escalate");
    }
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open" });
    expect(listEvents(db, { kind: MESSAGE_EVENT_KIND }).find((row) => row.seq === event.seq)?.disposition ?? null).toBeNull();
    // 请求还在等决定：主会话拿到的还是这一件。
    expect(hub.pendingLeadRequest(card.id)).toMatchObject({ forSeq: event.payload.forSeq });
  });

  it("still lets the shadow leave a draft for the user (told_user), and the main session decide on its own", async () => {
    const hub = setup({ ask_kind: "approve", needs_reply: 0.9, needs_user_now: 0.05 });
    const card = await receive(hub, slack.dm("U0THOR", "The first 3 PRs can be approved now, please take a look."));
    const event = messageEventsOf(card.id).at(-1)!;
    await hub.leadDisposed(event.seq, { disposition: "told_user", reason: "要用户看", draft: "Thanks, I'll review them today.", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open", draft: { text: "Thanks, I'll review them today." } });
    // 主会话（不带 via）的判断照旧：它看得到和用户聊过的内容。要干活的卡记不用回以前先改选一句、写理由（工单 #868）。
    hub.leadRepick(event.seq, { situation: "notice", reason: "用户刚说过这几个 PR 交给 Cai" });
    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "用户刚说过这几个 PR 交给 Cai" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });
});

describe("a message that @-mentions the user by Slack user ID", () => {
  it("marks the message event and the shadow cannot record no_action, even when the end names other people", async () => {
    const hub = setup({ ask_kind: "approve", needs_reply: 0.9, needs_user_now: 0.05 });
    const root = slack.chatter("U0THOR", "PR batch for the release", "C0PROJ");
    const card = await receive(hub, slack.mention("U0THOR", APPROVE, { thread: slack.messageOf(root).ts }));
    const event = messageEventsOf(card.id).at(-1)!;
    expect(event.payload.inbound).toMatchObject({ mentionsOwner: true });

    const error = await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "需要的是 Cai 和 Amos", via: "shadow" }));
    expect(error.message).toContain("正文 @ 了用户本人");
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open" });
  });

  it("does not mark a message that only mentions other people", async () => {
    const hub = setup({ ask_kind: "approve", needs_reply: 0.9, needs_user_now: 0.05 });
    const card = await receive(hub, slack.dm("U0THOR", "Needs you: <@U0CAI> <@U0AMOS>"));
    const event = messageEventsOf(card.id).at(-1)!;
    expect((event.payload.inbound as { mentionsOwner?: unknown }).mentionsOwner).toBeUndefined();
  });

  it("refuses on the mention alone, whatever the authority table said", () => {
    const event = (authority: string, mentionsOwner?: boolean) => ({
      kind: MESSAGE_EVENT_KIND,
      payload: { ceiling: { authority }, inbound: { intent: "other", ...(mentionsOwner ? { mentionsOwner } : {}) } },
    });
    expect(shadowCloseRefusal(event("remind", true))).toContain("正文 @ 了用户本人");
    expect(shadowCloseRefusal(event("tell", true))).toContain("正文 @ 了用户本人");
    // 「问你」（ask）是没认出意图时的缺省，不拦：@ 了用户的才拦（daemon 的 shadow-conversations 测试里那条私信就是 ask）。
    expect(shadowCloseRefusal(event("ask", true))).toContain("正文 @ 了用户本人");
    expect(shadowCloseRefusal(event("ask"))).toBeNull();
    expect(shadowCloseRefusal(event("remind"))).toBeNull();
    expect(shadowCloseRefusal(event("tell"))).toBeNull();
  });

  it("reads the user ID from Slack's mention markup, not from names", () => {
    expect(slackMentionsUser("<@U0SELF> please approve", "U0SELF")).toBe(true);
    expect(slackMentionsUser("ping <@U0SELF|alice> when ready", "U0SELF")).toBe(true);
    expect(slackMentionsUser("Needs you: <@U0CAI> <@U0AMOS>", "U0SELF")).toBe(false);
    expect(slackMentionsUser("@alice please approve", "U0SELF")).toBe(false);
    expect(slackMentionsUser("<@U0SELF2> hi", "U0SELF")).toBe(false);
    expect(slackMentionsUser("<@U0SELF> hi", null)).toBe(false);
  });
});

describe("a plain notice the user was not asked about", () => {
  // CI 回放（PR #165，shadow-conversations-daemon）：同事私信两张截图加一句「我被加入黑名单了」，意图没认出，授权表缺省是 ask。
  // shadow 看完说已经在处理、记 no_action，卡要能关；只有 work 和 @ 用户才拦。
  it("lets the shadow close a DM whose intent was not recognised (authority ask) and that does not mention the user", async () => {
    const hub = setup({ ask_kind: "other", needs_reply: 0.9, needs_user_now: 0.05 });
    const card = await receive(hub, slack.dm("U0NINA", "我被加入黑名单了"));
    const event = messageEventsOf(card.id).at(-1)!;
    expect(event.payload.ceiling).toMatchObject({ authority: "ask" });
    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "看过截图，对方已经在处理", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });

  it("the shadow can still close it with no_action", async () => {
    const hub = setup({ ask_kind: "other", needs_reply: 0.05 }, { unnoticedRemind: { workHours: null } });
    const card = await receive(hub, slack.dm("U0NINA", NOTICE));
    expect(card).toMatchObject({ state: "open", delivery: "card" });
    // 没提醒过用户的卡等满阈值交给 Lead（工单 #739）：授权表的结论是提醒，不是要干活。
    clock = new Date(clock.getTime() + CHANNEL_UNNOTICED_REMIND_MS + 60_000);
    await hub.tick();
    await hub.idle();
    const event = messageEventsOf(card.id).at(-1)!;
    expect(event.payload.ceiling).toMatchObject({ authority: "remind" });
    expect((event.payload.inbound as { mentionsOwner?: unknown }).mentionsOwner).toBeUndefined();

    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "部署完成的知会，不用回", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });
});
