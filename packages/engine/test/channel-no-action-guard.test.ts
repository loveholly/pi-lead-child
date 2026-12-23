// 工单 #868：同事私信同步一个 PR 的进展（那个 PR 用户前几天让助手评审、批准过），收件判断和交接说明都说要处理，
// shadow（Lead 的分身）看不到和用户聊过的内容，只看到「没有请求」，记成不用回，卡关了，用户没看到。
// 决策边界（hub 的 leadDisposed → noActionRefusal、mustHandleReason；context-pack 的 trackedObjects）：
//   - 授权表定为要干活、或者交接说明那一句要回对方的卡，主会话和 shadow 记 no_action 都被拒绝，
//     先用 repick_situation 改选到不用回的一句、写理由，才能记；改到的一句还要回时照样拒绝。
//   - 消息提到了用户在跟的 PR（账本里有用户的操作、用户本人说过）：上下文包里写着，shadow 记 no_action 被拒绝（改选也不行），
//     记 handled（回 ✅）可以；主会话按上一条处理。
//   - 兜底的一句（上面都不像的）、只告诉你的、多半不用回的，照旧可以记 no_action（#861 返工时修好的私信批次）。
//   - 交接说明的缺省里有「同事同步进展」：回 ✅，跟踪相关的 PR 或工单。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel。人名、仓库和话都是编的。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  CHANNEL_HANDBOOK_DEFAULTS, MESSAGE_EVENT_KIND, OWNER_ACTION_PERFORMED_KIND, handbookModePhrase,
} from "@pi-lead-child/protocol";
import { appendEvent, getChannelCard, listEvents, openDb, type Db, type EventRecord } from "@pi-lead-child/store";
import {
  ChannelActionError, ChannelHub, ChannelRegistry, createSlackChannelAdapter, mustHandleReason, noActionRefusal, type ChannelHubOptions,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let clock: Date;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-no-action-guard-"), "plc.db"));
  // 2026-12-23 是周三，上午：在工作时间里。
  clock = new Date(2026, 11, 23, 10, 0);
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" }, U0NINA: { name: "Nina" } } });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

type Answers = NonNullable<NonNullable<Parameters<typeof scriptedSmartModel>[0]>["answers"]>;

// PR 写成 owner/repo#n。
const pullRequestOf = (text: string) => {
  const match = /\b([a-z][\w-]*)\/([\w.-]+)#(\d+)\b/u.exec(text);
  return match ? { owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
};

function setup(answers: Answers, options: Partial<ChannelHubOptions> = {}): ChannelHub {
  const model = scriptedSmartModel({ answers });
  const dispatcher = new FakeAgentTaskDispatcher(db, {});
  const hub = new ChannelHub({
    db, registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential }, now: () => clock, smartModel: () => model,
    classifyTimeoutMs: 60_000, audit: { rate: 0 }, push: () => {}, pullRequestOf,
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

const messageEventOf = (cardId: number): EventRecord =>
  listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((event) => event.payload.cardId === cardId).at(-1)!;
const dispositionOf = (seq: number) => listEvents(db, { kind: MESSAGE_EVENT_KIND }).find((row) => row.seq === seq)?.disposition ?? null;

async function refusal(run: () => Promise<unknown>): Promise<ChannelActionError> {
  const error = await run().then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ChannelActionError);
  return error as ChannelActionError;
}

// 用户前几天让子 agent 评审过 acme/admin#4410（账本里的主人操作），自己也在 Slack 里说过它。
function ownerFollows(ref: string, when: Date): void {
  db.transaction(() => appendEvent(db, {
    source: "system", kind: OWNER_ACTION_PERFORMED_KIND, entityKey: "run:91", level: "record", occurredAt: when.toISOString(),
    payload: {
      action: "connection.agent_write", label: "A sub-agent writes to an external service for you",
      summary: `A sub-agent did this for you: Submitted a review (APPROVE) on ${ref}`,
      target: { key: "run:91", label: "Run #91", ticketId: null },
      detail: { connection: "code-host", tool: "review_write", target: ref },
      credential: { bindingId: 0, kind: "admin", name: "test", origin: "local" },
      source: { client: "test", deviceName: "test", loopback: true, fromThisMachine: true },
      delivery: "record", notificationId: null, undo: {},
    },
  }))();
}

describe("a card the intake says to handle cannot be closed as no_action without a repick", () => {
  it("refuses the main session on a work card, allows it after a repick with a reason, and refuses a repick to another work sentence", async () => {
    const hub = setup({ ask_kind: "code_review", needs_reply: 0.95 });
    const card = await receive(hub, slack.dm("U0ETHAN", "Could you review acme/orders#12 when you have time?"));
    const event = messageEventOf(card.id);
    expect(event.payload.ceiling).toMatchObject({ authority: "work", situation: { id: "work_review" } });

    const error = await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "看着不急" }));
    expect(error.code).toBe("invalid_action");
    expect(error.message).toContain("授权表定的是要干活");
    expect(error.message).toContain("repick_situation");
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open" });
    expect(dispositionOf(event.seq)).toBeNull();

    // 改到另一句还要处理的：照样拒绝。
    hub.leadRepick(event.seq, { situation: "work_fix", reason: "其实是请用户修问题" });
    expect((await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "看着不急" }))).message).toContain("改选以后");
    // 改到不用回的一句、写了理由：可以记，卡结束。
    hub.leadRepick(event.seq, { situation: "notice", reason: "用户刚说这个 PR 交给 Nina" });
    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "用户刚说这个 PR 交给 Nina" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
    expect(dispositionOf(event.seq)).toBe("no_action");
  });

  it("refuses the shadow on a sentence that replies (not work), and lets it close the card with ✅ instead", async () => {
    const hub = setup({ situation: "sync_progress", needs_reply: 0.9 });
    const delivery = slack.dm("U0ETHAN", "Quick sync: the chart fix is merged, I will bump the app after the release.");
    const card = await receive(hub, delivery);
    const event = messageEventOf(card.id);
    // 「同事同步进展」没有派活的能力：不是要干活，shadow 能记 handled；做法是放手（回 ✅），所以要回对方。
    expect(event.payload.ceiling).toMatchObject({ authority: "ask", situation: { id: "sync_progress" }, final: "auto" });
    const error = await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "只是同步进展", via: "shadow" }));
    expect(error.message).toContain("同事同步进展");
    expect(error.message).toContain("finish_shadow 的 escalate");
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open" });

    await hub.leadDisposed(event.seq, { disposition: "handled", reason: "Ethan 同步了图表修复已合并，发版后升级", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
    expect(slack.messageOf(delivery).reactions).toEqual([{ name: "white_check_mark", users: [slack.credential.account] }]);
  });

  it("still lets the shadow close a message that landed on the fallback sentence, a notice, or one that needs no reply", async () => {
    for (const answers of [
      { ask_kind: "other", needs_reply: 0.9 }, { situation: "notice", needs_reply: 0.9 }, { situation: "discuss_design", needs_reply: 0.9 },
    ] as Answers[]) {
      const hub = setup(answers);
      const card = await receive(hub, slack.dm("U0NINA", `I'm blocked by the risk check, already on it (${JSON.stringify(answers)})`));
      const event = messageEventOf(card.id);
      // discuss_design 是「做好给你看」、有能力：授权表定为要干活，shadow 本来就关不掉（#861）。这里只看另外两种。
      if ((event.payload.ceiling as { authority?: string }).authority === "work") continue;
      await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "对方说已经在处理", via: "shadow" });
      expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
    }
  });
});

