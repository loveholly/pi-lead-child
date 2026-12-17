// 外部消息的上下文包（unified-message-events spec D5，工单 04）：外部消息事件交给 Lead 以前，由代码拼好上下文包，
// Lead 不用先读卡、再读对话。用 10-26 的真实情况回放：
//   1. Ethan 只说「这个 pr 记得再帮我看看」，链接在三天前（10-23）的消息里 → 上下文包里有那个链接，PR 附一行现在的状态；
//   2. 李雷问三个仓库有没有上线，用户 30 分钟内在和 Ivy 的私信里问过同一个仓库 → 上下文包里有这条；
//      两个小时以前、和这件事无关的话不在里面。
// 另外：对话超过上限时，更早的消息换成整理器写的对话摘要；拼的时间到了上限先交给 Lead，标明缺了哪几项；
// 每个上下文包记一条事件，写明多少条、多少字。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、假的派单器、假的状态查询和便宜模型。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { getChannelLane, getOpenChannelCard, listEvents, openDb, saveNote, type Db, type EventRecord } from "@pi-lead-child/store";
import {
  ChannelHub, ChannelRegistry, conversationFiles, createSlackChannelAdapter, fileMarkersIn, type ChannelHubOptions, type SmartModel,
} from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

const CONTEXT_EVENT = "message.context_packed";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let db: Db;
let slack: FakeSlack;
let clock: Date;
let dispatcher: FakeAgentTaskDispatcher;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-context-"), "plc.db"));
  clock = new Date("2026-10-23T06:00:00.000Z");
  slack = new FakeSlack({
    now: () => clock,
    users: {
      U0ETHAN: { name: "Ethan" }, U0LILEI: { name: "李雷" }, U0IVY: { name: "Ivy" }, U0ZHANG: { name: "张三" }, U0LUCAS: { name: "Lucas Chen" },
    },
  });
  dispatcher = new FakeAgentTaskDispatcher(db, { "acme/orders": "/work/orders" });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

// 时间往后走：hub 的时钟和 Slack 消息的时间戳一起走。
function pass(ms: number): void {
  clock = new Date(clock.getTime() + ms);
  slack.later(ms);
}

// 原话里提到 review、pr 的是要 review，问「上线」的是问进度。
const jev = () => scriptedSmartModel({
  answers: {
    ask_kind: (state) => {
      const words = state.split("\n\n")[0]!.toLowerCase();
      return words.includes("review") || words.includes("pr") ? "code_review" : words.includes("上线") ? "progress" : "other";
    },
    target_repo: "acme/orders",
  },
});

// 假的状态查询：PR 附一行现在的状态，仓库附一行已知的情况。
const statuses: Record<string, string> = {
  "pull_request:acme/orders#112": "开着，等你 review（10-25 更新过）",
  "repo:acme/orders": "本地有 checkout（/work/orders）",
};
const objectStatus = async (object: { kind: string; ref: string }) => statuses[`${object.kind}:${object.ref}`] ?? null;

function hub(options: Partial<ChannelHubOptions> & { contextPack?: Record<string, unknown> } = {}, model: SmartModel = jev()): ChannelHub {
  const instance = new ChannelHub({
    db,
    registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential },
    now: () => clock, classifyTimeoutMs: 60_000, smartModel: () => model,
    lookupCandidates: () => [{ repo: "acme/orders", root: "/work/orders", github: { owner: "acme", repo: "orders" } }],
    pullRequestOf: (text) => {
      const match = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/u.exec(text);
      return match ? { owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
    },
    lead: { dispatcher, available: () => true },
    audit: { rate: 0 },
    ...options,
    contextPack: { objectStatus, ...options.contextPack },
  } as ChannelHubOptions);
  dispatcher.hub = instance;
  hubs.push(instance);
  return instance;
}

const messageEvents = () => listEvents(db, { kind: MESSAGE_EVENT_KIND });
const latestMessageEvent = (): EventRecord => messageEvents().at(-1)!;
const contextOf = (event: EventRecord) => event.payload.context as Record<string, any> | null;
const packedEvents = () => listEvents(db, { kind: CONTEXT_EVENT });

