// 回归（2026-12-04，#620）：执行者交付了新的提交，系统要把分支推到已经开着的 PR，核查员正在这条分支上跑。
// 计划阶段不把核查员算作占用，动手前的复查却算了，报「还有 agent 在这个分支上工作，等它结束再操作」。
// 系统把这个提交记成「推送失败」，之后不再重试，PR 停在旧提交上，CI 跑的也是旧代码。连续 3 次都是 Lead 手动推的。
// 现在：只读的核查员不挡推送；真有执行者或工单对话占着分支时，记下「等分支空出来再推」，轮询下一次自动再试，
// 同一个提交最多等 MAX_BUSY_RETRIES 次，到了上限按 blocker 交给 Lead。open_pr 在 PR 落后于分支时推送更新。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createItem, createRun, insertOutcomeSnapshot, listActivities, listInbox, normalizeOutcomePayload, openDb, updateRun,
  type Db,
} from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { prepareRunWorkspaceNowForTesting } from "../src/coordinator/workspace-policy.js";
import type { PullRequestRunner } from "../src/coordinator/delivery.js";
import { markAutoPullRequestRollout, MAX_BUSY_RETRIES, syncAutoPullRequests } from "../src/coordinator/auto-pull-request.js";
import { runTicketAction, TicketActionError } from "../src/ticket-actions/index.js";

// 计划阶段和动手前的复查之间，有执行者开始在分支上跑：测试按顺序给 activeWriterRuns 的回答（空了就照实数）。
const writers = vi.hoisted(() => ({ answers: [] as number[] }));
vi.mock("../src/coordinator/delivery-source.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/coordinator/delivery-source.js")>();
  return {
    ...actual,
    activeWriterRuns: (db: Db, workspaceId: number) => writers.answers.length
      ? writers.answers.shift()!
      : actual.activeWriterRuns(db, workspaceId),
  };
});

let db: Db;
let dir: string;
let repo: string;
let remote: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}

beforeEach(() => {
  writers.answers.length = 0;
  dir = tempDir("plc-auto-pr-retry-");
  repo = join(dir, "repo");
  remote = join(dir, "remote.git");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "user.name", "Test");
  writeFileSync(join(repo, "README.md"), "readme\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  execFileSync("git", ["init", "-q", "--bare", remote]);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  db = openDb(join(dir, "plc.db"));
  markAutoPullRequestRollout(db, new Date("2026-10-26T00:00:00.000Z"));
});
afterEach(() => db.close());

function commitIn(worktree: string, file: string, text: string): void {
  writeFileSync(join(worktree, file), text);
  git(worktree, "add", "-A");
  git(worktree, "-c", "user.email=a@b.test", "-c", "user.name=agent", "commit", "-qm", `add ${file}`);
}

function deliver(itemId: number, deliveredAt: string): void {
  const runId = createRun(db, { itemId, runtime: "claude" });
  updateRun(db, runId, { state: "finished", endedAt: true, exitCode: 0 });
  insertOutcomeSnapshot(db, {
    itemId, executorRunId: runId, source: "system_recovered", sourceEventSeq: runId, sourceOutputSha256: "a".repeat(64),
    outcome: normalizeOutcomePayload({ summary: `第 ${runId} 次交付`, changes: [], deliverables: [], validations: [] }, { workdir: repo }),
    now: new Date(deliveredAt),
  });
  db.prepare("UPDATE items SET stage='review' WHERE id=?").run(itemId);
}

function fakeGh(): PullRequestRunner & { calls: string[][] } {
  const calls: string[][] = [];
  let body = "";
  return {
    calls,
    async gh(args: string[]) {
      calls.push(args);
      if (args[1] === "list") return { ok: true, stdout: "", stderr: "" };
      if (args[1] === "view") return { ok: true, stdout: `${body}\n`, stderr: "" };
      const at = args.indexOf("--body");
      if (at >= 0) body = args[at + 1]!;
      if (args[1] === "create") return { ok: true, stdout: "https://github.com/acme/repo/pull/12\n", stderr: "" };
      return { ok: true, stdout: "", stderr: "" };
    },
  };
}

