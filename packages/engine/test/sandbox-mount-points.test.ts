// 工单 #817：Linux 上 bubblewrap 给不存在的禁写路径建的占位文件，只在没有任何进程的沙箱在跑时才删。
// 以前每个进程只等自己的沙箱（sandbox-runtime 的 activeSandboxCount），删掉的占位文件可能正被别的进程的沙箱用着：
// 那边的 bubblewrap 建不成沙箱，或者正在跑的命令的禁写规则悄悄脱落。这里验证锁本身（所有系统都跑，不用 bubblewrap）。
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, existsSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { acquireMountPointLease, brokenMountPoints, sweepMountPoints } from "../src/sandbox/mount-points.js";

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
  it("removes the placeholders only when the last lease is released", async () => {
    const lock = tempDir("plc-mp-lock-");
    const work = tempDir("plc-mp-work-");
    const { file, dir } = placeholders(work);
    const written = join(work, ".bashrc");
    writeFileSync(written, "echo hi\n");
    const first = await acquireMountPointLease(lock);
    const second = await acquireMountPointLease(lock);

    first.release([file, dir, written]);
    // 另一条命令还拿着锁：它的沙箱可能正绑在这些占位文件上。
    expect(existsSync(file)).toBe(true);
    expect(existsSync(dir)).toBe(true);

    second.release([]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    // 写进了内容的不是占位文件了，不删。
    expect(existsSync(written)).toBe(true);
    expect(readdirSync(join(lock, "pending"))).toEqual([]);
  });

  it("keeps the placeholders while another process holds a lease, and that process removes them when it is done", async () => {
    const lock = tempDir("plc-mp-lock-");
    const { file } = placeholders(tempDir("plc-mp-work-"));
    const holder = await holderProcess(lock);

    const mine = await acquireMountPointLease(lock);
    mine.release([file]);
    expect(existsSync(file)).toBe(true);
    expect(sweepMountPoints(lock)).toBe(false);

    holder.stdin!.end();
    await exited(holder);
    expect(holder.exitCode).toBe(0);
    expect(existsSync(file)).toBe(false);
  }, 30_000);

  it("does not wait for a process that died holding a lease", async () => {
    const lock = tempDir("plc-mp-lock-");
    const { file } = placeholders(tempDir("plc-mp-work-"));
    const holder = await holderProcess(lock);
    (await acquireMountPointLease(lock)).release([file]);
    expect(existsSync(file)).toBe(true);

    holder.kill("SIGKILL");
    await exited(holder);
    // 内核在进程退出时放掉它的锁。
    expect(sweepMountPoints(lock)).toBe(true);
    expect(existsSync(file)).toBe(false);
  }, 30_000);

  it("waits while a sweep holds the exclusive lock, and says so when it takes too long", async () => {
    const lock = tempDir("plc-mp-lock-");
    // 先建好目录和锁文件。
    (await acquireMountPointLease(lock)).release([]);
    const sweeper = new Database(join(lock, "lock.sqlite"), { timeout: 0 });
    sweeper.exec("BEGIN EXCLUSIVE");
    try {
      const refused = await acquireMountPointLease(lock, { waitMs: 50 }).then(() => null, (error: Error) => error);
      expect(refused?.message).toMatch(/拿不到占位挂载点的锁/);
      expect(refused?.message).toMatch(/命令没有运行/);
      const waiting = acquireMountPointLease(lock, { waitMs: 5_000 });
      setTimeout(() => sweeper.exec("COMMIT"), 100);
      const lease = await waiting;
      lease.release([]);
    } finally {
      sweeper.close();
    }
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