async function deliver(channels: ChannelHub, delivery: Parameters<ChannelHub["receive"]>[1]): Promise<void> {
  await channels.receive("slack", delivery);
  await channels.idle();
}

const PR = "https://github.com/acme/orders/pull/112";

describe("Ethan on 10-26: the PR link is three days back (spec D5 item 1, replay 1)", () => {
  it("puts the 10-23 message with the PR link in the context pack, with one line on the PR's status", async () => {
    const channels = hub();
    const first = (await channels.receive("slack", slack.dm("U0ETHAN", `明哥，帮我 review 一下这个 PR：${PR}`))).items[0]!;
    await channels.idle();
    // 10-23 那张卡用户点了「我自己回」（卡结束），又在 Slack 里回了一句。
    const oldCard = cardIdOf(db, first)!;
    await channels.act(oldCard, "reply_myself", { by: "user" });
    await deliver(channels, slack.selfReply("D0ETHAN", "好的，我晚点看"));
    pass(3 * DAY - 4 * HOUR);
    await deliver(channels, slack.dm("U0ETHAN", "明哥，这个 pr 记得再帮我看看"));

    const event = latestMessageEvent();
    expect(event.payload.text).toBe("明哥，这个 pr 记得再帮我看看");
    const context = contextOf(event);
    expect(context).toMatchObject({
      version: 1, external: true, source: "slack", sourceLabel: "Slack",
      sender: { id: "U0ETHAN", name: "Ethan" },
      conversation: {
        key: event.entityKey, label: "Ethan的私信", omitted: 0, summary: null,
        messages: [
          { role: "them", sender: "Ethan", text: `明哥，帮我 review 一下这个 PR：${PR}` },
          { role: "me", text: "好的，我晚点看" },
        ],
      },
      objects: [{ kind: "pull_request", ref: "acme/orders#112", status: "开着，等你 review（10-25 更新过）" }],
      missing: [],
    });
    // 这条消息本身不在自己的上下文包里（它是消息事件的正文）。
    expect(JSON.stringify(context!.conversation.messages)).not.toContain("记得再帮我看看");
    // 这个对话以前的卡（10-23 那张）也在：卡号、发信人、它开头的那条消息、结局。
    expect(context!.history).toEqual([
      expect.objectContaining({ cardId: oldCard, state: "left_to_user", sender: "Ethan", excerpt: expect.stringContaining(PR) }),
    ]);

    // 记一条事件：多少条、多少字，给 token 成本统计用。
    const packed = packedEvents().at(-1)!;
    expect(packed).toMatchObject({
      source: "system", level: "record", entityKey: event.entityKey,
      payload: { messageEvent: event.seq, items: context!.size.items, chars: context!.size.chars, missing: [] },
    });
    expect(context!.size.items).toBeGreaterThanOrEqual(4);
    expect(context!.size.chars).toBeGreaterThan(PR.length);
  });
});

