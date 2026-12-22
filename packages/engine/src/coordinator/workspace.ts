import { AsyncLocalStorage } from "node:async_hooks";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { mkdtemp, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "@pi-lead-child/store";
import { addActivity, addInbox, getItem } from "@pi-lead-child/store";
import type { Actor, Workspace, WorkspaceKind, WorkspaceMode, WorkspaceState } from "@pi-lead-child/core";
import { removeTree, waitForHostIdle } from "@pi-lead-child/core";
import {
  createWorkspace, getWorkspace, listWorkspaces, resolveWorkspace, transitionWorkspace,
} from "@pi-lead-child/store";
import { repositoryIdentity, warmRepositoryIdentity } from "./project-resolver.js";
import {
  chooseWorktreeBase, chooseWorktreeBaseAsync, fetchOrigin, originDefaultBranchAsync, recordWorktreeBase, workspaceTarget, type WorktreeBase,
} from "./workspace-remote.js";
import { workspaceContentHash } from "./workspace-integrity.js";
import { sweepRunTempDirs } from "./run-temp-sweep.js";
import { readPullRequestStateWithGh, workspacePullRequestUrl, type PullRequestStateReader } from "./pull-request-state.js";
import { startWorktreeDependencies } from "./worktree-dependencies.js";
import { createCheckpointDomainService } from "./checkpoints.js";
import { MAX_ARTIFACT_BYTES, openArtifactContentAsync, stageArtifactAsync } from "@pi-lead-child/store";

const execFileAsync = promisify(execFile);

export interface ProvisionWorkspaceInput {
  itemId: number;
  mode: WorkspaceMode;
  kind?: WorkspaceKind;
  sourceWorkspaceId?: number;
  sourceRunId?: number;
  path?: string;
  branchHint?: string;
}

export interface WorkspaceReconcileResult {
  checked: number;
  recovered: number;
  failed: number;
}

export interface WorkspaceCleanupChecks {
  ownerTerminal: boolean; noActiveRuns: boolean; snapshotPersisted: boolean;
  contentMatchesSnapshot: boolean; commitsCovered: boolean; retentionElapsed: boolean;
}

export interface WorkspaceSweepResult {
  checked: number;
  released: number;
  /** Workspaces the sweep could not release. They keep their state; the next sweep tries again. */
  failed: Array<{ workspaceId: number; error: string }>;
}

// Cleanup deletes only git worktrees that plc created (cleanupWorkspace). Any other workspace is
// the user's own directory, often the main checkout with node_modules. The content hash of such a
// directory protects nothing, and computing it read the whole tree on the daemon main thread.
// Its release snapshot records this marker, and cleanup does not compare its content.
const CONTENT_NOT_HASHED = "not-hashed:not-a-plc-worktree";

function hashesContent(workspace: Workspace): boolean {
  return Boolean(workspace.git_worktree && workspace.repo_root);
}

function databaseDataDir(db: Db): string | null {
  return db.name === ":memory:" ? null : dirname(db.name);
}

// The snapshot records where the branch was. Its bundle holds only the branch's own commits
// (HEAD ^base_ref): the base history is already in the user's repository, and a whole-history
// bundle of a large repository exceeded the artifact limit, so merge and abandon failed (#188).
// Nothing reads the bundle back. When there is no new commit, or the bundle would exceed the
// limit, or git cannot make it, the snapshot keeps only the metadata. Abandon keeps the branch
// and merge puts its commits into the user's branch, so no change depends on the bundle.
async function buildWorkspaceSnapshot(db: Db, workspace: Workspace, contentHash: string): Promise<Buffer> {
  if (!workspace.git_worktree || !workspace.repo_root || !workspace.base_ref) {
    return Buffer.from(JSON.stringify({ version: 1, workspaceId: workspace.id, contentHash }), "utf8");
  }
  const metadata = {
    version: 1,
    workspaceId: workspace.id,
    contentHash,
    head: await git(["rev-parse", "HEAD"], workspace.path),
    baseRef: workspace.base_ref,
    branch: workspace.branch,
  };
  const withoutBundle = (bundleOmitted: "no_new_commits" | "too_large" | "unavailable", detail: Record<string, unknown> = {}) =>
    Buffer.from(JSON.stringify({ ...metadata, bundle: null, bundleOmitted, ...detail }), "utf8");
  const bundleDir = await mkdtemp(join(tmpdir(), "plc-workspace-bundle-"));
  const bundlePath = join(bundleDir, "workspace.bundle");
  try {
    let commits: number;
    try {
      commits = Number(await git(["rev-list", "--count", `${workspace.base_ref}..HEAD`], workspace.path));
      if (commits > 0) await git(["bundle", "create", bundlePath, "HEAD", `^${workspace.base_ref}`], workspace.path);
    } catch (error) {
      return withoutBundle("unavailable", { error: error instanceof Error ? error.message.slice(0, 500) : String(error) });
    }
    if (commits === 0) return withoutBundle("no_new_commits");
    // base64 makes the bundle 4/3 as large. Check the size before reading a large file into memory.
    const bundleBytes = (await stat(bundlePath)).size;
    if (Math.ceil(bundleBytes / 3) * 4 > MAX_ARTIFACT_BYTES) return withoutBundle("too_large", { commits, bundleBytes });
    const content = Buffer.from(JSON.stringify({ ...metadata, commits, bundle: (await readFile(bundlePath)).toString("base64") }), "utf8");
    return content.length > MAX_ARTIFACT_BYTES ? withoutBundle("too_large", { commits, bundleBytes }) : content;
  } finally {
    // 临时目录里只有一个 bundle 文件：逐个删，不递归删目录（宿主隔离的架构测试）。
    await rm(bundlePath, { force: true });
    await rmdir(bundleDir).catch(() => undefined);
  }
}

async function persistWorkspaceSnapshot(db: Db, workspace: Workspace, contentHash: string, dataDir: string | null): Promise<number | null> {
  if (!dataDir) return null;
  const item = getItem(db, workspace.owner_item_id);
  if (!item?.workdir || !existsSync(item.workdir)) return null;
  const relativePath = `.plc-workspace-snapshot-${workspace.id}-${randomUUID()}.json`;
  const temporaryPath = join(item.workdir, relativePath);
  const content = await buildWorkspaceSnapshot(db, workspace, contentHash);
  await writeFile(temporaryPath, content, { flag: "wx", mode: 0o600 });
  let staged;
  try {
    // 快照最大 25 MB：复制、哈希和核对都是异步的，提交事务里只核对文件身份（lead-scheduler P0b）。
    staged = await stageArtifactAsync(db, {
      dataDir, itemId: workspace.owner_item_id, runId: null,
      ref: `workspace-snapshot:${workspace.id}`,
      name: `workspace-${workspace.id}-snapshot.json`, kind: "workspace_snapshot",
      mediaType: "application/json", description: "Immutable workspace cleanup snapshot",
      relativePath,
    });
    await staged.prepareCommit();
    const result = createCheckpointDomainService({ db }).recordSystemCheckpoint({
      itemId: workspace.owner_item_id, kind: "milestone", title: "Workspace snapshot persisted",
      summary: `Workspace #${workspace.id} cleanup snapshot persisted as an immutable artifact.`,
      artifactRefs: [staged.ref], idempotencyKey: `workspace-snapshot:${workspace.id}:${contentHash}`,
      stagedArtifacts: [staged],
    });
    return (db.prepare("SELECT id FROM artifacts WHERE checkpoint_id=? AND ref=?")
      .get(result.checkpoint.id, staged.ref) as { id: number }).id;
  } finally {
    await rm(temporaryPath, { force: true });
  }
}

// 工作区的收尾（合并、放弃、释放、清理、删临时检出、清理扫描）里的 git 都在子进程里跑，不占住 daemon 的主线程。
// 以前同步跑：删一个 1.4 GB 的 worktree、合并、打包快照时 daemon 停住，网页断线（2026-11-03）。
async function git(args: string[], cwd?: string, timeout = 10_000): Promise<string> {
  const { stdout } = await execFileAsync("git", cwd ? ["-C", cwd, ...args] : args, { encoding: "utf8", timeout });
  return stdout.trim();
}

// 同一个工作区的收尾一次只做一件：改成异步以后，等 git 的时候清理扫描、用户的合并、Run 结束时删检出可能同时来。
// 已经拿着这个工作区的调用（例如合并里面的释放）直接接着做，不再排队。
const workspaceQueues = new Map<number, Promise<unknown>>();
const heldWorkspaces = new AsyncLocalStorage<ReadonlySet<number>>();

export async function withWorkspaceLock<T>(id: number, work: () => Promise<T>): Promise<T> {
  const held = heldWorkspaces.getStore();
  if (held?.has(id)) return work();
  const previous = workspaceQueues.get(id) ?? Promise.resolve();
  const current = previous.catch(() => undefined)
    .then(() => heldWorkspaces.run(new Set([...(held ?? []), id]), work));
  workspaceQueues.set(id, current);
  try {
    return await current;
  } finally {
    if (workspaceQueues.get(id) === current) workspaceQueues.delete(id);
  }
}

function assertNoActiveRuns(db: Db, id: number): void {
  if (activeRunCount(db, id) !== 0) throw new Error(`workspace #${id} still has active runs`);
}

// git worktree remove deletes the whole directory, ignored files such as node_modules included.
// A 1.4 GB worktree took longer than the 10 s of git(): git was killed half way, the row stayed
// failed and the next cleanup saw the half-deleted tree as unrecorded changes (#191).
export const WORKTREE_REMOVE_TIMEOUT_MS = 10 * 60_000;

// A killed git worktree remove leaves only deletions of tracked files (" D" in git status), or a
// directory whose .git file is already gone. Those files are in HEAD, which is on the branch, so
// removing the rest loses nothing. Only plc's removal deletes the .git file of a plc worktree.
async function removalInterrupted(workspace: Workspace): Promise<boolean> {
  if (!existsSync(join(workspace.path, ".git"))) return true;
  // Not git(): its trim() would eat the leading space of the first " D" line.
  const { stdout } = await execFileAsync("git", ["-C", workspace.path, "status", "--porcelain", "--untracked-files=normal"], {
    encoding: "utf8", timeout: 10_000,
  });
  const lines = stdout.split("\n").filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.startsWith(" D "));
}

// Deleting a worktree takes minutes when it holds node_modules (2026-11-03: about 9 minutes for #190 and
// #191). plc does not delete in place, so the merge or cleanup that asked for it does not wait: it renames
// the directory into <repo>.plc-workspaces/.trash (same disk, so the rename is instant), removes git's
// registration, and deletes the renamed directory in the background. A daemon that stops half way
// leaves the rest in .trash; the next sweep deletes it (deleteWorktreeTrash).
//
// The delete runs in a child process (core's removeTree: rm -rf at background I/O priority), never with
// fs.promises.rm in the daemon. On 2026-11-09 an in-process rm of a retired worktree filled Node's I/O
// threadpool for 9–14 minutes, and Lead, in the same process, could not send its next model request.
// At most two deletes run at a time; the rest wait in the queue.
export const WORKTREE_TRASH_DIR = ".trash";
const pendingDeletions = new Map<string, Promise<void>>();
const BACKGROUND_DELETE_SLOTS = 2;
let backgroundDeletesRunning = 0;
const backgroundDeleteQueue: Array<() => void> = [];

async function backgroundDeleteSlot<T>(work: () => Promise<T>): Promise<T> {
  if (backgroundDeletesRunning >= BACKGROUND_DELETE_SLOTS) {
    await new Promise<void>((resolveSlot) => { backgroundDeleteQueue.push(resolveSlot); });
  }
  backgroundDeletesRunning += 1;
  try {
    return await work();
  } finally {
    backgroundDeletesRunning -= 1;
    backgroundDeleteQueue.shift()?.();
  }
}

function deleteInBackground(path: string): void {
  if (pendingDeletions.has(path)) return;
  // 没有人在等这次删除：开始以前等 Lead 空闲（lead-scheduler spec D8，P4；daemon 装的闸门，没装时马上放行）。
  // 已经开始的 rm 照常跑完，下一个再等。
  const deletion = backgroundDeleteSlot(async () => {
    await waitForHostIdle("worktree-delete", basename(path));
    await removeTree(path, { kind: "worktree-delete", label: basename(path) });
  })
    .catch(() => { /* the next sweep tries again */ })
    .finally(() => { pendingDeletions.delete(path); });
  pendingDeletions.set(path, deletion);
}

/** Resolves when the background deletions that have started are done. The daemon does not wait for them. */
export async function worktreeDeletionsSettled(): Promise<void> {
  while (pendingDeletions.size) await Promise.allSettled([...pendingDeletions.values()]);
}