// 交付了、PR 已经开着；然后返工交付了一个新的提交，PR 还停在旧提交上。
async function behindPullRequest(gh: PullRequestRunner) {
  const itemId = createItem(db, { title: "优化 code review skill", brief: "b", createdBy: "lead", workdir: repo });
  db.prepare("UPDATE items SET verification_policy='lead_static' WHERE id=?").run(itemId);
  const workspace = prepareRunWorkspaceNowForTesting(db, itemId, { role: "executor", purpose: "execution" }).workspace!;
  commitIn(workspace.path, "plan.md", "# 方案\n");
  deliver(itemId, "2026-10-26T08:00:00.000Z");
  expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ opened: [itemId] });
  const opened = git(remote, "rev-parse", workspace.branch!);
  db.prepare("UPDATE items SET stage='active' WHERE id=?").run(itemId);
  commitIn(workspace.path, "fix.md", "fix\n");
  deliver(itemId, "2026-10-26T09:00:00.000Z");
  const head = git(workspace.path, "rev-parse", "HEAD");
  expect(head).not.toBe(opened);
  return { itemId, workspaceId: workspace.id, worktree: workspace.path, branch: workspace.branch!, opened, head };
}

// 一个还在跑的 Run，挂在工单的工作区上。
function runningOn(itemId: number, workspaceId: number, role: "executor" | "reviewer", purpose: string): number {
  return Number(db.prepare(
    "INSERT INTO runs (item_id, workspace_id, role, runtime, purpose, state) VALUES (?, ?, ?, 'claude', ?, 'running')",
  ).run(itemId, workspaceId, role, purpose).lastInsertRowid);
}

function decisions(itemId: number, name: string): Array<Record<string, unknown>> {
  return listActivities(db, itemId).map((row) => JSON.parse(row.payload)).filter((payload) => payload.decision === name);
}

function inboxOf(itemId: number) {
  return listInbox(db).filter((row) => row.item_id === itemId);
}

describe("a delivery while the branch is occupied still reaches the PR", () => {
  it("pushes the new commit while the reviewer is reading the branch", async () => {
    const gh = fakeGh();
    const { itemId, workspaceId, branch, head } = await behindPullRequest(gh);
    runningOn(itemId, workspaceId, "reviewer", "review");

    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [itemId], failed: [], deferred: [] });
    expect(git(remote, "rev-parse", branch)).toBe(head);
    expect(decisions(itemId, "workspace_pr_auto_failed")).toEqual([]);
  });

  it("waits while a ticket conversation is on the branch, then updates the PR on its own once it ends", async () => {
    const gh = fakeGh();
    const { itemId, workspaceId, branch, opened, head } = await behindPullRequest(gh);
    const conversation = runningOn(itemId, workspaceId, "executor", "conversation");

    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [], failed: [], deferred: [] });
    expect(git(remote, "rev-parse", branch)).toBe(opened);
    expect(decisions(itemId, "workspace_pr_auto_failed")).toEqual([]);

    updateRun(db, conversation, { state: "finished", endedAt: true, exitCode: 0 });
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [itemId], failed: [] });
    expect(git(remote, "rev-parse", branch)).toBe(head);
  });

  it("records a refusal at push time as a retry, tells Lead once that it will retry, and updates the PR on the next sweep", async () => {
    const gh = fakeGh();
    const { itemId, branch, opened, head } = await behindPullRequest(gh);
    const before = inboxOf(itemId).length;

    // 计划时分支空着，动手前的复查看到有执行者开始跑了。
    writers.answers.push(0, 1);
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [], failed: [], deferred: [itemId] });
    expect(git(remote, "rev-parse", branch)).toBe(opened);
    expect(decisions(itemId, "workspace_pr_auto_deferred")).toEqual([expect.objectContaining({ head, step: "update", attempt: 1 })]);
    expect(decisions(itemId, "workspace_pr_auto_failed")).toEqual([]);
    const told = inboxOf(itemId).slice(before);
    expect(told).toHaveLength(1);
    expect(told[0]!.summary).toContain("自动重试");
    expect(told[0]!.summary).toContain("不用手动推送");
    expect(told[0]!.severity).toBe("attention");
    expect(JSON.parse(told[0]!.payload)).toMatchObject({ retrying: true, attempt: 1, maxAttempts: MAX_BUSY_RETRIES });

    // 第二次还被占：再记一笔，不再告诉 Lead。
    writers.answers.push(0, 1);
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ deferred: [itemId] });
    expect(inboxOf(itemId).slice(before)).toHaveLength(1);

    // 分支空出来了：PR 更新到分支最新的提交。
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [itemId], failed: [], deferred: [] });
    expect(git(remote, "rev-parse", branch)).toBe(head);
  });

  it(`gives up after ${MAX_BUSY_RETRIES} tries on the same commit and hands it to Lead as a blocker`, async () => {
    const gh = fakeGh();
    const { itemId, branch, opened, head } = await behindPullRequest(gh);
    const before = inboxOf(itemId).length;

    for (let attempt = 1; attempt < MAX_BUSY_RETRIES; attempt += 1) {
      writers.answers.push(0, 1);
      expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ deferred: [itemId], failed: [] });
    }
    writers.answers.push(0, 1);
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ deferred: [], failed: [itemId] });
    expect(git(remote, "rev-parse", branch)).toBe(opened);
    expect(decisions(itemId, "workspace_pr_auto_failed")).toEqual([expect.objectContaining({ head, attempts: MAX_BUSY_RETRIES })]);
    const told = inboxOf(itemId).slice(before);
    expect(told).toHaveLength(2);
    const blocker = told.at(-1)!;
    expect(blocker.severity).toBe("blocker");
    expect(blocker.summary).toContain("需要人处理");
    expect(blocker.summary).toContain("不再自动重试");
    expect(JSON.parse(blocker.payload)).toMatchObject({ retrying: false, wakeLead: true });

    // 到了上限，同一个提交不再试，也不再告诉 Lead。
    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ updated: [], failed: [], deferred: [] });
    expect(inboxOf(itemId).slice(before)).toHaveLength(2);
  });

  it("says a non-busy failure needs a person and will not be retried", async () => {
    const gh = fakeGh();
    const { itemId, branch } = await behindPullRequest(gh);
    // 维护者在 PR 分支上加了一个提交，返工又改写了历史：系统不覆盖。
    const other = join(dir, "maintainer");
    execFileSync("git", ["clone", "-q", "-b", branch, remote, other]);
    commitIn(other, "theirs.md", "theirs\n");
    git(other, "push", "-q", "origin", branch);
    const worktree = (db.prepare("SELECT path FROM workspaces WHERE owner_item_id=? AND kind='isolated_child'").get(itemId) as { path: string }).path;
    db.prepare("UPDATE items SET stage='active' WHERE id=?").run(itemId);
    git(worktree, "-c", "user.email=a@b.test", "-c", "user.name=agent", "commit", "-q", "--amend", "-m", "rewritten");
    deliver(itemId, "2026-10-26T10:00:00.000Z");

    expect(await syncAutoPullRequests(db, { runner: gh })).toMatchObject({ failed: [itemId] });
    const told = inboxOf(itemId).at(-1)!;
    expect(told.summary).toContain("需要人处理");
    expect(told.summary).toContain("不会再自动重试");
    expect(JSON.parse(told.payload)).toMatchObject({ retrying: false });
  });
});