describe("李雷 on 10-26: the answer is in the user's DM with Ivy (spec D5 item 2, replay 2)", () => {
  it("puts the user's message to Ivy from the last 30 minutes about the same repo in the context pack", async () => {
    clock = new Date("2026-10-26T01:00:00.000Z");
    const channels = hub();
    // 两个小时以前，用户在和张三的私信里说了一句和这件事无关的话。
    await deliver(channels, slack.dm("U0ZHANG", "周报发你了"));
    await deliver(channels, slack.selfReply("D0ZHANG", "收到，周会再说"));
    pass(2 * HOUR);
    // Ivy 找用户；用户在和 Ivy 的私信里问 orders 上线了没有。
    await deliver(channels, slack.dm("U0IVY", "今天下午的发布我这边准备好了"));
    const asked = (await channels.receive("slack", slack.selfReply("D0IVY", "orders 今天上线了吗？李雷那边在等"))).items[0]!;
    await channels.idle();
    pass(10 * MINUTE);
    await deliver(channels, slack.dm("U0LILEI", "明哥，orders、billing 和 ledger 三个仓库今天都上线了吗？"));

    const event = latestMessageEvent();
    expect(event.payload.sender).toMatchObject({ name: "李雷" });
    const context = contextOf(event)!;
    expect(context.related).toEqual([
      expect.objectContaining({
        conversation: { key: asked.objectKey, label: "Ivy的私信" }, role: "me", text: "orders 今天上线了吗？李雷那边在等",
        why: expect.arrayContaining(["user_recent", "same_object"]),
      }),
    ]);
    // 两个小时以前、和这件事无关的话不在里面；Ivy 自己的话也不在（不是同一个人，没提到同一个对象）。
    expect(JSON.stringify(context.related)).not.toContain("周会再说");
    expect(JSON.stringify(context.related)).not.toContain("发布我这边准备好了");
    // 提到的仓库附一行状态；没查到的写「没查到」（status 是 null），不阻塞。
    expect(context.objects).toEqual([{ kind: "repo", ref: "acme/orders", status: "本地有 checkout（/work/orders）" }]);
    expect(context.missing).toEqual([]);
  });

  it("finds the user's words from the last 30 minutes in a conversation that has no lane (a channel thread the user replied in)", async () => {
    clock = new Date("2026-10-26T01:00:00.000Z");
    const channels = hub();
    // 张三在频道里发了一条没提到用户的消息（不是订阅频道：不记），用户在它的 thread 里回了一句。
    const root = slack.chatter("U0ZHANG", "今天的发布顺序谁定一下？");
    await deliver(channels, root);
    const reply = (await channels.receive("slack", slack.selfReply("C0PROJ", "orders 今天下午发，ledger 还在等 review", { thread: slack.messageOf(root).ts }))).items[0]!;
    await channels.idle();
    // 用户的话只进了事件日志：这个对话没有道。
    expect(reply).toMatchObject({ inserted: true, delivery: "record" });
    expect(getChannelLane(db, reply.objectKey)).toBeUndefined();
    pass(10 * MINUTE);
    await deliver(channels, slack.dm("U0LILEI", "明哥，orders 今天上线了吗？"));

    const context = contextOf(latestMessageEvent())!;
    expect(context.related).toEqual([
      expect.objectContaining({
        conversation: expect.objectContaining({ key: reply.objectKey }), role: "me", text: "orders 今天下午发，ledger 还在等 review",
        why: expect.arrayContaining(["user_recent"]),
      }),
    ]);
  });
});

describe("#286: the user's recent words elsewhere need a link to this message (spec D5 item 2)", () => {
  it("leaves out what the user said in another DM in the last 30 minutes when it names neither an object nor the sender", async () => {
    clock = new Date("2026-11-06T09:00:00.000Z");
    const channels = hub();
    await deliver(channels, slack.dm("U0ZHANG", "今天的电脑安全扫描你那边跑完了吗？"));
    pass(5 * MINUTE);
    await deliver(channels, slack.selfReply("D0ZHANG", "跑完了，随口担心了一下摄像头和麦克风"));
    pass(MINUTE);
    await deliver(channels, slack.selfReply("D0ZHANG", "Ethan 下午也要跑一次"));
    pass(5 * MINUTE);
    await deliver(channels, slack.dm("U0ETHAN", "啥意思"));

    const context = contextOf(latestMessageEvent())!;
    // 只是时间近的那句不在；提到发信人的那句在。
    expect(JSON.stringify(context.related)).not.toContain("摄像头");
    expect(context.related).toEqual([expect.objectContaining({ role: "me", text: "Ethan 下午也要跑一次", why: ["user_recent"] })]);
  });
});

