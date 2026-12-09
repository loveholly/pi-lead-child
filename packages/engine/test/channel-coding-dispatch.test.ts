// 通道派活拿到交接说明允许的改代码权限（工单 #629）。起因（12-09，人名和仓库都换成了虚构的）：同事请用户修一个问题，
// 交接说明落在「有人请我排查或修复问题」（能改代码、开 draft PR），Lead 用 dispatch_agent_task 派修复：
//   1. local_repos 写本机 checkout 的绝对路径（上下文包写着「本地有 checkout（…）」），被丢掉，报「找不到本地仓库」；
//   2. 同一张卡上后来又来一句落在「上面都不像的」的话，Lead 点名第一条消息派活，却按后来那句算上限，报「不是要干活的意图」；
//   3. dispatch_agent_task 只有只读的意图，交接说明给的「改代码」派不出去。
// 真的 SQLite、真的 Slack 来源插件、假的 Slack、假的 SmartModel、假的派单器。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { CHANNEL_EVENT_KINDS, MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { listEvents, openDb, type Db } from "@pi-lead-child/store";
import { ChannelHub, ChannelRegistry, createSlackChannelAdapter, dispatchOptionsText, findLocalCheckout, grantLocalRepoOf, localCheckoutNames } from "../src/index.js";
import { cardIdOf, FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

const ORDERS = { repo: "acme/orders-admin.example.com", root: "/Users/alice/Workspace/acme/orders-admin.example.com", github: { owner: "acme", repo: "orders-admin.example.com" } };
const BILLING = { repo: "billing", root: "/Users/alice/Workspace/billing", github: null };

describe("findLocalCheckout: the same names the context pack uses", () => {
  const candidates = [ORDERS, BILLING];

  it("finds a checkout by its absolute root, a path inside it, and a ~ path", () => {
    expect(findLocalCheckout(candidates, "/Users/alice/Workspace/acme/orders-admin.example.com")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "/Users/alice/Workspace/acme/orders-admin.example.com/")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "/Users/alice/Workspace/acme/orders-admin.example.com/src/hooks")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "~/Workspace/billing", { home: "/Users/alice" })).toBe(BILLING);
    // 符号链接：按真实路径认。
    expect(findLocalCheckout(candidates, "/link/orders", { realpath: () => ORDERS.root })).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "/Users/alice/Workspace/acme/orders-admin.example.com-old")).toBeNull();
    expect(findLocalCheckout(candidates, "/Users/alice/Workspace")).toBeNull();
  });

  it("finds a checkout by owner/name, the repository name and the folder name", () => {
    expect(findLocalCheckout(candidates, "acme/orders-admin.example.com")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "orders-admin.example.com")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "ORDERS-ADMIN.EXAMPLE.COM")).toBe(ORDERS);
    expect(findLocalCheckout(candidates, "billing")).toBe(BILLING);
    expect(findLocalCheckout(candidates, "orders")).toBeNull();
    expect(localCheckoutNames(ORDERS)).toEqual(["acme/orders-admin.example.com", "orders-admin.example.com"]);
  });
});

describe("grantLocalRepoOf: the daemon's local_repos for a dispatched task", () => {
  // 12-09 的第一次派活：绝对路径被丢掉，报「找不到本地仓库」。
  it("turns the absolute path and the repository name into the same local repository of the grant", () => {
    const expected = { name: ORDERS.repo, root: ORDERS.root, github: ORDERS.repo };
    expect(grantLocalRepoOf([ORDERS, BILLING], ORDERS.root)).toEqual(expected);
    expect(grantLocalRepoOf([ORDERS, BILLING], "orders-admin.example.com")).toEqual(expected);
    expect(grantLocalRepoOf([ORDERS, BILLING], "acme/orders-admin.example.com")).toEqual(expected);
    expect(grantLocalRepoOf([ORDERS, BILLING], "billing")).toEqual({ name: "billing", root: BILLING.root });
    expect(grantLocalRepoOf([ORDERS, BILLING], "/Users/alice/Workspace/nowhere")).toBeNull();
  });
});

describe("dispatchOptionsText", () => {
  it("lists coding only when the sentence can change code", () => {
    const fix = dispatchOptionsText({ situation: { text: "有人请我排查或修复问题" }, abilities: ["read_code", "read_connections", "coding_ticket"] });
    expect(fix).toContain("knowledge");
    expect(fix).toContain("progress");
    expect(fix).toContain("coding（改代码、开 draft PR");
    expect(fix).not.toContain("code_review");
    const none = dispatchOptionsText(null);
    expect(none).toContain("knowledge");
    expect(none).not.toContain("coding");
  });
});

let db: Db;
let slack: FakeSlack;
let clock: Date;
let dispatcher: FakeAgentTaskDispatcher;
const hubs: ChannelHub[] = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-channel-coding-dispatch-"), "plc.db"));
  clock = new Date("2026-12-09T06:08:00.000Z");
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" } } });
  // 派单器认得的本地仓库：和 daemon 一样按名字解析（daemon 用 findLocalCheckout）。
  dispatcher = new FakeAgentTaskDispatcher(db, { [ORDERS.repo]: ORDERS.root });
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const messageOf = (state: string) => state.split("\n\n")[0] ?? "";

