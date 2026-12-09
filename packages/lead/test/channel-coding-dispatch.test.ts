// dispatch_agent_task 的 intent=coding（工单 #629）：交接说明能改代码时，通道派活建一张编码工单并开跑（create_task 那一套：
// 编码工单、隔离 worktree、交付后自动开 draft PR），记成这条消息的派活。hub 不让派时，原样交回能派哪些活。
// 通道是替身（hub 的核对在 engine 的 channel-coding-dispatch.test.ts 测）；建单、开跑是 Lead 真的 create_task 和工单操作 start。
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { autoPullRequestEnabled } from "@pi-lead-child/engine";
import { getItem, openDb, type Db } from "@pi-lead-child/store";
import type { LeadChannelCards } from "../src/channel-tools.js";
import { createLeadTools, type LeadDeps } from "../src/tools.js";

let db: Db;
let deps: LeadDeps;
let repo: string;
let calls: Array<[string, unknown[]]>;
let started: number[];
let refuse: string | null;

function cards(): LeadChannelCards {
  return {
    read: () => null,
    dispatch: async (...args: unknown[]) => { calls.push(["dispatch", args]); return { itemId: 1, runId: 1, grant: [], dropped: [] }; },
    codingTarget: (...args: unknown[]) => {
      calls.push(["codingTarget", args]);
      if (refuse) throw new Error(refuse);
      return { cardId: 3, forSeq: 11, situation: "有人请我排查或修复问题", requester: "Ethan", repository: null, workdir: repo };
    },
    recordCoding: (...args: unknown[]) => { calls.push(["recordCoding", args]); },
  };
}

beforeEach(() => {
  const dir = tempDir("plc-lead-coding-dispatch-");
  process.env.PLC_DATA_DIR = join(dir, "data");
  repo = join(dir, "orders");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  writeFileSync(join(repo, "README.md"), "orders\n");
  execFileSync("git", ["-C", repo, "-c", "user.email=t@example.test", "-c", "user.name=T", "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.email=t@example.test", "-c", "user.name=T", "commit", "-qm", "base"]);
  db = openDb(join(dir, "plc.db"));
  calls = [];
  started = [];
  refuse = null;
  deps = {
    db, dbPath: join(dir, "plc.db"), dataDir: join(dir, "data"), currentTurnId: () => null, channelCards: cards(),
    ticketActionHost: { startRun: (itemId: number) => { started.push(itemId); } },
  };
});

const dispatch = async (params: Record<string, unknown>) => {
  const tool = createLeadTools(deps).find((candidate: any) => candidate.name === "dispatch_agent_task") as any;
  return JSON.parse((await tool.execute("call", params)).content[0].text as string);
};

describe("dispatch_agent_task with intent=coding", () => {
  it("creates a coding ticket in the local checkout, starts it, keeps the draft PR on, and records the dispatch", async () => {
    const result = await dispatch({
      event: 21, intent: "coding", summary: "修复内嵌页面跳转缺 shop、host 参数的问题。补单测，只跑相关测试。",
      local_repos: [repo],
    });
    expect(result).toMatchObject({ ok: true, kind: "coding", created: true, started: true, workdir: repo });
    expect(calls[0]).toEqual(["codingTarget", [21, { localRepos: [repo] }]]);
    expect(calls).toContainEqual(["recordCoding", [21, { itemId: result.itemId }]]);
    expect(calls.map(([name]) => name)).not.toContain("dispatch");
    expect(started).toEqual([result.itemId]);

    const item = getItem(db, result.itemId)!;
    expect(item.title).toBe("修复内嵌页面跳转缺 shop、host 参数的问题");
    expect(item.workdir).toBe(repo);
    expect(item.workflow_kind).toBe("coding");
    expect(item.brief).toContain("有人请我排查或修复问题");
    expect(item.brief).toContain("补单测，只跑相关测试");
    expect(autoPullRequestEnabled(db, result.itemId)).toBe(true);
    expect(result.next).toMatch(/draft PR.*reply_to_source/u);

    // 同一条消息再派：返回那一张，不再建、不再开跑。
    const again = await dispatch({ event: 21, intent: "coding", summary: "再修一次", local_repos: [repo] });
    expect(again).toMatchObject({ ok: true, itemId: result.itemId, created: false, started: false });
    expect(started).toEqual([result.itemId]);
  });

  it("passes the hub's refusal through, naming the work Lead may dispatch, and creates nothing", async () => {
    refuse = "交接说明里起作用的「上面都不像的」没有「改代码、开 draft PR」的能力。交接说明里的「上面都不像的」能派：knowledge（只读咨询）；progress（只读查进度）。";
    const result = await dispatch({ event: 21, intent: "coding", summary: "修一下", local_repos: [repo] });
    expect(result).toMatchObject({ ok: false });
    expect(result.error).toMatch(/能派：knowledge.*progress/u);
    expect(started).toEqual([]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
  });

  it("keeps the read-only intents on the lookup dispatcher", async () => {
    await dispatch({ event: 21, intent: "knowledge", summary: "先核实根因", local_repos: [repo] });
    expect(calls).toEqual([["dispatch", [21, { summary: "先核实根因", intent: "knowledge", localRepos: [repo] }]]]);
  });
});