describe("open_pr on a ticket that already has a PR", () => {
  it("pushes the branch to the PR when the PR is behind, instead of only saying a PR is already open", async () => {
    const gh = fakeGh();
    const { itemId, branch, opened, head } = await behindPullRequest(gh);
    expect(git(remote, "rev-parse", branch)).toBe(opened);

    const outcome = await runTicketAction(db, {
      itemId, action: "open_pr", caller: { kind: "user" }, reason: "PR 落后了，推上去", pullRequestRunner: gh,
    });
    expect(outcome.result).toMatchObject({ pullRequestUrl: "https://github.com/acme/repo/pull/12", updated: true });
    expect(git(remote, "rev-parse", branch)).toBe(head);
    expect(decisions(itemId, "workspace_pr_updated").at(-1)).toMatchObject({ head, reason: "PR 落后了，推上去" });
    expect(gh.calls.filter((args) => args[1] === "create")).toHaveLength(1);

    // PR 已经是分支最新的提交：说明 PR 已经最新，不再推。
    const error = await runTicketAction(db, {
      itemId, action: "open_pr", caller: { kind: "user" }, reason: "再推一次", pullRequestRunner: gh,
    }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(TicketActionError);
    expect((error as Error).message).toContain("已经是分支最新的提交");
  });

  it("pushes the update while the reviewer runs, and refuses while an executor is still committing", async () => {
    const gh = fakeGh();
    const { itemId, workspaceId, branch, opened, head } = await behindPullRequest(gh);
    const executor = runningOn(itemId, workspaceId, "executor", "conversation");
    const refused = await runTicketAction(db, {
      itemId, action: "open_pr", caller: { kind: "user" }, reason: "推上去", pullRequestRunner: gh,
    }).then(() => null, (caught: unknown) => caught);
    expect(refused).toBeTruthy();
    expect(git(remote, "rev-parse", branch)).toBe(opened);

    updateRun(db, executor, { state: "finished", endedAt: true, exitCode: 0 });
    runningOn(itemId, workspaceId, "reviewer", "review");
    await runTicketAction(db, { itemId, action: "open_pr", caller: { kind: "user" }, reason: "推上去", pullRequestRunner: gh });
    expect(git(remote, "rev-parse", branch)).toBe(head);
  });
});
