// 评审 agent 提交前的前置条件校验（child-skills 的 plc-pr-review skill 随附的脚本，工单 #707）。
// PR 协作的规矩写在 skill 和脚本里，不写在 daemon：想批准时，head 是完整的提交号并且和现在一致、PR 打开不是 draft、
// 线程都已 resolve、检查没有失败，才提交 APPROVE；否则降成 COMMENT，写明哪条没满足。
// 线程分成我方发起的（回复后可以 resolve）和别人发起的（不动，请作者处理）。我方账号是 review 列表里 PENDING 那条的作者。
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";

const SKILL = join(import.meta.dirname, "..", "src", "child-skills", "executor", "skills", "plc-pr-review");
const SCRIPT = join(SKILL, "scripts", "check-review-preconditions.mjs");

interface Result {
  event: string; requested: string; downgraded: boolean; reasons: string[]; head: string | null; me: string | null;
  ownUnresolved: Array<{ id: string | null; firstCommentId: string | null }>;
  othersUnresolved: Array<{ id: string | null; author: string | null }>;
  failingChecks: string[]; bodyPrefix: string;
}
const { evaluate } = await import(pathToFileURL(SCRIPT).href) as { evaluate: (input: Record<string, unknown>) => Result };

const HEAD = "9c45bea7208f67c9fabfc40e0c4b9b282cf848b5";
const ME = "octo-me";
// pull_request_read 的几种结果，形状照 github-mcp-server（线程是 GraphQL 的 reviewThreads）。
const pr = (extra: Record<string, unknown> = {}) => ({ number: 22, state: "open", draft: false, head: { sha: HEAD }, ...extra });
const thread = (id: string, author: string, isResolved: boolean, commentId: number) =>
  ({ id, isResolved, isOutdated: false, comments: { nodes: [{ id: commentId, author: { login: author }, body: "?" }] } });
const threads = (...list: unknown[]) => ({ reviewThreads: list });
const greenChecks = { total_count: 2, check_runs: [{ name: "test", status: "completed", conclusion: "success" }, { name: "e2e", status: "in_progress", conclusion: null }] };
const reviews = [
  { id: 1, user: { login: "nina-dev" }, state: "COMMENTED" },
  { id: 2, user: { login: ME }, state: "PENDING" },
];
const approve = (extra: Record<string, unknown> = {}) =>
  evaluate({ event: "APPROVE", sha: HEAD, pr: pr(), threads: threads(), checks: greenChecks, reviews, ...extra });

describe("deciding whether a review may APPROVE", () => {
  it("keeps APPROVE when the head matches in full, every thread is resolved and no check failed (a running check does not block)", () => {
    const result = approve({ threads: threads(thread("t1", ME, true, 1), thread("t2", "nina-dev", true, 2)) });
    expect(result).toMatchObject({ event: "APPROVE", downgraded: false, reasons: [], head: HEAD, me: ME, bodyPrefix: "" });
  });

  it("downgrades to COMMENT and says why for each unmet condition", () => {
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ sha: HEAD.slice(0, 7) }, "要写完整的 40 位"],
      [{ sha: "b".repeat(40) }, `PR 现在的 head 是 ${HEAD.slice(0, 7)}`],
      [{ pr: pr({ draft: true }) }, "PR 还是 draft"],
      [{ pr: pr({ state: "closed" }) }, "PR 不是打开的"],
      [{ checks: { check_runs: [{ name: "lint", status: "completed", conclusion: "failure" }] } }, "检查没通过：lint"],
      [{ checks: undefined, status: { statuses: [{ context: "ci/legacy", state: "error" }] } }, "检查没通过：ci/legacy"],
      [{ checks: undefined }, "不能确认 CI 没有失败"],
      [{ threads: { comments: [] } }, "看不出 review 线程"],
    ];
    for (const [extra, reason] of cases) {
      const result = approve(extra);
      expect(result, reason).toMatchObject({ event: "COMMENT", requested: "APPROVE", downgraded: true });
      expect(result.reasons.join("\n"), reason).toContain(reason);
      expect(result.bodyPrefix).toMatch(/^原来的结论：APPROVE。没有提交 APPROVE，因为：/);
    }
  });

  it("splits unresolved threads into ours, which we may reply to and resolve, and others', which the author handles", () => {
    const result = approve({ threads: threads(thread("PRRT_mine", ME, false, 11), thread("PRRT_theirs", "nina-dev", false, 12), thread("PRRT_done", ME, true, 13)) });
    expect(result.event).toBe("COMMENT");
    expect(result.ownUnresolved).toEqual([{ id: "PRRT_mine", firstCommentId: "11" }]);
    expect(result.othersUnresolved).toEqual([{ id: "PRRT_theirs", author: "nina-dev" }]);
    expect(result.reasons).toEqual([
      "我方发起的 1 条线程还没 resolve：处理过的先回复再 resolve，然后重跑这个脚本",
      "别人发起的 1 条线程没 resolve：不动它们，请作者处理",
    ]);
  });

  it("gives the numeric comment id for replies when GitHub returns GraphQL node ids", () => {
    const graphql = { data: { repository: { pullRequest: { reviewThreads: { nodes: [
      { id: "PRRT_kw1", isResolved: false, comments: { nodes: [{ id: "PRRC_kw9", databaseId: 2601, author: { login: ME } }] } },
    ] } } } } };
    expect(approve({ threads: graphql }).ownUnresolved).toEqual([{ id: "PRRT_kw1", firstCommentId: "2601" }]);
  });

  it("treats every unresolved thread as someone else's when it cannot tell which account is ours", () => {
    const result = approve({ reviews: [], threads: threads(thread("PRRT_1", ME, false, 11)) });
    expect(result.me).toBeNull();
    expect(result.ownUnresolved).toEqual([]);
    expect(result.othersUnresolved).toEqual([{ id: "PRRT_1", author: ME }]);
    expect(approve({ reviews: [], me: ME, threads: threads(thread("PRRT_1", ME, false, 11)) }).ownUnresolved).toEqual([{ id: "PRRT_1", firstCommentId: "11" }]);
  });

  it("leaves COMMENT and REQUEST_CHANGES as they are", () => {
    expect(evaluate({ event: "REQUEST_CHANGES", sha: "abc", pr: pr(), threads: threads() })).toMatchObject({ event: "REQUEST_CHANGES", downgraded: false });
    expect(() => evaluate({ event: "MERGE", sha: HEAD, pr: pr(), threads: threads() })).toThrow(/只能是/);
  });
});

describe("the script on the command line", () => {
  it("reads the saved tool results from files and prints one line of JSON; bad input exits 2", () => {
    const dir = tempDir("plc-pr-review-check-");
    const files: Record<string, unknown> = { pr: pr(), threads: threads(thread("t1", ME, true, 1)), checks: greenChecks, reviews };
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, `${name}.json`), JSON.stringify(value));
    const run = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
    const ok = run("--event", "APPROVE", "--sha", HEAD, ...Object.keys(files).flatMap((name) => [`--${name}`, join(dir, `${name}.json`)]));
    expect(ok.status, ok.stderr).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({ event: "APPROVE", downgraded: false });
    const missing = run("--event", "APPROVE", "--sha", HEAD, "--pr", join(dir, "pr.json"));
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("要给 --threads");
  });

  it("is described in the skill the review brief points to", async () => {
    const { readFileSync } = await import("node:fs");
    const skill = readFileSync(join(SKILL, "SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: plc-pr-review\n/);
    expect(skill).toContain("scripts/check-review-preconditions.mjs");
    expect(skill).toContain("不要只写「需要用户放宽」");
  });
});
