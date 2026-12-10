// 工作区的释放和清理只经过操作层（ui-actions/ 的 workspace 目标，ui-action-parity plan.md P04）。以前这里测的是
// createWorkspaceActionService().execute：它带着自己的一套规则，路由和 Lead 改走操作层以后没有调用方了，已经删掉。
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import type { OwnerActionSource } from "@pi-lead-child/protocol";
import {
  createItem, createLoopbackBinding, createRun, createTurn, createWorkspace, getWorkspace, openDb, updateRun, type Binding, type Db,
} from "@pi-lead-child/store";
import { provisionWorkspace, releaseWorkspace } from "../src/coordinator/workspace.js";
import { createWorkspaceActionService, workspaceActionBlocker } from "../src/coordinator/workspace-actions.js";
import { ticketDelivery } from "../src/coordinator/delivery.js";
import { runUiAction, UiActionError, type UiActionCaller } from "../src/ui-actions/index.js";

let db: Db;
let dir: string;
let page: Binding;
const SOURCE: OwnerActionSource = { client: "web", deviceName: "Mac 网页", loopback: true, fromThisMachine: true };

beforeEach(() => {
  dir = tempDir("plc-workspace-actions-");
  db = openDb(join(dir, "plc.db"));
  page = createLoopbackBinding(db, { name: "Mac 网页" }).binding;
});

const user = (): UiActionCaller => ({ kind: "user", credential: page, source: SOURCE });
const lead = (turnId: string | null = null): UiActionCaller => ({ kind: "lead", turnId });

function itemId(terminal = true): number {
  const id = createItem(db, { title: "workspace action", brief: "b", createdBy: "user", workdir: "/tmp/action-workspace" });
  if (terminal) db.prepare("UPDATE items SET stage='done' WHERE id=?").run(id);
  return id;
}

function shared(terminal = true): number {
  return createWorkspace(db, { ownerItemId: itemId(terminal), mode: "shared", kind: "primary", path: "/tmp/action-workspace", state: "active" }).id;
}

// 一个真的隔离 worktree，放弃改动以后已经释放：清理会删掉它的目录。
let repos = 0;
async function releasedWorktree(): Promise<{ workspaceId: number; path: string }> {
  const repo = join(dir, `repo-${++repos}`);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "config", "user.email", "plc@example.test"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "PLC Test"]);
  writeFileSync(join(repo, "README.md"), "base\n");
  execFileSync("git", ["-C", repo, "add", "README.md"]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "base"]);
  const owner = createItem(db, { title: "coding", brief: "b", createdBy: "user", workflowKind: "coding", workdir: repo });
  db.prepare("UPDATE items SET stage='done' WHERE id=?").run(owner);
  provisionWorkspace(db, { itemId: owner, mode: "shared" });
  const isolated = provisionWorkspace(db, { itemId: owner, mode: "isolated" });
  await releaseWorkspace(db, isolated.id, { mergeStatus: "abandoned" });
  return { workspaceId: isolated.id, path: isolated.path };
}

const run = (workspaceId: number, action: "release" | "cleanup", caller: UiActionCaller, input?: Record<string, unknown>) =>
  runUiAction(db, { target: { type: "workspace", id: workspaceId }, action, caller, reason: "测试", ...(input ? { input } : {}) });

async function refusal(promise: Promise<unknown>): Promise<UiActionError> {
  const error = await promise.then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(UiActionError);
  return error as UiActionError;
}