describe("limits and the conversation summary (spec D5 item 1)", () => {
  it("replaces the earliest messages with a summary written by the memory curator when the conversation passes 20 messages", async () => {
    const prompts: Array<{ prompt: string; purpose: string }> = [];
    const complete = async (prompt: string, opts: { purpose: string }) => {
      prompts.push({ prompt, purpose: opts.purpose });
      return JSON.stringify({ topic: "orders 的 review", facts: [`Ethan 请用户 review ${PR}`] });
    };
    const channels = hub({ contextPack: { complete: () => complete } });
    await deliver(channels, slack.dm("U0ETHAN", `明哥，帮我 review 一下这个 PR：${PR}`));
    for (let index = 1; index <= 22; index += 1) await deliver(channels, slack.selfReply("D0ETHAN", `第 ${index} 条进展`));
    await deliver(channels, slack.dm("U0ETHAN", "明哥，这个 pr 记得再帮我看看"));

    const context = contextOf(latestMessageEvent())!;
    // 前面一共 23 条：最近的 20 条原样放，最早的 3 条（含带链接的那条）换成对话摘要。
    expect(context.conversation.messages).toHaveLength(20);
    expect(context.conversation.messages[0]).toMatchObject({ role: "me", text: "第 3 条进展" });
    expect(context.conversation.omitted).toBe(3);
    expect(context.conversation.summary).toContain(PR);
    // 摘要用记忆沉淀的同一个整理器（同一个提示和解析），交给它的是被换掉的那 3 条。
    const asked = prompts.filter((entry) => entry.purpose === "message_context");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.prompt).toContain("You turn a workplace chat thread into durable facts");
    expect(asked[0]!.prompt).toContain(PR);
    expect(asked[0]!.prompt).toContain("第 2 条进展");
    expect(asked[0]!.prompt).not.toContain("第 3 条进展");
  });

  it("hands the message to Lead when packing hits its time limit, naming the parts that are missing", async () => {
    const channels = hub({ contextPack: { timeoutMs: 50, objectStatus: () => new Promise<never>(() => {}) } });
    await deliver(channels, slack.dm("U0ETHAN", `明哥，帮我 review 一下这个 PR：${PR}`));

    expect(messageEvents()).toHaveLength(1);
    const context = contextOf(latestMessageEvent())!;
    expect(context.objects).toEqual([{ kind: "pull_request", ref: "acme/orders#112", status: null }]);
    expect(context.missing).toEqual(["objects"]);
    expect(packedEvents().at(-1)).toMatchObject({ payload: { messageEvent: latestMessageEvent().seq, missing: ["objects"] } });
  });

  it("still merges an edit that arrives while the pack is being built: one intake, one queued message event with the last words", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let asked = false;
    const channels = hub({
      contextPack: {
        objectStatus: async (object: { kind: string; ref: string }) => {
          asked = true;
          await held;
          return objectStatus(object);
        },
      },
    });
    const dm = slack.dm("U0ETHAN", `明哥，帮我 review 一下这个 PR：${PR}`);
    await channels.receive("slack", dm);
    await expect.poll(() => asked).toBe(true);
    await channels.receive("slack", slack.edit(dm, `明哥，帮我 review 一下这个 PR：${PR}，今天要合`));
    release();
    await channels.idle();

    expect(listEvents(db, { kind: "channel.intake.decided" })).toHaveLength(1);
    const queued = messageEvents().filter((event) => event.disposition !== "superseded");
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload.text).toBe(`明哥，帮我 review 一下这个 PR：${PR}，今天要合`);
    expect(contextOf(queued[0]!)).toMatchObject({ external: true });
  });
});

