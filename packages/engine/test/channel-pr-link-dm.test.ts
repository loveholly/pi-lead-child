// Ticket #613: a colleague sent a DM with a pull request link and one plain statement ("I removed the proxy"). The intake
// picked the handbook sentence "有人请我审核代码、方案或 PR" (work_review), but it also said a reply was unlikely (12%). The
// handbook decision checked "needs a reply" before the work branch, so the message was only recorded on a quiet card: no
// review, Lead not woken. "Should the user reply with a sentence" and "is there work to do" are two questions. Now a sentence
// that can dispatch work is never skipped for a low reply chance: with a PR link it dispatches the review, without a link it
// goes to Lead. Chatter that needs no reply keeps its quiet card. Real SQLite, the real Slack source, fake Slack, a scripted
// SmartModel, Lead connected as in the daemon. All people, repositories and words are made up.
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { MESSAGE_EVENT_KIND } from "@pi-lead-child/protocol";
import { listChannelCardsForObject, listEvents, openDb, type Db } from "@pi-lead-child/store";
import { ChannelHub, ChannelRegistry, createSlackChannelAdapter } from "../src/index.js";
import { FakeAgentTaskDispatcher, FakeSlack, scriptedSmartModel } from "../testing/index.js";

let db: Db;
let slack: FakeSlack;
let pushes: Array<{ cardId: number }>;
let states: string[];
const hubs: ChannelHub[] = [];
const clock = new Date("2026-12-01T06:12:00.000Z");

beforeEach(() => {
  db = openDb(join(tempDir("plc-pr-link-dm-"), "plc.db"));
  slack = new FakeSlack({ now: () => clock, users: { U0ETHAN: { name: "Ethan" } } });
  pushes = [];
  states = [];
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) await hub.idle();
  db.close();
});

const PR_LINK = "<https://github.com/acme/x/pull/225|acme/x#225> 代理那段我把它去掉了";
const NO_LINK = "代理那段我把它去掉了";
const CHATTER = "今天食堂的面不错";

function setup(situation: string) {
  const base = scriptedSmartModel({ answers: { situation, needs_reply: 0.12 } });
  const dispatcher = new FakeAgentTaskDispatcher(db, {});
  const hub = new ChannelHub({
    db, registry: new ChannelRegistry([createSlackChannelAdapter({ api: slack.api, now: () => clock })]),
    credentials: { credential: async () => slack.credential }, now: () => clock,
    smartModel: () => ({
      ...base,
      decide: async (state, questions, opts) => {
        if (opts?.purpose === "channel_intake") states.push(state);
        return base.decide(state, questions, opts);
      },
    }),
    classifyTimeoutMs: 60_000, audit: { rate: 0 }, push: (notice) => pushes.push(notice),
    lead: { dispatcher, available: () => true, taken: () => false },
  });
  dispatcher.hub = hub;
  hubs.push(hub);
  return hub;
}

const leadRequests = () => listEvents(db, { kind: MESSAGE_EVENT_KIND });
const authorityOf = (seq: number) => listEvents(db, { kind: "channel.authority.decided" }).find((event) => event.payload.forSeq === seq);

describe("a colleague's DM that matches a sentence with work, but needs no reply", () => {
  it("dispatches the review when the message carries a PR link, and tells the intake about the link", async () => {
    const hub = setup("work_review");
    const item = (await hub.receive("slack", slack.dm("U0ETHAN", PR_LINK))).items[0]!;
    await hub.idle();

    expect(authorityOf(item.seq!)?.payload).toMatchObject({ action: "work" });
    expect(String(authorityOf(item.seq!)?.payload.reason)).toContain("链接");
    // Lead gets the message as a request to work on.
    expect(leadRequests().map((event) => event.payload.forSeq)).toEqual([item.seq]);
    expect(listChannelCardsForObject(db, item.objectKey)).toHaveLength(1);
    // The intake saw the link as a structured fact.
    expect(states.at(-1)).toContain("pull request / merge request: github.com/acme/x/pull/225");
  });

  it("hands the message to Lead when there is no link", async () => {
    const hub = setup("work_review");
    const item = (await hub.receive("slack", slack.dm("U0ETHAN", NO_LINK))).items[0]!;
    await hub.idle();

    expect(authorityOf(item.seq!)?.payload).toMatchObject({ action: "ask" });
    expect(leadRequests().map((event) => event.payload.forSeq)).toEqual([item.seq]);
    expect(states.at(-1)).not.toContain("links to work items");
  });

  it("keeps chatter on a quiet card: no push, Lead not woken", async () => {
    const hub = setup("other");
    const item = (await hub.receive("slack", slack.dm("U0ETHAN", CHATTER))).items[0]!;
    await hub.idle();

    expect(authorityOf(item.seq!)?.payload).toMatchObject({ action: "skip" });
    expect(leadRequests()).toEqual([]);
    expect(pushes).toEqual([]);
    expect(listChannelCardsForObject(db, item.objectKey)).toMatchObject([{ delivery: "card" }]);
  });
});