describe("a colleague syncs progress on a PR the user follows (card 1473 shape)", () => {
  it("puts the followed PR into the context pack, refuses no_action from the shadow even after a repick, and allows ✅", async () => {
    // 两天前：子 agent 替用户评审并批准了 acme/admin#4410；用户本人在另一个私信里提过它。
    ownerFollows("acme/admin#4410", new Date(2026, 11, 21, 15, 0));
    const hub = setup({ ask_kind: "other", needs_reply: 0.9 });
    await receive(hub, slack.dm("U0NINA", "Could you take a look at acme/admin#4410 too?"));
    await hub.receive("slack", slack.selfReply("D0NINA", "acme/admin#4410 looks good to me, approved."));
    await hub.idle();
    const sync = "Progress: acme/charts#88 is merged and 2.4.1 is out. Next I will bump it in acme/admin#4410 and verify on staging.";
    const card = await receive(hub, slack.dm("U0ETHAN", sync));
    const event = messageEventOf(card.id);
    // 落到兜底的一句：没有授权表的「要干活」，#861 的守卫拦不住它。
    expect(event.payload.ceiling).toMatchObject({ situation: { id: "other" } });
    const tracked = (event.payload.context as { tracked?: unknown[] }).tracked;
    expect(tracked).toEqual([{ kind: "pull_request", ref: "acme/admin#4410", why: ["acted", "said"], at: expect.any(String) }]);

    const error = await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "只是同步进展，没有请求", via: "shadow" }));
    expect(error.message).toContain("acme/admin#4410");
    expect(error.message).toContain("handled");
    expect(dispositionOf(event.seq)).toBeNull();
    // shadow 改选到「只是通知我一声的」也不行。
    hub.leadRepick(event.seq, { situation: "notice", reason: "只是同步进展" });
    await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "只是同步进展", via: "shadow" }));
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "open" });

    await hub.leadDisposed(event.seq, { disposition: "handled", reason: "Ethan 同步：charts#88 已合并，接着升级 admin#4410", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });

  it("lets the main session close it only after a repick with a reason", async () => {
    ownerFollows("acme/admin#4410", new Date(2026, 11, 22, 9, 0));
    const hub = setup({ ask_kind: "other", needs_reply: 0.9 });
    const card = await receive(hub, slack.dm("U0ETHAN", "FYI acme/admin#4410 got one more commit for the lint fix."));
    const event = messageEventOf(card.id);
    expect((await refusal(() => hub.leadDisposed(event.seq, { disposition: "no_action", reason: "小改动" }))).message).toContain("repick_situation");
    hub.leadRepick(event.seq, { situation: "notice", reason: "用户说 lint 的小改动不用回" });
    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "用户说 lint 的小改动不用回" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });

  it("does not count a PR the user has not touched, or one older than the window", async () => {
    ownerFollows("acme/admin#4410", new Date(2026, 11, 10, 9, 0));
    const hub = setup({ ask_kind: "other", needs_reply: 0.9 });
    const card = await receive(hub, slack.dm("U0ETHAN", "acme/admin#4410 and acme/other#7 are merged."));
    const event = messageEventOf(card.id);
    expect((event.payload.context as { tracked?: unknown }).tracked).toBeUndefined();
    await hub.leadDisposed(event.seq, { disposition: "no_action", reason: "只是说一声", via: "shadow" });
    expect(getChannelCard(db, card.id)).toMatchObject({ state: "handled" });
  });
});