// 工单 11 用真实 Lead 模型回放发现的两个问题（共享笔记 ume-11-replay-acceptance.md 的 B、C）。
describe("the pack follows the last words after an edit (replay finding B, scenario 2)", () => {
  const V1 = "明哥，orders 和 billing 都上线了吗？";
  const V2 = "明哥，orders、billing 和 ledger 都上线了吗？";
  const repos = () => [
    { repo: "acme/orders", root: "/work/orders", github: { owner: "acme", repo: "orders" } },
    { repo: "acme/ledger", root: "/work/ledger", github: { owner: "acme", repo: "ledger" } },
  ];
  // 李雷这条消息排着的消息事件（Ivy 的消息也有自己的消息事件，不算）。
  const queued = () => messageEvents()
    .filter((event) => event.disposition !== "superseded" && (event.payload.sender as { name?: string }).name === "李雷");

  it("rebuilds the objects and the related messages from the edit that merges into the queued message event", async () => {
    clock = new Date("2026-10-26T01:00:00.000Z");
    const channels = hub({ lookupCandidates: repos });
    // 两小时以前，用户在和 Ivy 的私信里提过 ledger：只按「提到同一个对象」才和这件事有关。
    await deliver(channels, slack.dm("U0IVY", "今天下午的发布我这边准备好了"));
    await deliver(channels, slack.selfReply("D0IVY", "ledger 要等周四再发"));
    pass(2 * HOUR);
    const dm = slack.dm("U0LILEI", V1);
    await deliver(channels, dm);
    expect(contextOf(queued()[0]!)!.objects.map((object: { ref: string }) => object.ref)).toEqual(["acme/orders"]);
    expect(contextOf(queued()[0]!)!.related).toEqual([]);

    // Lead 还没拿走，李雷补了第三个仓库：编辑并进排着的消息事件。
    await deliver(channels, slack.edit(dm, V2));
    expect(queued()).toHaveLength(1);
    expect(queued()[0]!.payload.text).toBe(V2);
    const context = contextOf(queued()[0]!)!;
    expect(context.objects).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "repo", ref: "acme/ledger" })]));
    expect(context.related).toEqual([
      expect.objectContaining({ role: "me", text: "ledger 要等周四再发", why: ["same_object"] }),
    ]);
  });

  it("builds the pack from the edited words when the edit arrives while Jev is still judging the message", async () => {
    clock = new Date("2026-10-26T01:00:00.000Z");
    const model = jev();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const held: SmartModel = {
      ...model,
      decide: async (state, questions, opts) => {
        if (opts?.purpose === "channel_intake") await gate;
        return model.decide(state, questions, opts);
      },
    };
    const channels = hub({ lookupCandidates: repos }, held);
    const dm = slack.dm("U0LILEI", V1);
    await channels.receive("slack", dm);
    await channels.receive("slack", slack.edit(dm, V2));
    release();
    await channels.idle();

    expect(queued()).toHaveLength(1);
    expect(queued()[0]!.payload.text).toBe(V2);
    expect(contextOf(queued()[0]!)!.objects).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "repo", ref: "acme/ledger" })]));
  });
});

describe("notes are recalled by topic and by sender separately (replay finding C, scenario 6)", () => {
  it("recalls a note about the topic that does not name the sender, and asks the semantic recall with the words alone", async () => {
    saveNote(db, { title: "Fairy 是用户的个人助理", content: "fairy 现在可以在 Slack 里用，私信 Fairy 就行", tags: [], kind: "note" });
    saveNote(db, { title: "周报", content: "周报每周五交", tags: [], kind: "note" });
    const queries: string[] = [];
    const channels = hub({ contextPack: { recallNotes: async (query: string) => { queries.push(query); return []; } } });
    await deliver(channels, slack.dm("U0LUCAS", "你那个应用可用吗"));
    await deliver(channels, slack.dm("U0LUCAS", "fairy"));

    const context = contextOf(latestMessageEvent())!;
    expect(context.memory).toEqual([expect.objectContaining({ title: "Fairy 是用户的个人助理" })]);
    // 语义召回（线上是 Hindsight）按话题问：只给原话，不带发信人的名字。
    expect(queries.at(-1)).toBe("fairy");
  });

  it("still finds a note that names the sender", async () => {
    saveNote(db, { title: "Lucas Chen", content: "Lucas Chen 是数据组的，常问 Fairy 的进展", tags: [], kind: "note" });
    const channels = hub();
    await deliver(channels, slack.dm("U0LUCAS", "你那个应用可用吗"));
    expect(contextOf(latestMessageEvent())!.memory).toEqual([expect.objectContaining({ title: "Lucas Chen" })]);
  });
});