function hub(): ChannelHub {
  const model = scriptedSmartModel({
    answers: {
      situation: (state) => (messageOf(state).includes("PROJ-123") ? "work_fix" : messageOf(state).includes("CI 失败") ? "notice" : "other"),
      target_repo: ORDERS.repo, needs_reply: 0.95, borrowed_access: 0.02, rule_change: "none",
    },
  });
  const instance = new ChannelHub({
    db,
    registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential },
    now: () => clock, push: () => undefined, classifyTimeoutMs: 60_000, outboundRetryBaseMs: 1_000,
    smartModel: () => model,
    lookupCandidates: () => [ORDERS],
    localCheckout: { home: "/Users/alice" },
    lead: { dispatcher, available: () => true },
    audit: { rate: 0 },
  });
  dispatcher.hub = instance;
  hubs.push(instance);
  return instance;
}

async function receive(channels: ChannelHub, delivery: ReturnType<FakeSlack["dm"]>) {
  const item = (await channels.receive("slack", delivery)).items[0]!;
  await channels.idle();
  const cardId = cardIdOf(db, item)!;
  const event = listEvents(db, { kind: MESSAGE_EVENT_KIND }).filter((candidate) => candidate.payload.cardId === cardId).at(-1)!;
  return { cardId, event: event.seq, ceiling: event.payload.ceiling as Record<string, unknown> };
}

describe("a fix request lets Lead dispatch a coding ticket (ticket #629)", () => {
  it("finds the repository from the absolute checkout path, the owner/name or the repository name", async () => {
    const channels = hub();
    const fix = await receive(channels, slack.dm("U0ETHAN", "帮我排查修复一下 PROJ-123：内嵌页面跳转后落到了登录页"));
    expect(fix.ceiling).toMatchObject({ situation: { id: "work_fix" }, final: "auto" });
    expect(fix.ceiling.abilities).toContain("coding_ticket");

    for (const local of [ORDERS.root, "~/Workspace/acme/orders-admin.example.com", ORDERS.repo, "orders-admin.example.com"]) {
      expect(channels.leadCodingTarget(fix.event, { localRepos: [local] })).toMatchObject({
        cardId: fix.cardId, situation: "有人请我排查或修复问题", requester: "Ethan",
        repository: ORDERS.repo, workdir: ORDERS.root,
      });
    }
    // 只给 GitHub 仓库：本机有没有 checkout 由建单那一步找，没有时 clone。
    expect(channels.leadCodingTarget(fix.event, { repos: ["acme/other"] })).toMatchObject({ repository: "acme/other", workdir: null });
    expect(() => channels.leadCodingTarget(fix.event, { repos: ["acme/other"], localRepos: [ORDERS.root] })).toThrow(/要是同一个仓库/u);
    expect(() => channels.leadCodingTarget(fix.event, { localRepos: ["/Users/alice/Workspace/nowhere"] })).toThrow(/找不到本机的 checkout/u);
    expect(() => channels.leadCodingTarget(fix.event, {})).toThrow(/改哪个仓库/u);

    channels.recordLeadCodingDispatch(fix.event, { itemId: 42 });
    expect(listEvents(db, { kind: CHANNEL_EVENT_KINDS.leadDecided }).at(-1)).toMatchObject({
      payload: { cardId: fix.cardId, decision: "dispatch", itemId: 42, stage: "intake" },
    });
  });

  it("tells Lead the coding path when it dispatches read-only work under a sentence that can change code", async () => {
    const channels = hub();
    const fix = await receive(channels, slack.dm("U0ETHAN", "帮我排查修复一下 PROJ-123：内嵌页面跳转后落到了登录页"));
    const result = await channels.leadDispatch(fix.event, { summary: "先核实根因", intent: "knowledge" });
    expect(result.note).toMatch(/有人请我排查或修复问题.*intent=coding/u);
  });

  it("uses the ceiling of the message Lead names, not a later message on the same card", async () => {
    const channels = hub();
    const fix = await receive(channels, slack.dm("U0ETHAN", "帮我排查修复一下 PROJ-123：内嵌页面跳转后落到了登录页"));
    await channels.leadDispatch(fix.event, { summary: "先核实根因", intent: "knowledge" });
    clock = new Date("2026-12-09T06:10:55.000Z");
    const later = await receive(channels, slack.dm("U0ETHAN", "好的，等你消息"));
    expect(later.cardId).toBe(fix.cardId);
    expect(later.ceiling).toMatchObject({ situation: { id: "other" } });

    // 以前：按后来那句算，报「这个请求不是要干活的意图」。
    const dispatched = await channels.leadDispatch(fix.event, { summary: "修复跳转缺参数的问题", localRepos: [ORDERS.repo] });
    expect(dispatched.note).toMatch(/有人请我排查或修复问题.*intent=coding/u);
    expect(channels.leadCodingTarget(fix.event, { localRepos: [ORDERS.root] })).toMatchObject({ repository: ORDERS.repo, workdir: ORDERS.root });
  });

  it("refuses a coding ticket without the ability, and names the work Lead may dispatch", async () => {
    const channels = hub();
    const chat = await receive(channels, slack.dm("U0ETHAN", "周末去爬山吗"));
    let message = "";
    try {
      channels.leadCodingTarget(chat.event, { localRepos: [ORDERS.root] });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/没有「改代码、开 draft PR」的能力/u);
    expect(message).toMatch(/knowledge（只读咨询/u);
    expect(message).toMatch(/progress（只读查进度/u);
    expect(message).toContain("repick_situation");
  });

  it("names the intents and the work it can dispatch when Lead gives no intent and none was recognised", async () => {
    const channels = hub();
    const chat = await receive(channels, slack.dm("U0ETHAN", "周末去爬山吗"));
    await expect(channels.leadDispatch(chat.event, { summary: "看看" })).rejects.toThrow(/写明 intent。.*能派：knowledge（只读咨询[^]*progress（只读查进度/u);
    expect(dispatcher.requests).toEqual([]);
  });
});