// Moves a plc worktree out of its place into the trash of its container, removes git's registration and
// deletes it in the background. The caller has checked that the content is recorded or not needed.
// Returns false when the rename fails (for example another disk is mounted there): the caller then
// deletes in place, as before.
async function retireWorktree(path: string, repoRoot: string): Promise<boolean> {
  const trash = join(workspaceRootFor(repoRoot), WORKTREE_TRASH_DIR);
  const target = join(trash, `${basename(path)}-${Date.now()}-${randomUUID().slice(0, 8)}`);
  try {
    mkdirSync(trash, { recursive: true });
    renameSync(path, target);
  } catch {
    return false;
  }
  // The directory is gone from its place: git worktree remove --force deletes only the registration.
  try {
    await git(["worktree", "remove", "--force", path], repoRoot);
  } catch {
    try { await git(["worktree", "prune"], repoRoot); } catch { /* the next sweep prunes */ }
  }
  deleteInBackground(target);
  return true;
}

/** Starts deleting what a stopped daemon left in a container's trash. */
function deleteWorktreeTrash(container: string): void {
  const trash = join(container, WORKTREE_TRASH_DIR);
  if (!existsSync(trash)) return;
  for (const name of readdirSync(trash)) deleteInBackground(join(trash, name));
}

// Deletes the worktree directory and git's registration of it. The caller has checked that the
// content is recorded. A worktree whose removal was interrupted is removed with --force: git's own
// check would refuse the half-deleted tree. beforeRemove runs right before anything is deleted: the
// checks above awaited git, and a Run may have started on the worktree in the meantime.
async function removeWorktreeDirectory(workspace: Workspace, beforeRemove: () => void): Promise<void> {
  const repoRoot = workspace.repo_root ?? undefined;
  if (!existsSync(workspace.path)) {
    // When the directory is gone, git worktree remove --force deletes only the registration.
    beforeRemove();
    try { await git(["worktree", "remove", "--force", workspace.path], repoRoot); } catch { /* not registered */ }
    return;
  }
  const interrupted = await removalInterrupted(workspace);
  if (!interrupted && await git(["status", "--porcelain"], workspace.path)) {
    throw new Error("workspace has unrecorded changes; snapshot or merge before cleanup");
  }
  beforeRemove();
  if (insideWorkspaceRoot(workspace) && await retireWorktree(workspace.path, workspace.repo_root!)) return;
  // A worktree outside plc's container (older rows), or one that could not be moved: git deletes it in place.
  try {
    await git(["worktree", "remove", ...(interrupted ? ["--force"] : []), workspace.path], repoRoot, WORKTREE_REMOVE_TIMEOUT_MS);
  } catch (error) {
    // git stopped half way, or does not accept a directory whose .git file is gone. What is left is
    // part of the content checked above, so delete the rest here instead of failing on every retry.
    if (!insideWorkspaceRoot(workspace) || (existsSync(workspace.path) && !(await removalInterrupted(workspace)))) throw error;
    await removeTree(workspace.path, { kind: "worktree-delete", label: `workspace #${workspace.id}`, priority: "utility" });
    await git(["worktree", "prune"], repoRoot);
  }
}

/** plc 为一个仓库建的 worktree 都放在仓库旁边的这个目录里。清理扫描在这里找没有登记的孤儿目录。 */
export function workspaceRootFor(repoRoot: string): string {
  return join(dirname(repoRoot), `${basename(repoRoot)}.plc-workspaces`);
}

/** PR 评审的临时检出（workspace-policy.ts）：kind=experiment 的 plc worktree。它只属于一个 Run，Run 结束就删。 */
export function isDisposableCheckout(workspace: Pick<Workspace, "kind" | "git_worktree">): boolean {
  return workspace.kind === "experiment" && Boolean(workspace.git_worktree);
}

function insideWorkspaceRoot(workspace: Workspace): boolean {
  if (!workspace.repo_root) return false;
  const root = resolve(workspaceRootFor(workspace.repo_root));
  return resolve(workspace.path).startsWith(`${root}${sep}`);
}

function existingAncestor(path: string): string {
  let current = resolve(path);
  while (!existsSync(current) && dirname(current) !== current) current = dirname(current);
  return current;
}

function safeBranchHint(value: string): string {
  const branch = value.trim();
  if (!branch || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("/") || branch.endsWith("/")) {
    throw new Error("workspace branch hint is invalid");
  }
  return branch;
}

// 工单的 workdir 可以写成 ~/...（Lead 和用户都这样写），先展开成家目录再判断。
function assertAbsolutePath(value: string, field: string): string {
  const trimmed = value.trim();
  const expanded = trimmed === "~" ? homedir() : trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(2)) : trimmed;
  if (!expanded || !isAbsolute(expanded)) throw new Error(`${field} must be absolute`);
  return resolve(expanded);
}

function sourceWorkspace(db: Db, input: ProvisionWorkspaceInput): Workspace {
  const source = input.sourceWorkspaceId !== undefined
    ? getWorkspace(db, input.sourceWorkspaceId)
    : resolveWorkspace(db, input.itemId)?.workspace;
  if (!source) throw new Error(`no source workspace for item #${input.itemId}`);
  if (["released", "cleaning", "cleaned", "archived", "failed", "blocked"].includes(source.state)) {
    throw new Error(`source workspace #${source.id} is unavailable in state ${source.state}`);
  }
  return source;
}

function existingWorkspaceForOwner(db: Db, ownerItemId: number, kind: WorkspaceKind): Workspace | undefined {
  return listWorkspaces(db, { ownerItemId }).find((workspace) =>
    workspace.kind === kind && !["cleaned", "archived"].includes(workspace.state));
}

function markWorkspacePath(db: Db, workspace: Workspace): void {
  db.prepare("UPDATE items SET workdir=?, updated_at=datetime('now') WHERE id=?")
    .run(workspace.path, workspace.owner_item_id);
}

