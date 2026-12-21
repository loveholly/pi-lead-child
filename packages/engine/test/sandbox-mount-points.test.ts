// 工单 #817：Linux 上 bubblewrap 给不存在的禁写路径建的占位文件，plc 一个都不删（决定 #82）。删掉会摘掉别的进程
// （包括不拿这把锁的 Claude Code 执行者）沙箱正绑着的文件：那边的 bubblewrap 建不成沙箱，或者正在跑的命令的禁写规则
// 悄悄脱落。这里验证锁、占位的记录和命令结束后的检查（所有系统都跑，不用 bubblewrap）。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  acquireMountPointLease, brokenMountPoints, excludeFromGit, gitExcludeFor, placeholderFor, plcSandboxesRunning, registeredPlaceholders,
  watchedPlaceholders,
} from "../src/sandbox/mount-points.js";

const WORKER = resolve("packages/engine/testing/sandbox-mount-point-worker.ts");
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
});

/** 起一个别的进程，拿着共享锁，等它说 held。 */
async function holderProcess(dir: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--import=tsx", WORKER, "hold", dir], { stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  await new Promise<void>((done, fail) => {
    child.stdout!.on("data", (data: Buffer) => { if (data.toString().includes("held")) done(); });
    child.on("exit", (code) => fail(new Error(`holder exited with ${code}`)));
  });
  return child;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) done();
    else child.on("exit", () => done());
  });
}

function placeholders(root: string) {
  const file = join(root, ".gitconfig");
  const dir = join(root, ".local");
  writeFileSync(file, "");
  mkdirSync(dir);
  return { file, dir };
}

describe("mount point lease", () => {
  it("keeps every placeholder after the command releases, and only records it", async () => {
    const lock = tempDir("plc-mp-lock-");
    const { file, dir } = placeholders(tempDir("plc-mp-work-"));
    const lease = await acquireMountPointLease(lock);
    lease.release([file, dir]);
    // 不删：Claude Code 沙箱可能正绑在上面。
    expect(existsSync(file)).toBe(true);
    expect(existsSync(dir)).toBe(true);
    expect(registeredPlaceholders(lock).sort()).toEqual([file, dir].sort());
    expect(plcSandboxesRunning(lock)).toBe(false);
  });

  it("tells whether another process runs a plc sandbox, also after that process is killed", async () => {
    const lock = tempDir("plc-mp-lock-");
    const holder = await holderProcess(lock);
    expect(plcSandboxesRunning(lock)).toBe(true);
    holder.kill("SIGKILL");
    await exited(holder);
    // 内核在进程退出时放掉它的锁。
    expect(plcSandboxesRunning(lock)).toBe(false);
  }, 30_000);

  it("waits while something holds the exclusive lock, and says so when it takes too long", async () => {
    const lock = tempDir("plc-mp-lock-");
    // 先建好目录和锁文件。
    (await acquireMountPointLease(lock)).release([]);
    const other = new Database(join(lock, "lock.sqlite"), { timeout: 0 });
    other.exec("BEGIN EXCLUSIVE");
    try {
      const refused = await acquireMountPointLease(lock, { waitMs: 50 }).then(() => null, (error: Error) => error);
      expect(refused?.message).toMatch(/拿不到占位挂载点的锁/);
      expect(refused?.message).toMatch(/命令没有运行/);
      const waiting = acquireMountPointLease(lock, { waitMs: 5_000 });
      setTimeout(() => other.exec("COMMIT"), 100);
      (await waiting).release([]);
    } finally {
      other.close();
    }
  });

  it("drops the record of a placeholder that is gone, not the placeholder of another", async () => {
    const lock = tempDir("plc-mp-lock-");
    const { file, dir } = placeholders(tempDir("plc-mp-work-"));
    (await acquireMountPointLease(lock)).release([file, dir]);
    rmSync(file);
    expect(registeredPlaceholders(lock)).toEqual([dir]);
    expect(readdirSync(join(lock, "placeholders"))).toHaveLength(1);
  });
});