describe("workspace actions through the operation layer", () => {
  it("refuses release while the owner item is not terminal", async () => {
    const workspaceId = shared(false);
    expect((await refusal(run(workspaceId, "release", user()))).message).toMatch(/还没结束/);
    expect(getWorkspace(db, workspaceId)!.state).toBe("active");
  });

  it("requires release before cleanup and makes a repeated cleanup a no-op", async () => {
    const workspaceId = shared();
    // 拒绝时写明能走的下一步（#632）：共享工作区先释放，再清理。
    expect((await refusal(run(workspaceId, "cleanup", user()))).message).toMatch(/先释放它，再清理/);
    await run(workspaceId, "release", lead());
    expect((await run(workspaceId, "cleanup", user())).result).toMatchObject({ status: "cleaned", workspace: { state: "archived" } });
    expect((await run(workspaceId, "cleanup", lead())).result).toMatchObject({ status: "already_cleaned" });
  });

  it("leaves releasing an isolated worktree to merge or abandon", async () => {
    const owner = itemId();
    const workspace = createWorkspace(db, {
      ownerItemId: owner, mode: "isolated", kind: "isolated_child", path: "/tmp/isolated-action",
      repoRoot: "/tmp/repo", branch: "plc/test", baseRef: "abc", gitWorktree: true, state: "active",
    });
    expect((await refusal(run(workspace.id, "release", user()))).message).toMatch(/合并.*放弃改动/);
  });

  // 审查 2026-10-26 第 2 条：清理隔离 worktree 不可逆，以前一次 POST 就删掉了，没有确认。
  it("cleans an isolated worktree only with an explicit confirmation, from the page and from Lead", async () => {
    const clicked = await releasedWorktree();
    const notConfirmed = await refusal(run(clicked.workspaceId, "cleanup", user()));
    expect(notConfirmed.code).toBe("needs_confirmation");
    expect(notConfirmed.message).toContain(clicked.path);
    expect(notConfirmed.message).toContain("confirm: true");
    expect([getWorkspace(db, clicked.workspaceId)!.state, existsSync(clicked.path)]).toEqual(["released", true]);
    expect((await run(clicked.workspaceId, "cleanup", user(), { confirm: true })).result).toMatchObject({ status: "cleaned" });
    expect(existsSync(clicked.path)).toBe(false);

    const relayed = await releasedWorktree();
    createTurn(db, { id: "turn-user", originBindingId: page.id, originKind: "paired:companion", userText: "删掉它", state: "streaming" });
    // Lead 在哪一轮都能清理（2026-10-27），但没带 confirm 时什么都不做。
    expect((await refusal(run(relayed.workspaceId, "cleanup", lead()))).code).toBe("needs_confirmation");
    expect((await refusal(run(relayed.workspaceId, "cleanup", lead("turn-user")))).code).toBe("needs_confirmation");
    expect(existsSync(relayed.path)).toBe(true);
    const outcome = await run(relayed.workspaceId, "cleanup", lead("turn-user"), { confirm: true });
    expect(outcome).toMatchObject({ authority: "on_behalf", result: { status: "cleaned" } });
    expect(existsSync(relayed.path)).toBe(false);
  });

  it("does not ask to confirm cleaning a shared workspace", async () => {
    const workspaceId = shared();
    await run(workspaceId, "release", user());
    expect((await run(workspaceId, "cleanup", lead())).result).toMatchObject({ status: "cleaned" });
  });
});