export function provisionWorkspace(db: Db, input: ProvisionWorkspaceInput): Workspace {
  const item = getItem(db, input.itemId);
  if (!item) throw new Error(`item ${input.itemId} not found`);
  const kind = input.kind ?? (input.mode === "isolated" ? "isolated_child" : "primary");

  if (input.mode !== "shared") {
    const started = startIsolatedWorkspace(db, input, kind);
    if (!started.checkout) return started.workspace;
    try {
      execFileSync("git", worktreeAddArgs(started), { encoding: "utf8", timeout: WORKTREE_ADD_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      throw failProvisioning(db, input.itemId, started.workspace, error);
    }
    return finishIsolatedWorkspace(db, started);
  }

  const existing = existingWorkspaceForOwner(db, input.itemId, kind);
  // 共享工作区就是用户自己的目录，准备它不需要做任何事。所以 failed 或 blocked 的共享工作区
  // 重新准备时直接回到 active，和 isolated 工作区的重新准备一样。旧版本在 Run 启动失败时
  // 会把它标成 failed（工单 79），preflight 的 blocker 要人重建工作区，靠的就是这一步。
  if (existing && (existing.state === "failed" || existing.state === "blocked")) {
    transitionWorkspace(db, existing.id, "provisioning");
    return transitionWorkspace(db, existing.id, "active");
  }
  if (existing) return existing;
  const path = input.path ?? item.workdir;
  if (!path) throw new Error(`shared workspace for item #${input.itemId} requires an explicit path`);
  const workspace = createWorkspace(db, {
    ownerItemId: input.itemId, mode: "shared", kind, path: assertAbsolutePath(path, "workspace path"),
    projectId: item.project_id, state: "active", sourceItemId: input.itemId, sourceRunId: input.sourceRunId,
  });
  markWorkspacePath(db, workspace);
  return workspace;
}

/**
 * provisionWorkspace 的异步版：git worktree add 在子进程里跑，不占住 daemon 的事件循环（2026-11-03）。
 * 大仓库的检出要十几秒：同步跑的时候 Slack 收不到 pong 判定连接已断，Companion 也掉线，派发的工具调用一直等着。
 * Run 的工作区（workspace-policy.ts 的 prepareRunWorkspace）用它。共享工作区不碰 git，和同步版一样。
 */
export async function provisionWorkspaceAsync(db: Db, input: ProvisionWorkspaceInput): Promise<Workspace> {
  if (input.mode === "shared") return provisionWorkspace(db, input);
  if (!getItem(db, input.itemId)) throw new Error(`item ${input.itemId} not found`);
  const kind = input.kind ?? "isolated_child";
  // 同一个主人的同一种工作区一次只准备一个：子工单和父工单共用一个 worktree，Lead 一口气派出的两张会同时来。
  // 后来的等前一个建完，再拿到它。
  const key = `${input.itemId}:${kind}`;
  const previous = provisioningByOwner.get(key);
  const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(async () => {
    const started = await startIsolatedWorkspaceAsync(db, input, kind);
    if (!started.checkout) return started.workspace;
    try {
      await execFileAsync("git", worktreeAddArgs(started), { encoding: "utf8", timeout: WORKTREE_ADD_TIMEOUT_MS });
    } catch (error) {
      throw failProvisioning(db, input.itemId, started.workspace, error);
    }
    return finishIsolatedWorkspace(db, started);
  });
  provisioningByOwner.set(key, current);
  try {
    return await current;
  } finally {
    if (provisioningByOwner.get(key) === current) provisioningByOwner.delete(key);
  }
}

const provisioningByOwner = new Map<string, Promise<Workspace>>();

// 大仓库的检出要几十秒：默认的 10 秒会让它中途失败，留下半个目录（审查 2026-10-19 第 7 条）。
const WORKTREE_ADD_TIMEOUT_MS = 120_000;

interface StartedIsolatedWorkspace {
  workspace: Workspace;
  repoRoot: string;
  // true：工作区停在 provisioning，还要 git worktree add 建出目录。false：现成的 worktree，直接用。
  checkout: boolean;
}

// startIsolatedWorkspace 的异步版：仓库身份和新 worktree 的基线先在子进程里查好（git-facts.ts、workspace-remote.ts），
// 库里的那一半照旧同步做。调用方（provisionWorkspaceAsync）按工作区的主人排了队，查好以后到建行之间不会有别的准备插进来。
async function startIsolatedWorkspaceAsync(
  db: Db, input: ProvisionWorkspaceInput, kind: WorkspaceKind,
): Promise<StartedIsolatedWorkspace> {
  const source = sourceWorkspace(db, input);
  const sourceDir = existingAncestor(source.path);
  let base: WorktreeBase | undefined;
  if (!source.repo_root) await warmRepositoryIdentity(sourceDir);
  const repoRoot = source.repo_root ?? repositoryIdentity(sourceDir)?.root;
  if (repoRoot && !source.base_ref && !existingWorkspaceForOwner(db, input.itemId, kind)) {
    base = await chooseWorktreeBaseAsync(repoRoot, sourceDir);
  }
  return startIsolatedWorkspace(db, input, kind, base);
}

// 隔离 worktree 在库里的那一半：找到或建好工作区的行，停在 provisioning。检出（git worktree add）由调用方做。
// chosen：异步版已经选好的基线。没给时在这里同步选（只有测试用的同步 provisionWorkspace 走这条路）。
function startIsolatedWorkspace(
  db: Db, input: ProvisionWorkspaceInput, kind: WorkspaceKind, chosen?: WorktreeBase,
): StartedIsolatedWorkspace {
  const source = sourceWorkspace(db, input);
  // 来源路径可以是 child 要新建的目录（还不存在）：按它最近的已存在的上级目录找仓库。
  const sourceDir = existingAncestor(source.path);
  const identity = source.repo_root
    ? { root: source.repo_root }
    : repositoryIdentity(sourceDir);
  if (!identity) throw new Error(`isolated workspace requires a git repository at ${source.path}`);
  const repoRoot = identity.root;
  const existing = existingWorkspaceForOwner(db, input.itemId, kind);
  // 新切的 worktree 基于 origin 的默认分支（workspace-remote.ts，2026-10-29），不是用户 checkout 当前停的分支。
  // 已经有的 worktree 沿用它原来的基线：只在来源明确写了基线、又和它不一样时才算不对。
  const chosenBase = existing
    ? null
    : source.base_ref ? { ref: source.base_ref, branch: null } : chosen ?? chooseWorktreeBase(repoRoot, sourceDir);
  const baseRef = chosenBase?.ref ?? existing!.base_ref;
  let workspace: Workspace;
  if (existing) {
    workspace = existing;
    if (workspace.repo_root !== repoRoot || (source.base_ref && workspace.base_ref !== source.base_ref)) {
      throw new Error(`workspace #${workspace.id} has incompatible git provenance`);
    }
    if (workspace.state === "active" || workspace.state === "idle" || workspace.state === "review_hold") {
      // 以前建的 worktree 可能还没有依赖：已经有时只检查原生程序；没有时 daemon 不在沙箱外装（reused），让执行者在沙箱里装。
      prepareDependencies(db, workspace, repoRoot, true);
      return { workspace, repoRoot, checkout: false };
    }
    if (workspace.state === "failed" || workspace.state === "blocked") {
      workspace = transitionWorkspace(db, workspace.id, "provisioning");
    } else if (workspace.state === "requested") {
      workspace = transitionWorkspace(db, workspace.id, "provisioning");
    }
  } else {
    const branch = input.branchHint
      ? safeBranchHint(input.branchHint)
      : `plc/item-${input.itemId}-${randomUUID().slice(0, 8)}`;
    const workspaceRoot = workspaceRootFor(repoRoot);
    mkdirSync(workspaceRoot, { recursive: true });
    const path = input.path
      ? assertAbsolutePath(input.path, "workspace path")
      : join(workspaceRoot, `item-${input.itemId}-${randomUUID().slice(0, 8)}`);
    workspace = createWorkspace(db, {
      ownerItemId: input.itemId, mode: "isolated", kind, path, repoRoot, branch, baseRef,
      gitWorktree: true, sourceItemId: input.itemId, sourceRunId: input.sourceRunId,
      reusedFromWorkspaceId: input.sourceWorkspaceId ?? source.id, state: "requested", mergeStatus: "pending",
    });
    if (chosenBase) recordWorktreeBase(db, workspace, chosenBase);
    workspace = transitionWorkspace(db, workspace.id, "provisioning");
  }
  try {
    if (existsSync(workspace.path)) throw new Error(`workspace path already exists: ${workspace.path}`);
    mkdirSync(dirname(workspace.path), { recursive: true });
  } catch (error) {
    throw failProvisioning(db, input.itemId, workspace, error);
  }
  return { workspace, repoRoot, checkout: true };
}

function worktreeAddArgs(started: StartedIsolatedWorkspace): string[] {
  const { workspace, repoRoot } = started;
  return ["-C", repoRoot, "worktree", "add", "-b", workspace.branch!, workspace.path, workspace.base_ref!];
}

function finishIsolatedWorkspace(db: Db, started: StartedIsolatedWorkspace): Workspace {
  const workspace = transitionWorkspace(db, started.workspace.id, "active");
  markWorkspacePath(db, workspace);
  prepareDependencies(db, workspace, started.repoRoot);
  return workspace;
}

// 检出失败：还停在 provisioning 或 requested 的工作区记成 failed，返回给调用方抛出的错误。
function failProvisioning(db: Db, itemId: number, workspace: Workspace, error: unknown): Error {
  const current = getWorkspace(db, workspace.id);
  if (current && (current.state === "provisioning" || current.state === "requested")) {
    transitionWorkspace(db, current.id, "failed");
  }
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`workspace provisioning failed for item #${itemId}: ${message}`);
}

// 在后台把用户 checkout 的依赖克隆进 worktree（worktree-dependencies.ts）。执行者启动前会等它（children/manager.ts）。
// 做完记一条活动：克隆了哪些、没做的原因或者出错的原因。
function prepareDependencies(db: Db, workspace: Workspace, source: string, reused = false): void {
  if (!existsSync(workspace.path)) return;
  void startWorktreeDependencies(source, workspace.path, (result, { durationMs }) => {
    // 装好（installedWith）和缺原生程序也记一条：以前 npm ci 装成功不留记录，没法回头看装一次花多久（#502）。
    if (!result.cloned.length && !result.error && !result.fallbackReason && !result.selectionNote
      && !result.installedWith && !result.rebuildError) return;
    addActivity(db, {
      itemId: workspace.owner_item_id, actor: "system", kind: "decision",
      payload: {
        decision: "workspace_dependencies", workspaceId: workspace.id, cloned: result.cloned, error: result.error,
        ...(result.installedWith ? { installedWith: result.installedWith } : {}),
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        ...(result.selectionNote ? { selectionNote: result.selectionNote } : {}),
        ...(result.rebuildError ? { rebuildError: result.rebuildError } : {}),
        ...(result.rebuildCommand ? { rebuildCommand: result.rebuildCommand } : {}),
        durationMs,
      },
    });
  }, { reused });
}

function activeRunCount(db: Db, workspaceId: number): number {
  return (db.prepare(
    "SELECT COUNT(*) AS n FROM runs WHERE workspace_id=? AND state IN ('starting','running','paused')",
  ).get(workspaceId) as { n: number }).n;
}

export function releaseWorkspace(
  db: Db, id: number, options: { mergeStatus?: "merged" | "abandoned"; dataDir?: string } = {},
): Promise<Workspace> {
  return withWorkspaceLock(id, () => releaseWorkspaceNow(db, id, options));
}

async function releaseWorkspaceNow(
  db: Db, id: number, options: { mergeStatus?: "merged" | "abandoned"; dataDir?: string },
): Promise<Workspace> {
  const workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  if (activeRunCount(db, id) !== 0) throw new Error(`workspace #${id} still has active runs`);
  const owner = getItem(db, workspace.owner_item_id);
  if (!owner || !["done", "cancelled"].includes(owner.stage)) {
    throw new Error(`workspace #${id} owner item must be terminal (done or cancelled)`);
  }
  if (["released", "cleaning", "cleaned", "archived"].includes(workspace.state)) return workspace;
  // blocked：合并冲突以后，用户解决了冲突（或者决定放弃），这里收尾。
  if (!["active", "idle", "review_hold", "pending_integration", "blocked"].includes(workspace.state)) {
    throw new Error(`workspace #${id} cannot be released from state ${workspace.state}`);
  }
  if (workspace.mode === "isolated" && !["merged", "abandoned"].includes(options.mergeStatus ?? workspace.merge_status)) {
    if (workspace.state !== "pending_integration") {
      db.prepare("UPDATE workspaces SET merge_status='pending' WHERE id=?").run(id);
      return transitionWorkspace(db, id, "pending_integration");
    }
    throw new Error(`isolated workspace #${id} requires an explicit merge decision`);
  }
  const mergeStatus = workspace.mode === "isolated" ? options.mergeStatus : undefined;
  if (mergeStatus === "merged" && workspace.merge_status !== "merged") {
    throw new Error(`isolated workspace #${id} is not merged; use integrateWorkspace first`);
  }
  // The snapshot comes first. When it fails, nothing below is written: merge_status and state stay
  // as they were, and the same call can run again (#188: a failed snapshot left merge_status=abandoned
  // with the workspace not released).
  const contentHash = hashesContent(workspace) ? await workspaceContentHash(workspace) : CONTENT_NOT_HASHED;
  const artifactId = await persistWorkspaceSnapshot(db, workspace, contentHash, options.dataDir ?? databaseDataDir(db));
  return db.transaction(() => {
    // 快照是异步做的：这期间可能有 Run 用上了这个工作区（例如工单对话）。那样不释放，下一次再试。
    assertNoActiveRuns(db, id);
    if (mergeStatus) db.prepare("UPDATE workspaces SET merge_status=? WHERE id=?").run(mergeStatus, id);
    db.prepare(`INSERT INTO workspace_cleanup_snapshots (workspace_id, content_hash, artifact_id) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id) DO UPDATE SET content_hash=excluded.content_hash, artifact_id=excluded.artifact_id, captured_at=datetime('now')`)
      .run(id, contentHash, artifactId);
    return transitionWorkspace(db, id, "released");
  })();
}

export async function workspaceCleanupChecks(db: Db, id: number, now = new Date()): Promise<WorkspaceCleanupChecks> {
  const workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  const owner = getItem(db, workspace.owner_item_id);
  const snapshot = db.prepare("SELECT content_hash, artifact_id FROM workspace_cleanup_snapshots WHERE workspace_id=?")
    .get(id) as { content_hash: string; artifact_id: number | null } | undefined;
  let artifactAvailable = snapshot?.artifact_id === null || snapshot?.artifact_id === undefined;
  if (snapshot?.artifact_id) {
    try {
      const content = await openArtifactContentAsync(db, databaseDataDir(db) ?? "", workspace.owner_item_id, snapshot.artifact_id);
      content.stream.destroy();
      artifactAvailable = true;
    } catch {
      artifactAvailable = false;
    }
  }
  // After the snapshot, nothing unrecorded can be lost when the directory is gone, or when an
  // earlier removal stopped half way (#191). A file written after the snapshot still blocks cleanup,
  // also in an abandoned worktree.
  let matches = false;
  if (snapshot && (!hashesContent(workspace) || !existsSync(workspace.path))) {
    matches = true;
  } else if (snapshot) {
    try {
      matches = await removalInterrupted(workspace) || await workspaceContentHash(workspace) === snapshot.content_hash;
    } catch {
      matches = false;
    }
  }
  return {
    ownerTerminal: Boolean(owner && ["done", "cancelled"].includes(owner.stage)),
    noActiveRuns: activeRunCount(db, id) === 0,
    snapshotPersisted: snapshot !== undefined && artifactAvailable,
    contentMatchesSnapshot: matches,
    commitsCovered: matches && artifactAvailable,
    retentionElapsed: workspace.released_at !== null && (!workspace.retained_until || new Date(workspace.retained_until).getTime() <= now.getTime()),
  };
}

export function cleanupWorkspace(db: Db, id: number): Promise<Workspace> {
  return withWorkspaceLock(id, () => cleanupWorkspaceNow(db, id));
}

async function cleanupWorkspaceNow(db: Db, id: number): Promise<Workspace> {
  let workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  if (activeRunCount(db, id) !== 0) throw new Error(`workspace #${id} still has active runs`);
  if (!["released", "failed"].includes(workspace.state)) {
    throw new Error(`workspace #${id} cannot be cleaned from state ${workspace.state}`);
  }
  workspace = transitionWorkspace(db, id, "cleaning");
  try {
    const checks = await workspaceCleanupChecks(db, id);
    if (!checks.ownerTerminal || !checks.noActiveRuns || !checks.snapshotPersisted ||
        !checks.contentMatchesSnapshot || !checks.commitsCovered || !checks.retentionElapsed) {
      if (!checks.contentMatchesSnapshot) throw new Error("workspace has unrecorded changes; snapshot or merge before cleanup");
      throw new Error(`workspace cleanup preconditions failed: ${JSON.stringify(checks)}`);
    }
    if (workspace.git_worktree) await removeWorktreeDirectory(workspace, () => assertNoActiveRuns(db, id));
    workspace = transitionWorkspace(db, id, "cleaned");
    return transitionWorkspace(db, id, "archived");
  } catch (error) {
    const current = getWorkspace(db, id);
    if (current?.state === "cleaning") {
      workspace = transitionWorkspace(db, id, "failed");
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`workspace cleanup failed for #${id}: ${message}`);
  }
}

export function reconcileWorkspaces(db: Db): WorkspaceReconcileResult {
  const candidates = listWorkspaces(db).filter((workspace) =>
    ["provisioning", "active", "cleaning"].includes(workspace.state),
  );
  let recovered = 0;
  let failed = 0;
  for (const workspace of candidates) {
    const present = existsSync(workspace.path);
    if (workspace.state === "provisioning" && present) {
      transitionWorkspace(db, workspace.id, "active");
      recovered++;
    } else if (workspace.state === "cleaning" && !present) {
      transitionWorkspace(db, workspace.id, "cleaned");
      transitionWorkspace(db, workspace.id, "archived");
      recovered++;
    } else if ((workspace.state === "provisioning" || workspace.state === "active" || workspace.state === "cleaning") && !present) {
      transitionWorkspace(db, workspace.id, "failed");
      failed++;
    }
  }
  return { checked: candidates.length, recovered, failed };
}

// 本地合并只能合进用户仓库现在的分支。它不是工作区的目标分支（workspaceTarget）时不合并：
// 以前合进用户正停着的不相干功能分支（#655）。给 Lead 和用户的出路：开 PR，或者先把仓库切到目标分支。
function targetMismatch(id: number, target: string | null, current: string): Error {
  return new Error(`workspace #${id} integration target ${target ?? "(unknown branch)"} is not the current branch ${current || "(detached)"}; `
    + `open a pull request into ${target ?? "the target branch"}, or ask the user to switch the checkout to ${target ?? "the target branch"} first`);
}

export function integrateWorkspace(db: Db, id: number, targetBranch?: string): Promise<Workspace> {
  return withWorkspaceLock(id, () => integrateWorkspaceNow(db, id, targetBranch));
}

async function integrateWorkspaceNow(db: Db, id: number, targetBranch?: string): Promise<Workspace> {
  const workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  if (workspace.mode !== "isolated" || !workspace.repo_root || !workspace.branch) {
    throw new Error(`workspace #${id} is not an isolated git workspace`);
  }
  const target = targetBranch ?? (await workspaceTarget(db, workspace)).branch;
  const currentBranch = await git(["branch", "--show-current"], workspace.repo_root);
  if (!target || target !== currentBranch) throw targetMismatch(id, target, currentBranch);
  try {
    await git(["merge", "--no-edit", workspace.branch], workspace.repo_root);
  } catch (error) {
    try { await git(["merge", "--abort"], workspace.repo_root); } catch { /* best effort */ }
    db.prepare("UPDATE workspaces SET merge_status='conflict' WHERE id=?").run(id);
    const current = getWorkspace(db, id)!;
    if (current.state === "pending_integration") transitionWorkspace(db, id, "blocked");
    throw new Error(`workspace integration conflict for #${id} into ${target}: ${String(error)}`);
  }
  // The commits are in the user's branch now. A failed release does not undo that, so it is not a
  // conflict (#188): merge_status stays merged, the state stays, and the sweep releases it later.
  db.prepare("UPDATE workspaces SET merge_status='merged' WHERE id=?").run(id);
  try {
    return await releaseWorkspace(db, id, { mergeStatus: "merged", dataDir: databaseDataDir(db) ?? undefined });
  } catch (error) {
    throw new Error(`workspace #${id} merged into ${target}, but releasing it failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}


// ── PR 评审的临时检出 ─────────────────────────────────────────────────────────────

/** 删掉临时检出在磁盘和 git 里的东西：worktree、它的登记、临时引用。数据库的行不动。 */
export async function removeCheckoutFiles(workspace: Workspace): Promise<void> {
  const repoRoot = workspace.repo_root!;
  // 在 plc 的容器里：挪进回收目录，在后台删（retireWorktree），不在 daemon 的线程上删整个检出。
  if (existsSync(workspace.path) && insideWorkspaceRoot(workspace)) await retireWorktree(workspace.path, repoRoot);
  // 目录已经不在时，git worktree remove --force 也删掉 git 里登记的这一条。
  try { await git(["worktree", "remove", "--force", workspace.path], repoRoot); } catch { /* 下面再看目录还在不在 */ }
  if (existsSync(workspace.path) && insideWorkspaceRoot(workspace)) {
    await removeTree(workspace.path, { kind: "checkout-delete", label: `workspace #${workspace.id}`, priority: "utility" });
  }
  if (existsSync(workspace.path)) throw new Error(`checkout ${workspace.path} could not be removed`);
  if (workspace.branch?.startsWith("refs/plc/")) {
    try { await git(["update-ref", "-d", workspace.branch], repoRoot); } catch { /* 引用已经不在 */ }
  }
}

/** 删掉一个临时检出：worktree、它在 git 里的登记和临时引用。数据库里的行走到 archived，不删。 */
export function disposeCheckout(db: Db, id: number, reason: string): Promise<Workspace> {
  return withWorkspaceLock(id, () => disposeCheckoutNow(db, id, reason));
}

async function disposeCheckoutNow(db: Db, id: number, reason: string): Promise<Workspace> {
  let workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  if (!isDisposableCheckout(workspace)) throw new Error(`workspace #${id} is not a disposable checkout`);
  if (workspace.state === "cleaned" || workspace.state === "archived") return workspace;
  assertNoActiveRuns(db, id);
  await removeCheckoutFiles(workspace);
  workspace = getWorkspace(db, id)!;
  if (workspace.state === "requested" || workspace.state === "provisioning") workspace = transitionWorkspace(db, id, "failed");
  if (workspace.state === "review_hold") workspace = transitionWorkspace(db, id, "idle");
  if (workspace.state !== "released" && workspace.state !== "cleaning") workspace = transitionWorkspace(db, id, "released");
  if (workspace.state === "released") workspace = transitionWorkspace(db, id, "cleaning");
  transitionWorkspace(db, id, "cleaned");
  workspace = transitionWorkspace(db, id, "archived");
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: "system", kind: "decision",
    payload: { decision: "workspace_checkout_removed", workspaceId: id, path: workspace.path, ref: workspace.branch, reason },
  });
  return workspace;
}