// 用户 2026-11-02：DM 里很多人直接在根上发消息，回复都进 thread。收到 DM 时，先看前面 10 条根消息，判断是不是在接着说。
// thread 是另一个道，所以上下文包要把两边接起来：thread 的道带上前面的根消息；整段私信带上每个 thread 里最新的一条回复。
describe("a DM where the replies are in threads (2026-11-02)", () => {
  const tsOf = (delivery: { body: string }) => (JSON.parse(delivery.body) as { event: { ts: string } }).event.ts;

  it("shows the latest reply of each thread right after its root in the whole DM", async () => {
    const channels = hub();
    const root = slack.dm("U0ETHAN", "Could you check the deploy doc?");
    await deliver(channels, root);
    pass(MINUTE);
    await deliver(channels, slack.selfReply("D0ETHAN", "Looking now", { thread: tsOf(root) }));
    pass(MINUTE);
    await deliver(channels, slack.selfReply("D0ETHAN", "Done, I left two comments", { thread: tsOf(root) }));
    pass(HOUR);
    await deliver(channels, slack.dm("U0ETHAN", "Thanks! One more question on step 3"));

    const messages = contextOf(latestMessageEvent())!.conversation.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => [message.role, message.text, message.thread ?? false])).toEqual([
      ["them", "Could you check the deploy doc?", false],
      ["me", "Done, I left two comments", true],
    ]);
  });

  it("shows what was sent in the thread when the other person answers there, and shows it once in the whole DM", async () => {
    const channels = hub();
    const root = slack.dm("U0ETHAN", "Is the staging deploy done?");
    await deliver(channels, root);
    pass(MINUTE);
    // 回在那条消息下面的 thread 里：card_id 指明卡（工单 #611：不指明时往 `:main` 发的消息落在主时间线）。
    await channels.sendMessage("slack:D0ETHAN:main", {
      text: "Not yet, which branch do you need?", words: "user", by: "user", forUser: true, cardId: getOpenChannelCard(db, "slack:D0ETHAN:main")!.id,
    });
    await deliver(channels, slack.echoOf(slack.sent("D0ETHAN").at(-1)!));
    pass(MINUTE);
    await deliver(channels, slack.dm("U0ETHAN", "release/2.4", { thread: tsOf(root) }));

    const inThread = contextOf(latestMessageEvent())!.conversation.messages as Array<Record<string, unknown>>;
    expect(inThread.map((message) => [message.role, message.text])).toContainEqual(["assistant", "Not yet, which branch do you need?"]);

    pass(HOUR);
    await deliver(channels, slack.dm("U0ETHAN", "Another thing: the logs"));
    const whole = contextOf(latestMessageEvent())!.conversation.messages as Array<Record<string, unknown>>;
    expect(whole.filter((message) => message.text === "Not yet, which branch do you need?")).toHaveLength(0);
    expect(whole.map((message) => [message.role, message.text, message.thread ?? false])).toEqual([
      ["them", "Is the staging deploy done?", false],
      ["them", "release/2.4", true],
    ]);
  });

  it("knows Lead's Markdown reply when it comes back from Slack as mrkdwn, and shows it once", async () => {
    const channels = hub();
    await deliver(channels, slack.dm("U0ETHAN", "Is the staging deploy done?"));
    pass(MINUTE);
    await channels.sendMessage("slack:D0ETHAN:main", {
      text: "**Not yet.** Which branch?", words: "assistant", by: "lead", forUser: false, cardId: getOpenChannelCard(db, "slack:D0ETHAN:main")!.id,
    });
    const sent = slack.sent("D0ETHAN").at(-1)!;
    expect(sent.text).toContain("*Not yet.* Which branch?");
    await deliver(channels, slack.echoOf(sent));
    pass(HOUR);
    await deliver(channels, slack.dm("U0ETHAN", "Another thing: the logs"));

    const whole = contextOf(latestMessageEvent())!.conversation.messages as Array<Record<string, unknown>>;
    const replies = whole.filter((message) => String(message.text).includes("Which branch?"));
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ role: "assistant", thread: true });
  });

  it("gives a message in a DM thread the ten root messages before it", async () => {
    const channels = hub();
    const roots = [];
    for (let index = 1; index <= 12; index += 1) {
      roots.push(slack.dm("U0ETHAN", `root ${index}`));
      await deliver(channels, roots.at(-1)!);
      pass(MINUTE);
    }
    await deliver(channels, slack.dm("U0ETHAN", "and this one?", { thread: tsOf(roots.at(-1)!) }));

    const messages = contextOf(latestMessageEvent())!.conversation.messages as Array<Record<string, unknown>>;
    expect(messages.filter((message) => message.root).map((message) => message.text))
      .toEqual(Array.from({ length: 10 }, (_, index) => `root ${index + 3}`));
  });
});