describe("the decision boundary (pure)", () => {
  const handbook = CHANNEL_HANDBOOK_DEFAULTS;
  const of = (id: string) => ({ id, text: handbook.situations.find((situation) => situation.id === id)!.text });
  it("says which sentences mean a reply is due", () => {
    const base = { authority: "ask", intent: null, needsReply: 0.9 };
    expect(mustHandleReason({ ...base, authority: "work", situation: of("notice"), final: "tell" }, handbook)).toContain("要干活");
    expect(mustHandleReason({ ...base, intent: "approve", situation: null, final: null }, handbook)).toContain("要干活");
    expect(mustHandleReason({ ...base, situation: of("sync_progress"), final: "auto" }, handbook)).toContain("同事同步进展");
    expect(mustHandleReason({ ...base, situation: of("work_build"), final: "hand" }, handbook)).toContain("交给你");
    expect(mustHandleReason({ ...base, situation: of("other"), final: "auto" }, handbook)).toBeNull();
    expect(mustHandleReason({ ...base, situation: of("notice"), final: "tell" }, handbook)).toBeNull();
    expect(mustHandleReason({ ...base, situation: of("closing"), final: "auto" }, handbook)).toBeNull();
    expect(mustHandleReason({ ...base, situation: of("sync_progress"), final: "auto", needsReply: 0.1 }, handbook)).toBeNull();
  });

  it("only guards no_action on message events", () => {
    expect(noActionRefusal({ kind: "ticket.finished", payload: {} }, { repicked: null, handbook })).toBeNull();
    const payload = { inbound: { intent: null, needsReply: 0.9 }, ceiling: { authority: "ask", situation: of("other"), final: "auto" } };
    expect(noActionRefusal({ kind: MESSAGE_EVENT_KIND, payload }, { repicked: null, handbook, via: "shadow" })).toBeNull();
  });
});

describe("the default handbook has a sentence for a colleague syncing progress", () => {
  it("replies with ✅ and follows the PRs or tickets, without dispatching work", () => {
    const situation = CHANNEL_HANDBOOK_DEFAULTS.situations.find((item) => item.id === "sync_progress")!;
    expect(situation).toMatchObject({ text: "同事同步进展", mode: "auto", abilities: [] });
    expect(handbookModePhrase(situation, "auto", "zh")).toBe("回个 ✅，跟踪相关的 PR 或工单");
    // 不塞进「只是通知我一声的」：排在它前面，收件判断能分开选。
    const ids = CHANNEL_HANDBOOK_DEFAULTS.situations.map((item) => item.id);
    expect(ids.indexOf("sync_progress")).toBeLessThan(ids.indexOf("notice"));
  });
});