// ── 隔离 worktree 的收尾 ──────────────────────────────────────────────────────────
// 合并或放弃以后马上删 worktree。有没合并改动的 worktree 不悄悄删，先问用户。
// 「没合并的改动」：worktree 里有没提交的文件，或者分支上有用户仓库当前 HEAD 没有的 commit，
// 并且这些 commit 的内容也不在 origin 的默认分支或 HEAD 里（contentMergedInto）。
// 判断出错时按「有改动」处理：出错永远不会导致删除。

export interface WorktreeChanges {
  head: string | null;
  // git status --porcelain 的前 20 行。被忽略的文件（例如 node_modules）不算。
  dirtyFiles: string[];
  // 分支上有、基准（base）没有的 commit 数。内容已经合并（contentMergedInto）时记 0。
  unmergedCommits: number;
  // 比较用的仓库（主仓库的 checkout，不是父 worktree，#637）和基准：有 origin 时是 `origin/<默认分支>`，否则是 `HEAD`。
  // 拒绝释放时写进理由。别处拼出来的 WorktreeChanges 可以不带。
  repository?: string;
  base?: string;
  // 比不了（#790）：分支的提交或基准在比较用的仓库里找不到（仓库换过历史，或者 worktree 其实属于另一个仓库），
  // 或者分支和基准没有共同历史。这时数不出哪些提交没合并，系统也合并不了，按「有没合并的改动」处理，等用户决定。
  // 值是给人看的一句话。
  uncomparable?: string;
}

/**
 * 隔离 worktree 所在的主仓库（#637）：git 的 common dir 所在的那个 checkout。只在记下的 repo_root 打不开时用（repairWorktreeRepository）。
 * 记下的 repo_root 不一定是它：在父工单的 worktree 里再切的 worktree，记下的是父 worktree 的目录；
 * 父 worktree 删了以后，那个目录里的 git 命令全部失败，释放一直被拒成「还有没合并的改动」。
 * 依次试 worktree 自己的目录、记下的 repo_root、沿库里登记的父 worktree（path 等于 repo_root 的那一行）往上找，
 * 第一个能打开的 checkout 给出 common dir。一个目录只有它自己就是 checkout 的顶层时才算：
 * 删了一半的目录不会顺着上级目录找到别的仓库。都打不开时为 null。
 */
export async function worktreeRepository(db: Db, workspace: Workspace): Promise<string | null> {
  const candidates = [workspace.path];
  const seen = new Set<string>();
  let dir = workspace.repo_root;
  while (dir && !seen.has(dir) && seen.size < 8) {
    seen.add(dir);
    candidates.push(dir);
    const parent = db.prepare(
      "SELECT repo_root FROM workspaces WHERE path=? AND id<>? AND repo_root IS NOT NULL ORDER BY id DESC LIMIT 1",
    ).get(dir, workspace.id) as { repo_root: string } | undefined;
    dir = parent?.repo_root ?? null;
  }
  for (const candidate of candidates) {
    const repository = await mainCheckoutOf(candidate);
    if (repository) return repository;
  }
  return null;
}

async function mainCheckoutOf(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  try {
    const [top, common] = await Promise.all([
      git(["rev-parse", "--show-toplevel"], dir),
      git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir),
    ]);
    if (realpathOr(top) !== realpathOr(dir) || basename(common) !== ".git") return null;
    return realpathOr(dirname(common));
  } catch {
    return null;
  }
}

// dir 自己就是一个能打开的 checkout（主仓库或 worktree）的顶层。
async function openCheckout(dir: string): Promise<boolean> {
  if (!existsSync(dir)) return false;
  try {
    return realpathOr(await git(["rev-parse", "--show-toplevel"], dir)) === realpathOr(dir);
  } catch {
    return false;
  }
}

/**
 * 记下的 repo_root 打不开时（嵌套 worktree 的父 worktree 已经删了），改成 worktree 的主仓库（#637），返回改正后的工作区。
 * 合并判断、释放、清理、合并、放弃都先经过这里，后面删 worktree 登记、删分支用的也是改正后的仓库。
 * 记下的 repo_root 还能打开时不改：父 worktree 还在时，「合并」要合进父工单的分支，「已经合并」也包括已经合进父分支；
 * 判断基准照样是 origin 的默认分支（worktree 共用主仓库的 refs）。找不到主仓库时原样返回：后面的 git 命令照样失败，按没合并处理。
 */
export async function repairWorktreeRepository(db: Db, workspace: Workspace): Promise<Workspace> {
  if (!workspace.git_worktree || !workspace.repo_root) return workspace;
  if (await openCheckout(workspace.repo_root)) return workspace;
  const repository = await worktreeRepository(db, workspace);
  if (!repository || repository === realpathOr(workspace.repo_root)) return workspace;
  db.prepare("UPDATE workspaces SET repo_root=? WHERE id=?").run(repository, workspace.id);
  return getWorkspace(db, workspace.id) ?? { ...workspace, repo_root: repository };
}

// 合并判断的基准：origin 的默认分支（daemon 每次执行前 fetch 过），没有 origin 时是用户 checkout 的 HEAD。
async function comparisonBase(repoRoot: string): Promise<{ base: string; ref: string }> {
  const branch = await originDefaultBranchAsync(repoRoot);
  if (branch) {
    try {
      await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], repoRoot);
      return { base: `origin/${branch}`, ref: `refs/remotes/origin/${branch}` };
    } catch {
      // origin 上没有这个分支：退回 HEAD。
    }
  }
  // 给人看的基准写当前分支名；分离 HEAD 时写 HEAD。
  let current = "";
  try { current = await git(["branch", "--show-current"], repoRoot); } catch { /* 写 HEAD */ }
  return { base: current || "HEAD", ref: "HEAD" };
}

export async function worktreeChanges(workspace: Workspace): Promise<WorktreeChanges> {
  if (!workspace.git_worktree || !workspace.repo_root) throw new Error(`workspace #${workspace.id} is not a plc git worktree`);
  const present = existsSync(workspace.path);
  const head = present
    ? await git(["rev-parse", "HEAD"], workspace.path)
    : workspace.branch && !workspace.branch.startsWith("refs/")
      ? await branchTip(workspace.repo_root, workspace.branch)
      : null;
  const dirtyFiles = present
    ? (await git(["status", "--porcelain", "--untracked-files=normal"], workspace.path)).split("\n").filter(Boolean).slice(0, 20)
    : [];
  // 数 origin 默认分支没有的提交：用户的 checkout 常常停在不相干的功能分支上，和它比数出来的不是这条分支的改动（#637）。
  const { base, ref } = await comparisonBase(workspace.repo_root);
  const repository = realpathOr(workspace.repo_root);
  if (!head) return { head, dirtyFiles, unmergedCommits: 0, repository, base };
  const counted = await countUnmerged(workspace.repo_root, ref, head);
  if (counted.missing.length || counted.unrelated) {
    const uncomparable = counted.missing.length
      ? `${counted.missing.map((name) => name === head ? `分支的提交 ${head.slice(0, 7)}` : `基准 ${base}`).join("、")}在仓库 ${displayPath(repository)} 里找不到`
      : `分支和 ${base} 没有共同的历史`;
    return { head, dirtyFiles, unmergedCommits: counted.count, repository, base, uncomparable };
  }
  const unmergedCommits = counted.count > 0 && await contentMergedInto(workspace.repo_root, head) !== null ? 0 : counted.count;
  return { head, dirtyFiles, unmergedCommits, repository, base };
}

/**
 * 分支（head）上有多少个提交不在 ref 里。比不了的两种情况不抛异常，交给调用方按「有没合并的改动、等用户决定」处理（#790）：
 * - missing：比对用的提交在仓库里找不到（例如仓库换过历史，worktree 的提交只在旧仓库里）。这时 count 是 0。
 * - unrelated：两边没有共同历史。count 是 head 的全部历史，不是「这条分支的改动」。
 * 以前 rev-list 找不到提交就抛异常，清理扫描每次都在这里失败，这个 worktree 永远不会被清理，也没人告诉用户。
 * 仓库打不开、找得到两个提交却还是失败（超时等）时照样抛出：出错永远不会导致删除。
 */
async function countUnmerged(
  repoRoot: string, ref: string, head: string,
): Promise<{ count: number; missing: string[]; unrelated: boolean }> {
  let count: number;
  try {
    count = Number(await git(["rev-list", "--count", `${ref}..${head}`], repoRoot));
  } catch (error) {
    const missing = await missingCommits(repoRoot, [head, ref]);
    if (!missing?.length) throw error;
    return { count: 0, missing, unrelated: false };
  }
  if (count === 0) return { count, missing: [], unrelated: false };
  try {
    await git(["merge-base", ref, head], repoRoot);
    return { count, missing: [], unrelated: false };
  } catch (error) {
    // merge-base 没有共同祖先时退出码是 1；别的错误不算「没有共同历史」。
    return { count, missing: [], unrelated: (error as { code?: unknown }).code === 1 };
  }
}

// names 里在仓库中找不到提交的那些。仓库本身打不开时为 null：那是别的错误，不是提交不在。
async function missingCommits(repoRoot: string, names: string[]): Promise<string[] | null> {
  try {
    await git(["rev-parse", "--git-dir"], repoRoot);
  } catch {
    return null;
  }
  const missing: string[] = [];
  for (const name of names) {
    try {
      await git(["rev-parse", "--verify", "--quiet", `${name}^{commit}`], repoRoot);
    } catch {
      missing.push(name);
    }
  }
  return missing;
}