// 工单 #771（2026-12-17 的事，人名、仓库名和文字都换过）：Ethan 在一个 thread 里先发「我在这个分支上试过了」，附一张截图，
// 仓库名只在截图的标题栏里；几分钟后他 @用户，这条只有一张流程图。上下文包只带了前一条消息的文件标记，没有把文件交出来，
// Lead 只看了流程图，就反问 Ethan 在哪个仓库。现在上下文包多一项 files：较早的消息带的文件，文本文件读进来，
// 图片列出文件编号，交给 Lead 时写明回复或者问对方以前先看。
describe("files in earlier messages of the same thread (ticket #771)", () => {
  const PNG = Uint8Array.from(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64",
  ));
  const filesOf = (event: EventRecord) => (contextOf(event)?.files ?? []) as Array<Record<string, unknown>>;

  it("lists the screenshot from the message before a picture-only mention, so the answer in it can be read", async () => {
    slack.scopes = [...slack.scopes, "files:read"];
    const channels = hub();
    const root = slack.mention("U0ETHAN", "构建加速的方案写好了，大家看看");
    await deliver(channels, root);
    const shot = slack.addFile("deploy-console.png", "image/png", PNG);
    await deliver(channels, slack.mention("U0ETHAN", "我在 feature/faster-ci 上试过了", { thread: slack.messageOf(root).ts, files: [shot] }));
    pass(8 * MINUTE);
    const chart = slack.addFile("flow.png", "image/png", PNG);
    await deliver(channels, slack.mention("U0ETHAN", "", { thread: slack.messageOf(root).ts, files: [chart] }));

    const event = latestMessageEvent();
    // 触发的消息本身只有流程图。
    expect(event.payload.text).toContain(`文件编号 slack:${chart.id}`);
    expect(event.payload.text).not.toContain(shot.id);
    // 前一条消息的截图在上下文包里：文件编号、谁发的、什么时候；图片不下载（content 是 null），Lead 用 read_channel_file 看。
    expect(filesOf(event)).toEqual([
      expect.objectContaining({ fileId: `slack:${shot.id}`, name: "deploy-console.png", kind: "image", sender: "Ethan", role: "them", content: null }),
    ]);
    expect(slack.downloads).toEqual([]);
    // 这张图按文件编号取得到（Lead 的 read_channel_file 走同一个 hub.readFile）。
    const file = await channels.readFile(`slack:${shot.id}`, 1_000_000);
    expect(Buffer.from(file.data).equals(Buffer.from(PNG))).toBe(true);
    expect(packedEvents().at(-1)).toMatchObject({ payload: { parts: expect.objectContaining({ files: 1 }), missing: [] } });
  });

  it("reads a text file from an earlier message into the pack", async () => {
    slack.scopes = [...slack.scopes, "files:read"];
    const channels = hub();
    const notes = slack.addFile("notes.txt", "text/plain", new TextEncoder().encode("仓库：acme/storefront\n分支：feature/faster-ci"));
    await deliver(channels, slack.dm("U0ETHAN", "试的记录在这里", { files: [notes] }));
    pass(8 * MINUTE);
    const chart = slack.addFile("flow.png", "image/png", PNG);
    await deliver(channels, slack.dm("U0ETHAN", "", { files: [chart], subtype: "file_share" }));

    const files = filesOf(latestMessageEvent());
    expect(files).toEqual([
      expect.objectContaining({ fileId: `slack:${notes.id}`, kind: "file", mimeType: "text/plain", content: "仓库：acme/storefront\n分支：feature/faster-ci" }),
    ]);
  });
});