describe("watchedPlaceholders", () => {
  it("watches the empty placeholders of this command's denied paths, and plc's own above them", () => {
    const work = tempDir("plc-mp-watch-");
    const { file, dir } = placeholders(work);
    const written = join(work, ".bashrc");
    writeFileSync(written, "echo hi\n");
    const unrelated = join(work, ".other");
    mkdirSync(unrelated);
    // .local 是 .local/share/keyrings 的占位（上级不存在时占位建在上级）；.other 不是这条命令的禁写路径。
    const denied = [file, written, join(dir, "share", "keyrings")];
    expect(watchedPlaceholders(denied, [dir, unrelated]).sort()).toEqual([file, dir].sort());
    // 没有 plc 的记录时，上级目录不当占位：它可能是用户自己的空目录。
    expect(watchedPlaceholders(denied, [])).toEqual([file]);
    expect(placeholderFor(dir, denied)).toBe(true);
    expect(placeholderFor(unrelated, denied)).toBe(false);
  });
});

// 工作目录里留下的空占位文件（.gitconfig、.mcp.json 这类）不能出现在 git status 里，不能混进提交（2026-12-21 用户）。
describe("excludeFromGit", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, {
    cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const NAMES = [".gitconfig", ".mcp.json", ".bashrc"];

  function repository() {
    const root = tempDir("plc-mp-git-");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "README.md"), "hi\n");
    git(root, "add", "README.md");
    git(root, "-c", "user.name=Ethan", "-c", "user.email=ethan@example.com", "commit", "-q", "-m", "init");
    return root;
  }

  it("keeps the placeholders of the working directory out of git status, in a repository and a linked worktree", () => {
    const root = repository();
    const linked = join(tempDir("plc-mp-git-linked-"), "wt");
    git(root, "worktree", "add", "-q", linked);
    // 先在链接的 worktree 里：写进的是两边共用的 info/exclude，主仓库那边之后本来就干净。
    for (const [index, dir] of [linked, root].entries()) {
      const paths = NAMES.map((name) => join(dir, name));
      for (const path of paths) writeFileSync(path, "");
      if (index === 0) expect(git(dir, "status", "--porcelain")).not.toBe("");
      excludeFromGit(paths, dir);
      expect(git(dir, "status", "--porcelain")).toBe("");
      // 文件还在：占位不删。
      for (const path of paths) expect(existsSync(path)).toBe(true);
    }
    // 链接的 worktree 写进主仓库的 info/exclude（git 只读那一份）。
    // git 在 .git 文件里写的是真实路径（macOS 上 /tmp 是 /private/tmp 的链接）。
    expect(gitExcludeFor(join(linked, ".gitconfig"))?.exclude).toBe(join(realpathSync(root), ".git", "info", "exclude"));
    const exclude = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    expect(exclude.match(/plc: empty placeholders/g)).toHaveLength(1);
    // 再写一次不重复。
    excludeFromGit(NAMES.map((name) => join(root, name)), root);
    expect(readFileSync(join(root, ".git", "info", "exclude"), "utf8")).toBe(exclude);
  });

  it("leaves out what is outside the working directory, inside .git, not empty, or not a file", () => {
    const root = repository();
    const work = join(root, "app");
    mkdirSync(work);
    const outside = join(root, ".zshrc");
    const written = join(work, ".bashrc");
    const folder = join(work, ".vscode");
    const hooks = join(root, ".git", "hooks-placeholder");
    writeFileSync(outside, "");
    writeFileSync(written, "echo hi\n");
    mkdirSync(folder);
    writeFileSync(hooks, "");
    const before = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    excludeFromGit([outside, written, folder, hooks], work);
    expect(readFileSync(join(root, ".git", "info", "exclude"), "utf8")).toBe(before);
    expect(gitExcludeFor(join(tempDir("plc-mp-nogit-"), ".gitconfig"))).toBeNull();
  });
});

describe("brokenMountPoints", () => {
  it("names a placeholder that something wrote into, and not one that is absent", () => {
    const work = tempDir("plc-mp-broken-");
    const { file, dir } = placeholders(work);
    const written = join(work, ".bashrc");
    writeFileSync(written, "x");
    const filled = join(work, ".config");
    mkdirSync(filled);
    writeFileSync(join(filled, "hook"), "");
    const swapped = join(work, ".profile");
    symlinkSync("/etc/hosts", swapped);
    const gone = join(work, ".zshrc");

    expect(brokenMountPoints([file, dir])).toEqual([]);
    const broken = brokenMountPoints([file, written, filled, swapped, gone]);
    expect(broken).toEqual([
      expect.stringContaining(`${written}（被写进了内容）`),
      expect.stringContaining(`${filled}（里面多了文件）`),
      expect.stringContaining(`${swapped}（被换成了别的东西）`),
    ]);
    // 没有绑的占位本来就不在主机上。
    expect(brokenMountPoints([gone])).toEqual([]);
  });
});