// 分支现在的提交。分支已经不在时（用户合并以后自己删了）是 null：目录也不在时，磁盘上没有可丢的东西。
// 以前这里用 rev-parse --verify，分支不在就报错，清理扫描每次都失败，工作区一直挂在「等合并决定」（#603）。
// 仓库本身打不开等别的错误照样抛出：出错永远不会导致删除。
async function branchTip(repoRoot: string, branch: string): Promise<string | null> {
  const listed = await git(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`], repoRoot);
  return listed.split("\n")[0] || null;
}

/**
 * 分支的 PR 在 GitHub 上已经合并（squash 合并也算），并且分支上没有 PR 以外的提交（#603）。
 * PR 合并时的 head 必须就是分支现在的提交，或者分支现在的提交是它的祖先；PR 合并以后分支又加了提交时不算。
 * 有没提交的文件、没有 PR、读不到 PR、任何 git 错误都按「没合并」处理。
 */
// closed：PR 已经关闭、没有合并（#637），拒绝释放时提示「放弃改动」。
async function pullRequestVerdict(
  db: Db, workspace: Workspace, changes: WorktreeChanges, readPullRequest: PullRequestStateReader,
): Promise<{ merged: boolean; closed: boolean }> {
  const none = { merged: false, closed: false };
  if (changes.unmergedCommits === 0 || !changes.head || !workspace.repo_root) return none;
  const url = workspacePullRequestUrl(db, workspace.owner_item_id, workspace.id);
  if (!url) return none;
  const state = await readPullRequest(url, workspace.repo_root);
  if (!state) return none;
  if (!state.merged) return { merged: false, closed: state.closed === true };
  if (changes.dirtyFiles.length || !state.headSha) return none;
  if (state.headSha === changes.head) return { merged: true, closed: false };
  try {
    await git(["merge-base", "--is-ancestor", changes.head, state.headSha], workspace.repo_root);
    return { merged: true, closed: false };
  } catch {
    return none;
  }
}

/**
 * 分支 head 的内容是不是已经在默认分支里了。返回包含它的那个分支（`origin/<默认分支>` 或 `HEAD`），不在时为 null。
 * 只看祖先关系不够：squash 合并、rebase 合并出来的提交不是分支提交的后代；用户本地的 master 落后 origin 时，
 * 普通合并在本地也看不出来。所以先比 origin 的默认分支（daemon 每次执行前 fetch 过），再比用户 checkout 的 HEAD，
 * 每个目标先看祖先关系，再用 `git merge-tree --write-tree` 试合并：合并结果的 tree 和目标的 tree 一样，
 * 说明分支没有目标里还没有的改动。squash 合并以后分支又加了提交时，合并结果多了这些改动，不算已合并。
 * 合并以后目标又改了同一行时，和目标现在的样子试合并会冲突：再看目标上 merge-base 以后的提交（landedEarlier，#699）。
 * 冲突、没有共同历史、git 太旧等任何错误都按「没合并」处理：出错永远不会导致删除。
 */
// targets：要比的分支（名字给人看，ref 给 git）。交付视图传工作区的目标分支（workspaceTarget，#655）；
// 不传时比 origin 的默认分支和用户 checkout 的 HEAD（定期清理、释放用）。
export async function contentMergedInto(
  repoRoot: string, head: string, targets?: Array<{ name: string; ref: string }>,
): Promise<string | null> {
  if (!targets) {
    targets = [];
    const defaultBranch = await originDefaultBranchAsync(repoRoot);
    if (defaultBranch) targets.push({ name: `origin/${defaultBranch}`, ref: `refs/remotes/origin/${defaultBranch}` });
    targets.push({ name: "HEAD", ref: "HEAD" });
  }
  for (const { name: target, ref } of targets) {
    try {
      if (Number(await git(["rev-list", "--count", `${ref}..${head}`], repoRoot)) === 0) return target;
      const [merged, current] = await Promise.all([
        git(["merge-tree", "--write-tree", ref, head], repoRoot),
        git(["rev-parse", `${ref}^{tree}`], repoRoot),
      ]);
      if (merged.split("\n")[0] === current) return target;
    } catch {
      // 冲突（merge-tree 退出码 1）或解析不了：往下看目标以前的提交。
    }
    if (await landedEarlier(repoRoot, ref, head)) return target;
  }
  return null;
}

// 目标上最多试这么多个提交（新的在前）。交付视图打开时也走这里，所以要有上限。
const LANDED_CANDIDATE_LIMIT = 20;
// 分支改过的文件太多时不试：路径要放进命令行。
const LANDED_PATH_LIMIT = 500;

/**
 * 目标（ref）上 merge-base 以后，有没有一个提交已经含有分支的全部改动（#699）。squash 合并、rebase 合并以后
 * 目标又改了分支改过的同一行时，和目标现在的样子试合并会冲突，contentMergedInto 的前两步认不出来；
 * 但合并进去的那个提交 C 和分支试合并，结果的 tree 就是 C 的 tree。只试改过分支那些文件的提交，最多 LANDED_CANDIDATE_LIMIT 个。
 * 分支在合并以后又有新改动时，和每个 C 试合并都会多出这些改动（或冲突），不算。任何错误都按「没有」处理。
 */
async function landedEarlier(repoRoot: string, ref: string, head: string): Promise<boolean> {
  try {
    const bases = (await git(["merge-base", "--all", ref, head], repoRoot)).split("\n").filter(Boolean);
    // 交叉合并（多个 merge-base）不试：哪个 base 都不能单独说明分支改了什么。
    if (bases.length !== 1) return false;
    const files = (await git(["diff", "--no-renames", "--name-only", bases[0]!, head], repoRoot)).split("\n").filter(Boolean);
    if (!files.length || files.length > LANDED_PATH_LIMIT) return false;
    const candidates = (await git([
      "--literal-pathspecs", "rev-list", `--max-count=${LANDED_CANDIDATE_LIMIT}`, ref, `^${bases[0]!}`, "--", ...files,
    ], repoRoot)).split("\n").filter(Boolean);
    for (const candidate of candidates) {
      try {
        const [merged, tree] = await Promise.all([
          git(["merge-tree", "--write-tree", candidate, head], repoRoot),
          git(["rev-parse", `${candidate}^{tree}`], repoRoot),
        ]);
        if (merged.split("\n")[0] === tree) return true;
      } catch {
        // 和这个提交冲突：试下一个。
      }
    }
  } catch {
    // 读不出来：按没合并处理。
  }
  return false;
}

function hasUnmergedChanges(changes: WorktreeChanges): boolean {
  return changes.dirtyFiles.length > 0 || changes.unmergedCommits > 0 || Boolean(changes.uncomparable);
}

/**
 * 隔离 worktree 还有没有没合进去的东西。定期清理和手动的释放、清理用同一个判断（#632）。
 * - settled：没有没提交的文件，分支上的提交也都已经在默认分支或用户的 HEAD 里（内容比对），或者 PR 已经合并。
 * - merged：settled，并且分支上有过提交，就是改动已经合并。settled 而 merged 为 false 时，分支上什么都没改。
 * readPullRequest 为 null 时不看 PR，只用 git：这样不用等网络。
 * workspace：改正了主仓库（repairWorktreeRepository）以后的工作区，后面的释放、删除用它。
 * pullRequestClosed：系统开的 PR 已经关闭、没有合并。
 */
export interface WorktreeSettlement {
  workspace: Workspace;
  changes: WorktreeChanges;
  pullRequestClosed: boolean;
  settled: boolean;
  merged: boolean;
  evidence: "content" | "pull_request" | null;
}

export async function worktreeSettlement(
  db: Db, recorded: Workspace, readPullRequest: PullRequestStateReader | null,
): Promise<WorktreeSettlement> {
  const workspace = await repairWorktreeRepository(db, recorded);
  let changes = await worktreeChanges(workspace);
  // squash 合并以后 master 又改过同一批文件时，内容比对认不出来；分支的 PR 已经合并、PR 的 head 就是分支现在的提交时，
  // 也算已经合并（#603）。
  const pullRequest = readPullRequest ? await pullRequestVerdict(db, workspace, changes, readPullRequest) : { merged: false, closed: false };
  if (pullRequest.merged) changes = { ...changes, unmergedCommits: 0 };
  const settled = !hasUnmergedChanges(changes);
  const merged = settled && changes.head !== null && changes.head !== workspace.base_ref;
  return {
    workspace, changes, pullRequestClosed: pullRequest.closed, settled, merged,
    evidence: merged ? (pullRequest.merged ? "pull_request" : "content") : null,
  };
}

// 系统认出分支已经合并（例如 PR 在 GitHub 上 squash 合并了）：记成已合并，记一条 workspace_merge_detected。
function recordMergeDetected(db: Db, workspace: Workspace, settlement: WorktreeSettlement): void {
  if (!settlement.merged || workspace.merge_status === "merged") return;
  db.prepare("UPDATE workspaces SET merge_status='merged' WHERE id=?").run(workspace.id);
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: "system", kind: "decision",
    payload: {
      decision: "workspace_merge_detected", workspaceId: workspace.id, branch: workspace.branch,
      head: settlement.changes.head, evidence: settlement.evidence,
    },
  });
}

/**
 * 交付视图用内容比对认出分支已经合并（例如 PR 在 GitHub 上 squash 合并了）时记下来（#632），和定期清理记的一样。
 * 只在工单已经结束、没有在跑的执行、还没释放的 plc worktree 上记：记下以后工单详情的释放、清理按钮马上能用，
 * 不用等下一次定期清理。调用方保证 worktree 干净、head 不是 base_ref。记了返回 true。
 */
export function noteWorktreeContentMerged(db: Db, workspace: Workspace, head: string): boolean {
  if (workspace.mode !== "isolated" || workspace.kind !== "isolated_child" || !workspace.git_worktree) return false;
  if (workspace.merge_status === "merged" || !SETTLEABLE_WORKTREE_STATES.includes(workspace.state)) return false;
  const owner = getItem(db, workspace.owner_item_id);
  if (!owner || !["done", "cancelled"].includes(owner.stage) || activeRunCount(db, workspace.id) !== 0) return false;
  recordMergeDetected(db, workspace, {
    workspace, changes: { head, dirtyFiles: [], unmergedCommits: 0 }, pullRequestClosed: false, settled: true, merged: true, evidence: "content",
  });
  return true;
}

/** 分支上还有没合进去的改动，不能手动释放或清理这个隔离 worktree。message 是给用户看的一句话，写明能走的下一步。 */
export class UnmergedWorktreeError extends Error {
  constructor(
    readonly workspaceId: number, readonly changes: WorktreeChanges, mergeStatus: Workspace["merge_status"],
    context: UnmergedWorktreeContext = {},
  ) {
    super(unmergedWorktreeText(workspaceId, changes, mergeStatus, context));
    this.name = "UnmergedWorktreeError";
  }
}

// pullRequestClosed：系统开的 PR 已经关闭、没有合并（#637）。
export interface UnmergedWorktreeContext { pullRequestClosed?: boolean }

// 给人看的路径：家目录写成 ~。
export function displayPath(path: string): string {
  const home = homedir();
  return home ? path.split(home + sep).join(`~${sep}`) : path;
}

export function unmergedWorktreeText(
  workspaceId: number, changes: WorktreeChanges | null, mergeStatus: Workspace["merge_status"],
  context: UnmergedWorktreeContext = {},
): string {
  const parts = changes ? [
    changes.unmergedCommits ? `${changes.unmergedCommits} 个没合并的提交` : "",
    changes.dirtyFiles.length ? `${changes.dirtyFiles.length} 个没提交的文件` : "",
  ].filter(Boolean).join("、") : "";
  const what = parts ? `分支上还有${parts}` : "分支上还有没合并的改动";
  // 用的是哪个仓库、和哪个基准比的（#637）：仓库认错、基准拿错时，用户一眼能看出来。
  const against = changes?.repository && changes.base
    ? `（比的是仓库 ${displayPath(changes.repository)} 的 ${changes.base}，内容比对也没有找到这些改动）`
    : "";
  if (mergeStatus === "abandoned") {
    return `工作区 #${workspaceId} 是隔离 worktree，${what}${against}。改动已经放弃，但收尾没有完成：在工单上再点一次「放弃改动」，会走完并删掉 worktree。`;
  }
  // 比不了（#790）：系统合并不了这条分支，能走的是放弃，或者先留着、用户自己处理。
  if (changes?.uncomparable) {
    return `工作区 #${workspaceId} 是隔离 worktree，系统没法判断它的改动有没有合并：${changes.uncomparable}`
      + `${changes.repository && changes.base ? `（比的是仓库 ${displayPath(changes.repository)} 的 ${changes.base}）` : ""}。`
      + "系统也合并不了这条分支。不要这些改动，就在工单上点「放弃改动」，会删掉 worktree；要保留，就先不处理，worktree 留在原处。";
  }
  if (context.pullRequestClosed) {
    return `工作区 #${workspaceId} 是隔离 worktree，${what}${against}。这条分支的 PR 已经关闭、没有合并。`
      + "如果这些改动已经由后来的提交重做，在工单上点「放弃改动」收尾；还要这些改动，就点「合并」。两种收尾都会一起删掉 worktree。";
  }
  return `工作区 #${workspaceId} 是隔离 worktree，${what}${against}。在工单上点「合并」把改动合进你的仓库，或者点「放弃改动」不要它们，`
    + "两种收尾都会一起删掉 worktree。";
}