// files 一项的上限（决策边界）：从最新的消息往前取，根消息最后看；同一个文件只列一次；最多 4 个。
describe("which earlier files go into the pack (ticket #771)", () => {
  const at = "2026-12-17T08:00:00.000Z";
  const message = (text: string, extra: { root?: boolean; sender?: string } = {}) => ({
    at, role: "them" as const, sender: extra.sender ?? "Ethan", text, ...(extra.root ? { root: true } : {}),
  });
  const image = (id: string) => `[图片 ${id}.png，文件编号 slack:${id}]`;

  it("reads both marker shapes and skips markers without a file number", () => {
    expect(fileMarkersIn([
      "看一下", image("F01"), "[文件 spec.pdf，application/pdf，文件编号 slack:F02]", "[文件 a，b.txt，文件编号 slack:F03]",
      "[图片 卡片里的外链图片，不是 Slack 文件，没有文件编号：https://example.com/a.png]", "[文件 看不到：超出了工作区的存储上限]",
    ].join("\n"))).toEqual([
      { fileId: "slack:F01", name: "F01.png", kind: "image", mimeType: null },
      { fileId: "slack:F02", name: "spec.pdf", kind: "file", mimeType: "application/pdf" },
      { fileId: "slack:F03", name: "a，b.txt", kind: "file", mimeType: null },
    ]);
  });

  it("takes the newest messages first, the root last, each file once, at most four", () => {
    const files = conversationFiles([
      message(`方案\n${image("F0ROOT")}`, { root: true }),
      message(`第一条\n${image("F01")}`),
      message(`第二条\n${image("F02")}\n${image("F03")}`),
      message(`又发了一次\n${image("F01")}`, { sender: "Nina" }),
      message(`最新的\n${image("F04")}`),
    ]);
    expect(files.map((file) => [file.fileId, file.sender])).toEqual([
      ["slack:F04", "Ethan"], ["slack:F01", "Nina"], ["slack:F02", "Ethan"], ["slack:F03", "Ethan"],
    ]);
    expect(files.every((file) => file.content === null)).toBe(true);
    expect(conversationFiles([message(image("F0ROOT"), { root: true }), message(image("F01"))]).map((file) => [file.fileId, file.root ?? false]))
      .toEqual([["slack:F01", false], ["slack:F0ROOT", true]]);
  });

  it("keeps the file markers of a long message that is clipped", async () => {
    const channels = hub();
    const shot = slack.addFile("trace.png", "image/png", new Uint8Array([1]));
    await deliver(channels, slack.dm("U0ETHAN", "日志：" + "x".repeat(3_000), { files: [shot] }));
    pass(5 * MINUTE);
    await deliver(channels, slack.dm("U0ETHAN", "看下上面那张图"));
    const context = contextOf(latestMessageEvent())!;
    expect(context.conversation.messages[0].text.length).toBeLessThanOrEqual(1_000);
    expect(context.conversation.messages[0].text).toContain(`文件编号 slack:${shot.id}]`);
    expect(context.files).toEqual([expect.objectContaining({ fileId: `slack:${shot.id}` })]);
  });

  it("reads at most two text files, skips one that is too large, and lists them all", async () => {
    slack.scopes = [...slack.scopes, "files:read"];
    const channels = hub();
    const text = (name: string, words: string) => slack.addFile(name, "text/plain", new TextEncoder().encode(words));
    const big = text("big.log", "y".repeat(70 * 1024));
    const a = text("a.txt", "A");
    const b = text("b.txt", "B");
    const c = text("c.txt", "C");
    await deliver(channels, slack.dm("U0ETHAN", "四个文件", { files: [c, b, a, big] }));
    pass(5 * MINUTE);
    await deliver(channels, slack.dm("U0ETHAN", "看下"));
    const files = contextOf(latestMessageEvent())!.files as Array<{ name: string; content: string | null }>;
    expect(files.map((file) => [file.name, file.content])).toEqual([["c.txt", "C"], ["b.txt", "B"], ["a.txt", null], ["big.log", null]]);
  });
});