// #632：改动已经在 GitHub 上 squash 合并的隔离 worktree，以前清理说「要先释放」，释放说「用合并或放弃改动收尾」，
// 合并和放弃又说「改动已经合并」，三条路互相指，worktree 永远清不掉。
describe("an isolated worktree whose changes were squash-merged on origin", () => {
  const gitIn = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();

  // 一张已经结束的写代码工单，它的隔离 worktree 上有一个提交。squash 为 true 时，像 GitHub 那样在 origin 上 squash 合并了它：
  // 用户本地的 main 不动，只 fetch。
  function finishedWorktree(squash: boolean): { itemId: number; workspaceId: number; path: string; branch: string; repo: string } {
    const repo = join(dir, `repo-${++repos}`);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    gitIn(repo, "config", "user.email", "plc@example.test");
    gitIn(repo, "config", "user.name", "PLC Test");
    writeFileSync(join(repo, "README.md"), "base\n");
    gitIn(repo, "add", "README.md");
    gitIn(repo, "commit", "-qm", "base");
    const origin = join(dir, `origin-${repos}.git`);
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    gitIn(repo, "remote", "add", "origin", origin);
    gitIn(repo, "push", "-q", "origin", "main");
    gitIn(repo, "fetch", "-q", "origin");
    gitIn(repo, "remote", "set-head", "origin", "main");
    const owner = createItem(db, { title: "coding", brief: "b", createdBy: "user", workflowKind: "coding", workdir: repo });
    provisionWorkspace(db, { itemId: owner, mode: "shared" });
    const isolated = provisionWorkspace(db, { itemId: owner, mode: "isolated" });
    writeFileSync(join(isolated.path, "feature.txt"), "feature\n");
    gitIn(isolated.path, "add", "feature.txt");
    gitIn(isolated.path, "commit", "-qm", "feature");
    if (squash) {
      gitIn(repo, "push", "-q", "origin", `${isolated.branch}:refs/heads/${isolated.branch}`);
      const hub = join(dir, `hub-${repos}`);
      execFileSync("git", ["clone", "-q", origin, hub]);
      gitIn(hub, "fetch", "-q", "origin", isolated.branch!);
      gitIn(hub, "merge", "--squash", "-q", "FETCH_HEAD");
      gitIn(hub, "-c", "user.email=hub@example.test", "-c", "user.name=Hub", "commit", "-qm", "squashed");
      gitIn(hub, "push", "-q", "origin", "main");
      gitIn(repo, "fetch", "-q", "origin");
    }
    db.prepare("UPDATE items SET stage='done' WHERE id=?").run(owner);
    return { itemId: owner, workspaceId: isolated.id, path: isolated.path, branch: isolated.branch!, repo };
  }

  it("cleans it up directly, without merge or abandon, and deletes its merged branch", async () => {
    const worktree = finishedWorktree(true);
    const delivery = await ticketDelivery(db, worktree.itemId);
    expect(delivery.workspace).toMatchObject({ integration: "merged" });
    expect(delivery.actions.merge.available).toBe(false);
    expect(delivery.actions.abandon.available).toBe(false);

    const outcome = await run(worktree.workspaceId, "cleanup", user(), { confirm: true });
    expect(outcome.result).toMatchObject({ status: "cleaned", workspace: { state: "archived", merge_status: "merged" } });
    expect(existsSync(worktree.path)).toBe(false);
    expect(gitIn(worktree.repo, "branch", "--list", worktree.branch)).toBe("");
  });

  it("releases it directly, and then cleans it up", async () => {
    const worktree = finishedWorktree(true);
    expect((await run(worktree.workspaceId, "release", user())).result)
      .toMatchObject({ status: "released", workspace: { state: "released", merge_status: "merged" } });
    expect((await run(worktree.workspaceId, "release", user())).result).toMatchObject({ status: "already_released" });
    expect((await run(worktree.workspaceId, "cleanup", user(), { confirm: true })).result)
      .toMatchObject({ status: "cleaned", workspace: { state: "archived" } });
    expect(existsSync(worktree.path)).toBe(false);
  });

  // 定期清理认出合并以后要等保留期（1 天）才删；这期间工单详情的按钮读库里记下的 merge_status。
  it("offers release and cleanup on the ticket once the merge is recorded", async () => {
    const worktree = finishedWorktree(true);
    const control = () => createWorkspaceActionService(db).controlForItem(worktree.itemId);
    expect(control()).toMatchObject({ id: worktree.workspaceId, mergeStatus: "pending", availableActions: [] });
    // 交付视图认出合并时记下来，不用等下一次定期清理。
    await ticketDelivery(db, worktree.itemId);
    expect(control()).toMatchObject({ mergeStatus: "merged", availableActions: ["release", "cleanup"] });
    // 记下以后再打开交付，照样写合进了哪个分支。
    expect((await ticketDelivery(db, worktree.itemId)).workspace).toMatchObject({ integration: "merged", mergedInto: "origin/main" });
  });

  it("refuses an unmerged worktree and names merge or abandon as the next step; nothing changes", async () => {
    const worktree = finishedWorktree(false);
    const delivery = await ticketDelivery(db, worktree.itemId);
    expect(delivery.actions.abandon.available).toBe(true);
    for (const action of ["release", "cleanup"] as const) {
      const refused = await refusal(run(worktree.workspaceId, action, user(), action === "cleanup" ? { confirm: true } : undefined));
      expect(refused.code).toBe("unavailable");
      expect(refused.message).toContain("1 个没合并的提交");
      expect(refused.message).toMatch(/「合并」.*「放弃改动」/);
      expect(refused.message).not.toMatch(/先释放/);
    }
    expect(getWorkspace(db, worktree.workspaceId)).toMatchObject({ state: "active", merge_status: "pending" });
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("refuses when the branch got a new commit after the merge was recorded, and deletes nothing", async () => {
    const worktree = finishedWorktree(true);
    db.prepare("UPDATE workspaces SET merge_status='merged' WHERE id=?").run(worktree.workspaceId);
    writeFileSync(join(worktree.path, "later.txt"), "later\n");
    gitIn(worktree.path, "add", "later.txt");
    gitIn(worktree.path, "commit", "-qm", "later");

    const refused = await refusal(run(worktree.workspaceId, "cleanup", user(), { confirm: true }));
    expect(refused.code).toBe("unavailable");
    // 数的是用户的 HEAD 没有的提交：本地 main 没拉 origin，squash 合并过的那个也算在内。
    expect(refused.message).toMatch(/\d+ 个没合并的提交.*「合并」.*「放弃改动」/);
    expect(getWorkspace(db, worktree.workspaceId)!.state).toBe("active");
    expect(existsSync(worktree.path)).toBe(true);
  });

  it("says what to do next when the ticket has not ended or an execution still runs", () => {
    const worktree = finishedWorktree(true);
    const workspace = getWorkspace(db, worktree.workspaceId)!;
    db.prepare("UPDATE items SET stage='review' WHERE id=?").run(worktree.itemId);
    expect(workspaceActionBlocker(db, workspace, "cleanup")).toMatch(/工单完成或取消以后才能清理/);
    db.prepare("UPDATE items SET stage='active' WHERE id=?").run(worktree.itemId);
    updateRun(db, createRun(db, { itemId: worktree.itemId, workspaceId: workspace.id, runtime: "claude" }), { state: "running" });
    db.prepare("UPDATE items SET stage='done' WHERE id=?").run(worktree.itemId);
    expect(workspaceActionBlocker(db, workspace, "release")).toMatch(/等它结束再释放/);
  });
});