// 手动释放、清理时，隔离 worktree 从这些状态收尾。released、failed 走原来的清理。
export const SETTLEABLE_WORKTREE_STATES: readonly Workspace["state"][] = ["active", "idle", "review_hold", "pending_integration", "blocked"];

/**
 * 手动释放或清理一个已经没有没合并改动的隔离 worktree（#632）：改动已经合并（含 squash 合并）或者分支上什么都没改时，
 * 不用再走合并或放弃。合并了的记成已合并（workspace_merge_detected）。remove=false 只释放（目录留给定期清理删），
 * remove=true 释放以后马上删掉目录和已经合并的 plc 分支。还有没合并的改动时抛 UnmergedWorktreeError，什么都不改。
 */
export function settleIsolatedWorktree(
  db: Db, id: number, input: { remove: boolean; readPullRequest?: PullRequestStateReader | null },
): Promise<{ workspace: Workspace; merged: boolean; branchDeleted: boolean; changes: WorktreeChanges }> {
  return withWorkspaceLock(id, async () => {
    const owned = assertOwnedWorktree(db, id);
    if (!SETTLEABLE_WORKTREE_STATES.includes(owned.state)) {
      throw new Error(`workspace #${id} cannot be settled from state ${owned.state}`);
    }
    const settlement = await worktreeSettlement(db, owned, input.readPullRequest ?? null);
    const { workspace } = settlement;
    if (!settlement.settled) {
      throw new UnmergedWorktreeError(id, settlement.changes, workspace.merge_status, { pullRequestClosed: settlement.pullRequestClosed });
    }
    recordMergeDetected(db, workspace, settlement);
    const mergeStatus = settlement.merged ? "merged" : "abandoned";
    const { changes, merged } = settlement;
    // 目录已经不在了：没有文件可以快照或删除，收拾 git 的登记和已合并的分支，直接归档。
    if (!existsSync(workspace.path)) {
      const archived = await archiveMissingWorktree(db, workspace, mergeStatus);
      return { ...archived, merged, changes };
    }
    let current = getWorkspace(db, id)!;
    // 等验收（review_hold）的工作区不能直接释放：先回到空闲。
    if (current.state === "review_hold") current = transitionWorkspace(db, id, "idle");
    const released = await releaseWorkspace(db, id, { mergeStatus });
    if (!input.remove) return { workspace: released, merged, branchDeleted: false, changes };
    const removed = await removeReleasedWorktree(db, id);
    return { ...removed, merged, changes };
  });
}

function assertOwnedWorktree(db: Db, id: number): Workspace {
  const workspace = getWorkspace(db, id);
  if (!workspace) throw new Error(`workspace ${id} not found`);
  if (workspace.mode !== "isolated" || workspace.kind !== "isolated_child" || !workspace.git_worktree) {
    throw new Error(`workspace #${id} is not an isolated plc worktree`);
  }
  const owner = getItem(db, workspace.owner_item_id);
  if (!owner || !["done", "cancelled"].includes(owner.stage)) {
    throw new Error(`workspace #${id} owner item #${workspace.owner_item_id} must be done or cancelled first`);
  }
  if (activeRunCount(db, id) !== 0) throw new Error(`workspace #${id} still has active runs`);
  return workspace;
}

// 工单的 workdir 以前被写成 worktree 的路径（markWorkspacePath）。worktree 删了以后改回用户的 checkout。
function restoreItemWorkdir(db: Db, workspace: Workspace): void {
  const source = workspace.reused_from_workspace_id ? getWorkspace(db, workspace.reused_from_workspace_id) : undefined;
  if (!source) return;
  db.prepare("UPDATE items SET workdir=?, updated_at=datetime('now') WHERE id=? AND workdir=?")
    .run(source.path, workspace.owner_item_id, workspace.path);
}

// plc 自己建的分支（plc/…）已经合并时删掉。git branch -d 只认祖先关系，会拒绝删没合并的分支，
// 也会拒绝删 squash 合并过的分支：这时再看内容（contentMergedInto），内容确认已经在默认分支里才用 -D 强删。
async function deleteMergedBranch(workspace: Workspace): Promise<boolean> {
  if (!workspace.repo_root || !workspace.branch?.startsWith("plc/")) return false;
  try {
    await git(["branch", "-d", workspace.branch], workspace.repo_root);
    return true;
  } catch {
    // 往下看内容。
  }
  try {
    const tip = await git(["rev-parse", "--verify", `refs/heads/${workspace.branch}^{commit}`], workspace.repo_root);
    if (await contentMergedInto(workspace.repo_root, tip) === null) return false;
    await git(["branch", "-D", workspace.branch], workspace.repo_root);
    return true;
  } catch {
    return false;
  }
}

async function removeReleasedWorktree(db: Db, id: number): Promise<{ workspace: Workspace; branchDeleted: boolean }> {
  // 删之前再看一次工作区是干净的（#603）：释放以后有人往里写了文件，就不删，状态留在 released，下次扫描再看。
  // 删了一半的目录（failed，#191 接着删）不看：已跟踪的文件本来就少了一部分，快照已经记下了内容。
  const released = getWorkspace(db, id);
  if (released?.state === "released" && released.git_worktree && existsSync(released.path)) {
    const dirty = (await git(["status", "--porcelain", "--untracked-files=normal"], released.path)).split("\n").filter(Boolean);
    if (dirty.length) {
      throw new Error(`worktree #${id} has uncommitted changes (${dirty.slice(0, 20).join(", ")}); it is not removed`);
    }
  }
  const archived = await cleanupWorkspace(db, id);
  const branchDeleted = await deleteMergedBranch(archived);
  restoreItemWorkdir(db, archived);
  return { workspace: archived, branchDeleted };
}

// 目录已经不在的 worktree：没有文件可以快照或删除。收拾 git 的登记和已合并的分支，行走到 archived。
async function archiveMissingWorktree(
  db: Db, workspace: Workspace, mergeStatus: "merged" | "abandoned", now = new Date(),
): Promise<{ workspace: Workspace; branchDeleted: boolean }> {
  assertNoActiveRuns(db, workspace.id);
  try { await git(["worktree", "remove", "--force", workspace.path], workspace.repo_root!); } catch { /* 没有登记 */ }
  const branchDeleted = await deleteMergedBranch(workspace);
  db.prepare("UPDATE workspaces SET merge_status=? WHERE id=?").run(mergeStatus, workspace.id);
  let current = getWorkspace(db, workspace.id)!;
  if (current.state === "review_hold") current = transitionWorkspace(db, current.id, "idle", now);
  if (current.state !== "failed" && current.state !== "released") current = transitionWorkspace(db, current.id, "released", now);
  current = transitionWorkspace(db, current.id, "cleaning", now);
  transitionWorkspace(db, current.id, "cleaned", now);
  const archived = transitionWorkspace(db, current.id, "archived", now);
  restoreItemWorkdir(db, archived);
  return { workspace: archived, branchDeleted };
}

export interface WorktreeDecisionResult {
  workspace: Workspace;
  branch: string | null;
  branchDeleted: boolean;
  changes: WorktreeChanges;
}

/**
 * 把隔离 worktree 的分支合并进用户仓库的当前分支，然后删掉 worktree 和已合并的分支。
 * worktree 里有没提交的文件、或者用户的 checkout 有没提交的改动时拒绝：合并不能把它们混在一起。
 */
// onBehalfOf：Lead 在你这一轮里代你做（工单操作层的 merge、abandon）。记进那一行，和 transition 的写法一样。
type WorktreeDecisionBehalf = { onBehalfOf?: { actor: "user"; sourceTurnId: string } };

function behalfPayload(input: WorktreeDecisionBehalf): Record<string, unknown> {
  return input.onBehalfOf ? { onBehalfOf: input.onBehalfOf.actor, sourceTurnId: input.onBehalfOf.sourceTurnId } : {};
}

export function integrateIsolatedWorkspace(
  db: Db, id: number, input: { actor: Extract<Actor, "lead" | "user">; reason: string } & WorktreeDecisionBehalf,
): Promise<WorktreeDecisionResult> {
  return withWorkspaceLock(id, () => integrateIsolatedWorkspaceNow(db, id, input));
}

async function integrateIsolatedWorkspaceNow(
  db: Db, id: number, input: { actor: Extract<Actor, "lead" | "user">; reason: string } & WorktreeDecisionBehalf,
): Promise<WorktreeDecisionResult> {
  const workspace = await repairWorktreeRepository(db, assertOwnedWorktree(db, id));
  const changes = await worktreeChanges(workspace);
  // 比不了的分支（#790）git 合并不了：提交找不到，或者没有共同历史。说清楚，不去试合并、记成冲突。
  if (changes.uncomparable) {
    throw new Error(`worktree #${id} cannot be merged: ${changes.uncomparable}. `
      + "Ask the user to abandon it, or to keep it and merge the work by hand");
  }
  if (changes.dirtyFiles.length) {
    throw new Error(`worktree #${id} has uncommitted changes (${changes.dirtyFiles.join(", ")}); `
      + "ask the ticket agent to commit them, or abandon the worktree");
  }
  const userChanges = await git(["status", "--porcelain", "--untracked-files=no"], workspace.repo_root!);
  if (userChanges) {
    throw new Error(`the checkout ${workspace.repo_root} has uncommitted changes; merging now would mix them with the user's work. `
      + "Ask the user to commit or stash them first");
  }
  const target = await git(["branch", "--show-current"], workspace.repo_root!);
  const intended = (await workspaceTarget(db, workspace)).branch;
  if (!intended || intended !== target) throw targetMismatch(id, intended, target);
  let outcome: { workspace: Workspace; branchDeleted: boolean };
  if (existsSync(workspace.path)) {
    await integrateWorkspace(db, id);
    outcome = await removeReleasedWorktree(db, id);
  } else {
    // 目录不在了，分支还在：直接在用户的仓库里合并分支。
    try {
      await git(["merge", "--no-edit", workspace.branch!], workspace.repo_root!);
    } catch (error) {
      try { await git(["merge", "--abort"], workspace.repo_root!); } catch { /* best effort */ }
      db.prepare("UPDATE workspaces SET merge_status='conflict' WHERE id=?").run(id);
      throw new Error(`workspace integration conflict for #${id} into ${target}: ${String(error)}`);
    }
    outcome = await archiveMissingWorktree(db, workspace, "merged");
  }
  const { workspace: archived, branchDeleted } = outcome;
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: input.actor, kind: "decision",
    payload: {
      decision: "workspace_integrated", workspaceId: id, branch: workspace.branch, target, head: changes.head,
      unmergedCommits: changes.unmergedCommits, branchDeleted, reason: input.reason, ...behalfPayload(input),
    },
  });
  return { workspace: archived, branch: workspace.branch, branchDeleted, changes };
}

/**
 * 放弃隔离 worktree，删掉它。有没合并的改动时必须带上用户的同意（userConfirmation，写用户的原话）：
 * 没提交的文件先提交到 worktree 的分支上，分支保留，改动在用户仓库里还能找回。
 */
export function abandonIsolatedWorkspace(
  db: Db, id: number,
  input: { actor: Extract<Actor, "lead" | "user" | "system">; reason: string; userConfirmation?: string } & WorktreeDecisionBehalf,
): Promise<WorktreeDecisionResult> {
  return withWorkspaceLock(id, () => abandonIsolatedWorkspaceNow(db, id, input));
}

async function abandonIsolatedWorkspaceNow(
  db: Db, id: number,
  input: { actor: Extract<Actor, "lead" | "user" | "system">; reason: string; userConfirmation?: string } & WorktreeDecisionBehalf,
): Promise<WorktreeDecisionResult> {
  const workspace = await repairWorktreeRepository(db, assertOwnedWorktree(db, id));
  const changes = await worktreeChanges(workspace);
  const confirmation = input.userConfirmation?.trim() ?? "";
  if (hasUnmergedChanges(changes) && !confirmation) {
    throw new Error(`worktree #${id} has unmerged changes (${changes.unmergedCommits} commit(s), `
      + `${changes.dirtyFiles.length} uncommitted file(s)). It is not deleted without the user's consent: `
      + "ask the user, then pass user_confirmation with the user's words");
  }
  if (changes.dirtyFiles.length && existsSync(workspace.path)) {
    await git(["add", "-A"], workspace.path);
    await git(["-c", "user.name=plc", "-c", "user.email=plc@localhost", "commit", "-q", "--no-verify",
      "-m", `plc: uncommitted changes when workspace #${id} was abandoned`], workspace.path);
  }
  let outcome: { workspace: Workspace; branchDeleted: boolean };
  if (existsSync(workspace.path)) {
    await releaseWorkspace(db, id, { mergeStatus: "abandoned" });
    outcome = await removeReleasedWorktree(db, id);
  } else {
    outcome = await archiveMissingWorktree(db, workspace, "abandoned");
  }
  const { workspace: archived, branchDeleted } = outcome;
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: input.actor, kind: "decision",
    payload: {
      decision: "workspace_abandoned", workspaceId: id, branch: workspace.branch, branchKept: !branchDeleted,
      unmergedCommits: changes.unmergedCommits, dirtyFiles: changes.dirtyFiles, reason: input.reason,
      ...(confirmation ? { userConfirmation: confirmation } : {}), ...behalfPayload(input),
    },
  });
  return { workspace: archived, branch: workspace.branch, branchDeleted, changes };
}

// ── 定期清理扫描 ─────────────────────────────────────────────────────────────────

export interface WorkspaceSweepResult {
  checked: number;
  // 共享工作区按 TTL 释放的个数（不删文件，那是用户自己的目录）。
  released: number;
  // 从磁盘上删掉的 worktree 和临时检出（含孤儿目录）。
  cleaned: number;
  // 有没合并的改动、在等合并决定的 worktree 和孤儿目录。
  awaitingDecision: number;
  // 删掉的执行临时目录（run-temp-sweep.ts，工单 #809）。
  runTempRemoved: number;
  /** Workspaces the sweep could not release. They keep their state; the next sweep tries again. */
  failed: Array<{ workspaceId: number; error: string }>;
}

export interface WorkspaceSweepOptions {
  // 执行临时目录的上级（core 的 runTempRoot）。缺省按 dataDir() 算；daemon 传它自己的数据目录算出的那个。
  runTempRoot?: string;
  // 隔离 worktree 闲置多久后清理（没改动的），以及等合并决定时多久再问一次。设计 D3：7 天。
  isolatedTtlMs?: number;
  // 共享工作区在工单结束后多久释放。设计 D3：14 天。
  sharedTtlMs?: number;
  // <repo>.plc-workspaces 下没有登记的目录多久没动以后处理。
  orphanTtlMs?: number;
  // 改动已经合进默认分支（祖先关系、内容比对或 PR 已合并）的 worktree 从最后一次使用算起保留多久，满了自动释放并删除（#603）。
  // 保留期里工作区不释放：释放了的工作区不能再给 Run 用（runs.ts），工单对话还要能用它。缺省 1 天。
  mergedRetentionMs?: number;
  // 读 PR 状态。缺省用本机的 gh；测试注入假的。
  readPullRequest?: PullRequestStateReader;
  // 问合并决定之前取一次 origin（#699），取到了返回 true。缺省用 fetchOrigin（daemon 在沙箱外跑，用用户的 git 凭证）。
  refreshRemote?: (repoRoot: string) => Promise<boolean>;
}

const DAY_MS = 24 * 60 * 60_000;
export const MERGE_DECISION_REQUESTED = "workspace_merge_requested";

// 清理要让 Lead 看得见：写一条 inbox。只是告知的进摘要（当前局面里「上一轮以后的变化」）；
// 要用户决定的叫醒 Lead，并且单独一行，不和别的合并。
function tellLead(
  db: Db, input: { itemId?: number; scope?: string; summary: string; payload: Record<string, unknown>; needsUser: boolean },
): void {
  addInbox(db, {
    ...(input.itemId !== undefined ? { itemId: input.itemId } : { dedupScope: input.scope ?? "workspace-sweep" }),
    severity: "attention", source: "structural", summary: input.summary,
    payload: { ...input.payload, wakeLead: input.needsUser, needsUser: input.needsUser },
    ...(input.needsUser ? { lossless: true } : {}),
  });
}

function lastMergeRequestAt(db: Db, workspace: Workspace): number | null {
  const row = db.prepare(
    `SELECT json_extract(payload, '$.askedAt') AS asked_at FROM activities
     WHERE item_id=? AND kind='decision' AND json_extract(payload, '$.decision')=?
       AND json_extract(payload, '$.workspaceId')=?
     ORDER BY id DESC LIMIT 1`,
  ).get(workspace.owner_item_id, MERGE_DECISION_REQUESTED, workspace.id) as { asked_at: string | null } | undefined;
  return row?.asked_at ? Date.parse(row.asked_at) : null;
}

function askForMergeDecision(db: Db, workspace: Workspace, changes: WorktreeChanges, now: Date, ttlMs: number): void {
  const last = lastMergeRequestAt(db, workspace);
  if (last !== null && now.getTime() - last < ttlMs) return;
  const { uncomparable } = changes;
  // 比不了时（#790）不写提交数：找不到的提交数不出来，没有共同历史时数出来的是整段历史。
  const parts = [
    changes.unmergedCommits && !uncomparable ? `${changes.unmergedCommits} 个没合并的 commit` : "",
    changes.dirtyFiles.length ? `${changes.dirtyFiles.length} 个没提交的文件` : "",
  ].filter(Boolean).join("、") || "没合并的改动";
  const conflict = workspace.state === "blocked" || workspace.merge_status === "conflict";
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: "system", kind: "decision",
    payload: {
      decision: MERGE_DECISION_REQUESTED, workspaceId: workspace.id, branch: workspace.branch,
      unmergedCommits: changes.unmergedCommits, dirtyFiles: changes.dirtyFiles, askedAt: now.toISOString(),
      ...(uncomparable ? { uncomparable } : {}),
    },
  });
  tellLead(db, {
    itemId: workspace.owner_item_id,
    summary: uncomparable
      ? `工单 #${workspace.owner_item_id} 已结束，它的隔离 worktree #${workspace.id}（分支 ${workspace.branch}）没法和用户的仓库比对：${uncomparable}。系统合并不了，等用户决定放弃还是保留`
      : conflict
        ? `工单 #${workspace.owner_item_id} 的隔离 worktree #${workspace.id}（分支 ${workspace.branch}）合并时冲突，还有${parts}没进用户的仓库，等用户处理`
        : `工单 #${workspace.owner_item_id} 已结束，它的隔离 worktree #${workspace.id}（分支 ${workspace.branch}）有${parts}，等合并决定`,
    payload: {
      inboxKind: "workspace_merge_decision", workspaceId: workspace.id, branch: workspace.branch, path: workspace.path,
      unmergedCommits: changes.unmergedCommits, dirtyFiles: changes.dirtyFiles, conflict,
      ...(uncomparable ? { uncomparable } : {}),
      nextStep: uncomparable
        ? `告诉用户 worktree ${displayPath(workspace.path)} 的分支 ${workspace.branch} 没法和他的仓库比对（${uncomparable}），系统合并不了。`
          + "问用户：不要了就放弃（用户在对话里要求放弃时，在那一轮调 ticket_action 的 abandon，不可逆，只认用户这一轮）；"
          + "要保留就先不动，worktree 留在原处，过一段时间系统会再问。没有用户同意不删。"
        : conflict
        ? `告诉用户分支 ${workspace.branch} 和他的 checkout 冲突：用户自己合并并解决冲突后，系统会清理这个 worktree；或者用户在对话里要求放弃时，在那一轮调 ticket_action 的 abandon（不可逆，只认用户这一轮）。`
        : "问用户：合并（integrate_workspace）还是放弃。用户在对话里要求放弃时，在那一轮调 ticket_action 的 abandon（不可逆，只认用户这一轮）。没有用户同意不删。",
    },
    needsUser: true,
  });
}

function idleFor(workspace: Workspace, now: Date): number {
  const last = workspace.last_used_at ?? workspace.created_at;
  const at = Date.parse(last.includes("T") ? last : `${last.replace(" ", "T")}Z`);
  return now.getTime() - at;
}

interface IsolatedSweepPolicy {
  ttlMs: number; mergedRetentionMs: number; readPullRequest: PullRequestStateReader;
  // 一次扫描里每个仓库最多取一次 origin；同一仓库后面的工作区不用再取，比的已经是新的 origin。
  refreshRemote: (repoRoot: string) => Promise<boolean>;
}

async function sweepIsolatedWorktree(
  db: Db, listed: Workspace, now: Date, policy: IsolatedSweepPolicy,
): Promise<"cleaned" | "awaiting" | null> {
  const { ttlMs } = policy;
  // 排到它的时候再读一次：前面排着的合并、放弃可能已经改了它。
  const current = getWorkspace(db, listed.id);
  if (!current) return null;
  // 嵌套 worktree 记下的仓库可能是已经删掉的父 worktree：先改成主仓库，后面的判断和删除都用它（#637）。
  const workspace = await repairWorktreeRepository(db, current);
  const owner = getItem(db, workspace.owner_item_id);
  if (!owner || !["done", "cancelled"].includes(owner.stage) || activeRunCount(db, workspace.id) !== 0) return null;
  if (workspace.state === "released") {
    await removeReleasedWorktree(db, workspace.id);
    return "cleaned";
  }
  if (!["active", "idle", "pending_integration", "blocked", "failed"].includes(workspace.state)) return null;
  const abandoned = workspace.merge_status === "abandoned";
  // 清理删目录时中断（#191）：已经有快照、只剩删了一半的已跟踪文件时，接着删完。
  // 删了一半的目录可能已经没有 .git 文件，所以在 worktreeChanges 之前判断。
  if (workspace.state === "failed" && existsSync(workspace.path)) {
    const snapshotted = db.prepare("SELECT 1 FROM workspace_cleanup_snapshots WHERE workspace_id=?").get(workspace.id);
    if (!snapshotted || !(await removalInterrupted(workspace))) return null;
    await removeReleasedWorktree(db, workspace.id);
    addActivity(db, {
      itemId: workspace.owner_item_id, actor: "system", kind: "decision",
      payload: { decision: "workspace_cleaned", workspaceId: workspace.id, branch: workspace.branch, removalResumed: true },
    });
    return "cleaned";
  }
  let settlement = await worktreeSettlement(db, workspace, policy.readPullRequest);
  // 分支上有提交不在 origin 的默认分支里：问用户之前先取一次 origin 再比（#699）。daemon 只在启动执行前 fetch，
  // PR 在 GitHub 上 squash 或 rebase 合并以后，本地的 origin/<默认分支> 还是合并以前的，拿它比永远是「没合并」。
  if (!settlement.settled && settlement.changes.unmergedCommits > 0 && settlement.workspace.repo_root
      && await policy.refreshRemote(settlement.workspace.repo_root)) {
    settlement = await worktreeSettlement(db, settlement.workspace, policy.readPullRequest);
  }
  const { changes } = settlement;
  // 目录已经不在了（有人手动删了它，或者 daemon 重启时把它标成了 failed）：没有没合并的 commit 时，只收拾 git 的登记和分支。
  // 已经放弃的（abandon 删目录时中断，#191）不再问合并决定：用户已经决定了，分支保留。
  if (!existsSync(workspace.path)) {
    if (hasUnmergedChanges(changes) && !abandoned) {
      askForMergeDecision(db, workspace, changes, now, ttlMs);
      return "awaiting";
    }
    const merged = !abandoned && changes.head !== null && changes.head !== workspace.base_ref;
    const { branchDeleted } = await archiveMissingWorktree(db, workspace, merged ? "merged" : "abandoned", now);
    addActivity(db, {
      itemId: workspace.owner_item_id, actor: "system", kind: "decision",
      payload: { decision: "workspace_cleaned", workspaceId: workspace.id, branch: workspace.branch, directoryMissing: true, branchDeleted },
    });
    return "cleaned";
  }
  if (workspace.state === "failed") return null;
  if (hasUnmergedChanges(changes)) {
    // 合并冲突（blocked）的留在 blocked，照样按 TTL 再问（审查 2026-10-19 第 2 条：以前扫描不看 blocked，再也没有提醒）。
    if (workspace.state !== "pending_integration" && workspace.state !== "blocked") {
      db.prepare("UPDATE workspaces SET merge_status='pending' WHERE id=?").run(workspace.id);
      transitionWorkspace(db, workspace.id, "pending_integration", now);
    }
    askForMergeDecision(db, workspace, changes, now, ttlMs);
    return "awaiting";
  }
  // 没有要合并的东西：等合并决定的、合并冲突的（用户自己合并了）马上清理，其余闲置满 TTL 再清理，期间工单对话还能用它。
  // merge_status 是 conflict 的也马上清理：旧代码把已经快进合并的分支记成 conflict，状态却留在 idle（#191）。
  // 分支有提交、都已经在默认分支里（例如 PR 在 GitHub 上 squash 合并了）：马上记成已合并，不再等合并决定，
  // 也不等 TTL；从最后一次使用算起满保留期就释放并删除（#603）。以前要闲置满 TTL（7 天）才处理，merge_status 一直是 pending。
  const awaitedMerge = ["pending_integration", "blocked"].includes(workspace.state) || workspace.merge_status === "conflict";
  const { merged } = settlement;
  recordMergeDetected(db, workspace, settlement);
  if (!awaitedMerge && idleFor(workspace, now) < (merged ? policy.mergedRetentionMs : ttlMs)) return null;
  await releaseWorkspace(db, workspace.id, { mergeStatus: merged ? "merged" : "abandoned" });
  const { branchDeleted } = await removeReleasedWorktree(db, workspace.id);
  addActivity(db, {
    itemId: workspace.owner_item_id, actor: "system", kind: "decision",
    payload: { decision: "workspace_cleaned", workspaceId: workspace.id, branch: workspace.branch, merged, branchDeleted },
  });
  tellLead(db, {
    itemId: workspace.owner_item_id,
    summary: `工单 #${workspace.owner_item_id} 的隔离 worktree #${workspace.id} 已清理（${merged ? "改动已经在用户仓库里" : "没有改动"}）`,
    payload: { inboxKind: "workspace_cleaned", workspaceId: workspace.id, branch: workspace.branch, merged, branchDeleted },
    needsUser: false,
  });
  return "cleaned";
}

interface ListedWorktree { path: string; head: string | null; branch: string | null }

async function listWorktrees(repoRoot: string): Promise<ListedWorktree[]> {
  const listed: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const line of (await git(["worktree", "list", "--porcelain"], repoRoot)).split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), head: null, branch: null };
      listed.push(current);
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length);
    }
  }
  return listed;
}

function realpathOr(path: string): string {
  try { return realpathSync(path); } catch { return resolve(path); }
}

// <repo>.plc-workspaces 下、数据库里没有登记（或者登记已经结束）的目录。闲置满 TTL 以后：
// 干净、没有没合并 commit 的 worktree 删掉；空目录删掉；其余的问用户一次，不删。
async function sweepOrphans(
  db: Db, now: Date, ttlMs: number, failed: WorkspaceSweepResult["failed"],
): Promise<{ cleaned: number; awaiting: number }> {
  const roots = new Set<string>();
  for (const row of db.prepare(
    `SELECT repo_root FROM workspaces WHERE git_worktree=1 AND repo_root IS NOT NULL
     UNION SELECT repo_root FROM project_repositories WHERE repo_root IS NOT NULL`,
  ).all() as Array<{ repo_root: string }>) roots.add(realpathOr(row.repo_root));
  const live = db.prepare(
    "SELECT path, branch FROM workspaces WHERE state NOT IN ('cleaned','archived')",
  ).all() as Array<{ path: string; branch: string | null }>;
  const registered = new Set(live.map((row) => realpathOr(row.path)));
  // 子工单在父工单的 worktree 里开的隔离 worktree 登记在 <父 worktree>.plc-workspaces/<子> 下：
  // 第一层的 <父 worktree>.plc-workspaces 自己没有登记，但它装着登记的工作区，不是孤儿。按路径段比较，名字相似的目录不算。
  const holdsRegistered = (path: string): boolean => {
    const prefix = path + sep;
    for (const registeredPath of registered) if (registeredPath.startsWith(prefix)) return true;
    return false;
  };
  const liveRefs = new Set(live.map((row) => row.branch).filter((branch): branch is string => Boolean(branch)));
  let cleaned = 0;
  let awaiting = 0;
  for (const repoRoot of roots) {
    if (!existsSync(repoRoot)) continue;
    // PR 检出的临时引用：fetch 以后 daemon 停了，引用就没人管了。行在 fetch 之前就建好，所以没有活着的行的引用都是孤儿。
    try {
      const orphanRefs = (await git(["for-each-ref", "--format=%(refname)", "refs/plc/review/"], repoRoot))
        .split("\n").filter((ref) => ref && !liveRefs.has(ref));
      for (const ref of orphanRefs) await git(["update-ref", "-d", ref], repoRoot);
      if (orphanRefs.length) {
        tellLead(db, {
          summary: `清理扫描删掉了 ${repoRoot} 里 ${orphanRefs.length} 个没有登记的 PR 临时引用`,
          payload: { inboxKind: "workspace_orphan_refs_removed", repoRoot, refs: orphanRefs.slice(0, 20) }, needsUser: false,
        });
      }
    } catch (error) {
      failed.push({ workspaceId: 0, error: `${repoRoot}: ${error instanceof Error ? error.message : String(error)}` });
    }
    const container = workspaceRootFor(repoRoot);
    if (!existsSync(container)) continue;
    const containerPath = realpathOr(container);
    deleteWorktreeTrash(containerPath);
    let worktrees: Map<string, ListedWorktree>;
    try {
      worktrees = new Map((await listWorktrees(repoRoot)).map((entry) => [realpathOr(entry.path), entry]));
    } catch {
      continue;
    }
    for (const name of readdirSync(container)) {
      // 回收目录里是正在后台删的 worktree（retireWorktree），不是孤儿。
      if (name === WORKTREE_TRASH_DIR) continue;
      // 不跟随符号链接：链接指向的可能是容器外面用户自己的 worktree（审查 2026-10-19 第 8 条）。plc 只在这里建真目录。
      const path = join(containerPath, name);
      if (registered.has(path) || holdsRegistered(path)) continue;
      try {
        const entry = lstatSync(path);
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (now.getTime() - entry.mtimeMs < ttlMs) continue;
        const worktree = worktrees.get(path);
        let removable = false;
        let detail: Record<string, unknown> = {};
        if (worktree) {
          const dirtyFiles = (await git(["status", "--porcelain", "--untracked-files=normal"], path)).split("\n").filter(Boolean).slice(0, 20);
          // 比不了（提交找不到、没有共同历史，#790）时不删，和有没合并的提交一样问用户。
          const counted = worktree.head ? await countUnmerged(repoRoot, "HEAD", worktree.head) : null;
          const unmergedCommits = counted?.count ?? 0;
          const uncomparable = Boolean(counted && (counted.missing.length || counted.unrelated));
          removable = dirtyFiles.length === 0 && unmergedCommits === 0 && !uncomparable;
          detail = { branch: worktree.branch, dirtyFiles, unmergedCommits, ...(uncomparable ? { uncomparable: true } : {}) };
          if (removable) {
            if (!(await retireWorktree(path, repoRoot))) await git(["worktree", "remove", path], repoRoot, WORKTREE_REMOVE_TIMEOUT_MS);
            const branch = worktree.branch?.replace(/^refs\/heads\//, "");
            if (branch?.startsWith("plc/")) { try { await git(["branch", "-d", branch], repoRoot); } catch { /* 保留 */ } }
          }
        } else if (readdirSync(path).length === 0) {
          removable = true;
          await rmdir(path);
        }
        const scope = `workspace-orphan:${createHash("sha256").update(path).digest("hex").slice(0, 16)}`;
        if (removable) {
          cleaned += 1;
          tellLead(db, {
            summary: `清理扫描删掉了没有登记的 worktree 目录 ${path}（没有改动）`,
            payload: { inboxKind: "workspace_orphan_removed", path, ...detail }, needsUser: false,
          });
          continue;
        }
        awaiting += 1;
        const asked = db.prepare(
          "SELECT 1 FROM inbox WHERE dedup_scope=? AND created_at > datetime('now', ?) LIMIT 1",
        ).get(scope, `-${Math.floor(ttlMs / 1000)} seconds`);
        if (asked) continue;
        tellLead(db, {
          scope,
          summary: `${path} 不属于任何工单，${worktree ? "里面有没合并的改动" : "不是 git worktree，里面还有文件"}；没有删，等用户决定`,
          payload: {
            inboxKind: "workspace_orphan_decision", path, repoRoot, ...detail,
            nextStep: "告诉用户这个目录在哪、里面有什么；要不要删由用户决定，用户自己删。",
          },
          needsUser: true,
        });
      } catch (error) {
        failed.push({ workspaceId: 0, error: `${path}: ${error instanceof Error ? error.message : String(error)}` });
      }
    }
  }
  return { cleaned, awaiting };
}

// 一次扫描里同一个仓库只取一次 origin。取过以后同一仓库的工作区比的已经是新的 origin，返回 false，不用重算。出错按没取到。
function oncePerRepository(refresh: (repoRoot: string) => Promise<boolean>): (repoRoot: string) => Promise<boolean> {
  const tried = new Set<string>();
  return async (repoRoot) => {
    const key = realpathOr(repoRoot);
    if (tried.has(key)) return false;
    tried.add(key);
    try {
      return await refresh(repoRoot);
    } catch {
      return false;
    }
  };
}

/**
 * 清理扫描。daemon 在 notice 轮询里按间隔调用。一个工作区出错不影响别的：出错的记进 failed，下次再试。
 *   · PR 评审的临时检出：没有在跑的 Run 就删。
 *   · 结束了的工单的隔离 worktree：有没合并的改动时进 pending_integration，问用户（满 TTL 再问一次），不删；
 *     没有改动的闲置满 TTL 后删掉；用户自己合并了的马上删。
 *   · 共享工作区：工单结束满 TTL 后释放。不删文件。
 *   · <repo>.plc-workspaces 下没有登记的孤儿目录（sweepOrphans）。
 */
export async function sweepWorkspaces(db: Db, now = new Date(), options: WorkspaceSweepOptions = {}): Promise<WorkspaceSweepResult> {
  const isolatedTtlMs = options.isolatedTtlMs ?? 7 * DAY_MS;
  const sharedTtlMs = options.sharedTtlMs ?? 14 * DAY_MS;
  const orphanTtlMs = options.orphanTtlMs ?? 7 * DAY_MS;
  const isolatedPolicy: IsolatedSweepPolicy = {
    ttlMs: isolatedTtlMs,
    mergedRetentionMs: options.mergedRetentionMs ?? DAY_MS,
    readPullRequest: options.readPullRequest ?? readPullRequestStateWithGh,
    // force：执行启动时那条「60 秒内不再取」不管这里。扫描一小时一次，每个仓库最多取一次；被它跳过时，问的又是旧的 origin。
    refreshRemote: oncePerRepository(options.refreshRemote ?? (async (repoRoot) => (await fetchOrigin(repoRoot, { force: true })).fetched)),
  };
  const result: WorkspaceSweepResult = { checked: 0, released: 0, cleaned: 0, awaitingDecision: 0, runTempRemoved: 0, failed: [] };
  const workspaces = listWorkspaces(db);
  result.checked = workspaces.length;
  for (const workspace of workspaces) {
    if (workspace.state === "cleaned" || workspace.state === "archived") continue;
    try {
      if (isDisposableCheckout(workspace)) {
        // 还在准备中的检出属于一个刚开始的 Run（runItem 建行时就绑定了它）。daemon 重启时 reconcileWorkspaces 会把
        // 停在 provisioning 的行改成 active 或 failed，所以这里跳过它们不会留下永远不清理的行。
        if (activeRunCount(db, workspace.id) !== 0 || ["requested", "provisioning"].includes(workspace.state)) continue;
        await disposeCheckout(db, workspace.id, "its runs have ended");
        result.cleaned += 1;
        tellLead(db, {
          itemId: workspace.owner_item_id,
          summary: `工单 #${workspace.owner_item_id} 的 PR 临时检出 #${workspace.id} 已删除（Run 已结束）`,
          payload: { inboxKind: "workspace_checkout_removed", workspaceId: workspace.id, path: workspace.path },
          needsUser: false,
        });
        continue;
      }
      if (workspace.git_worktree && workspace.kind === "isolated_child") {
        const outcome = await withWorkspaceLock(workspace.id, () => sweepIsolatedWorktree(db, workspace, now, isolatedPolicy));
        if (outcome === "cleaned") result.cleaned += 1;
        if (outcome === "awaiting") result.awaitingDecision += 1;
        continue;
      }
      if (workspace.mode !== "shared" || !["active", "idle"].includes(workspace.state)) continue;
      const owner = getItem(db, workspace.owner_item_id);
      if (!owner || !["done", "cancelled"].includes(owner.stage) || activeRunCount(db, workspace.id) !== 0) continue;
      if (idleFor(workspace, now) < sharedTtlMs) continue;
      await releaseWorkspace(db, workspace.id);
      result.released += 1;
    } catch (error) {
      result.failed.push({ workspaceId: workspace.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const orphans = await sweepOrphans(db, now, orphanTtlMs, result.failed);
  result.cleaned += orphans.cleaned;
  result.awaitingDecision += orphans.awaiting;
  // 每次执行自己的 $TMPDIR（工单 #809）：执行结束满保留期后删掉，不在 /tmp 里越积越多。
  const temps = await sweepRunTempDirs(db, now, options.runTempRoot ? { root: options.runTempRoot } : {});
  result.runTempRemoved = temps.removed;
  for (const failure of temps.failed) result.failed.push({ workspaceId: 0, error: `${failure.path}: ${failure.error}` });
  return result;
}
