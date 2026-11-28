// #592：daemon 自己新建的启动目录（plc-launch-*）要等垫片退出以后才删除，删除以后才发 close。
// 以前 close 之后立刻删除目录，垫片这时可能还在关闭控制 socket（删除 ctl.sock）。Linux 上 Node 24 的 rmSync
// 遇到同时被删的条目会只删一部分却不报错，测试文件结束时目录还在，CI 判这个文件失败。
// #595：#592 只让 close 等删除目录。pi 的 adapter 在 exit 上结束 Run，启动失败时在 error 上结束 Run，
// 测试读完事件就结束，pi-runtime.test.ts 因此偶尔留下目录。所以每个结束事件（error、exit、close）都要等删除目录。
// 这里用一个假垫片，不起真实进程，所以不需要 unix socket：只检查「垫片退出」和「删除目录、发结束事件」的先后。
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { LAUNCH_FILES, LaunchedProcess } from "../src/launcher.js";

class FakeShim extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kills: string[] = [];
  onKill: (signal: NodeJS.Signals) => void = () => {};

  exit(signal: NodeJS.Signals | null = null): void {
    if (signal) this.signalCode = signal;
    else this.exitCode = 0;
    this.emit("exit", this.exitCode, this.signalCode);
  }

  kill(signal: NodeJS.Signals): boolean {
    this.kills.push(signal);
    this.onKill(signal);
    return true;
  }
}

// 一个正在运行的启动目录：输出为空，还没有退出记录。
function runningLaunchDir(): string {
  const dir = join(tempDir("plc-launch-close-"), "launch");
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, LAUNCH_FILES.output), "");
  writeFileSync(join(dir, LAUNCH_FILES.control), "");
  return dir;
}

// 一个已经结束的启动目录：输出为空，退出记录已经写好。垫片写完退出记录以后、退出之前，就是这个样子。
function finishedLaunchDir(): string {
  const dir = runningLaunchDir();
  writeFileSync(join(dir, LAUNCH_FILES.exit), `${JSON.stringify({
    version: 1, runId: 7, shimPid: 999_999, childPid: null, exitCode: 0, signal: null, spawnError: null,
    outputBytes: 0, endedAt: new Date().toISOString(),
  })}\n`);
  return dir;
}

const SPAWN_ERROR = {
  message: "spawn /definitely/missing/cli ENOENT", code: "ENOENT", errno: -2, syscall: "spawn /definitely/missing/cli",
  path: "/definitely/missing/cli",
};

function launched(
  shim: FakeShim, dir: string, spawnError: typeof SPAWN_ERROR | null = null, options: { shimExitWaitMs?: number } = {},
): LaunchedProcess {
  return new LaunchedProcess({
    shim: shim as unknown as ChildProcess,
    identity: { version: 1, pid: 999_999, childPid: null, token: "t", dir, controlPath: join(dir, LAUNCH_FILES.control) },
    spawnError,
    hasStdin: false,
    removeDirOnClose: true,
    control: null,
    ...options,
  });
}

// 每个结束事件到来时，启动目录还在不在。close 到来时兑现。
function dirAtEachEvent(child: LaunchedProcess, dir: string): { done: Promise<Record<string, boolean>>; fired: () => string[] } {
  const seen: Record<string, boolean> = {};
  for (const event of ["error", "exit"]) {
    child.once(event, () => { seen[event] = existsSync(dir); });
  }
  const done = new Promise<Record<string, boolean>>((resolve) => child.once("close", () => {
    seen.close = existsSync(dir);
    resolve(seen);
  }));
  return { done, fired: () => Object.keys(seen) };
}

function closed(child: LaunchedProcess): { done: Promise<void>; fired: () => boolean } {
  let fired = false;
  const done = new Promise<void>((resolve) => child.once("close", () => {
    fired = true;
    resolve();
  }));
  return { done, fired: () => fired };
}

describe("the launch directory that the launcher created itself", () => {
  it("is removed only after the shim exits, and before exit and close", async () => {
    const dir = finishedLaunchDir();
    const shim = new FakeShim();
    const child = launched(shim, dir);
    const events = dirAtEachEvent(child, dir);
    // 退出记录已经可读，CLI 已经退出。垫片还没有退出：它可能还在用这个目录，所以还没有结束事件。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.fired()).toEqual([]);
    expect(existsSync(dir)).toBe(true);

    shim.exit();
    expect(await events.done).toEqual({ exit: false, close: false });
  });

  // pi 的 adapter 在 error 上结束启动失败的 Run（pi.ts 的 error 处理）。
  it("is removed before error when the CLI cannot start", async () => {
    const dir = finishedLaunchDir();
    const shim = new FakeShim();
    const child = launched(shim, dir, SPAWN_ERROR);
    const events = dirAtEachEvent(child, dir);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events.fired()).toEqual([]);

    shim.exit();
    expect(await events.done).toEqual({ error: false, close: false });
  });

  // 垫片被 SIGKILL，没有留下退出记录。
  it("is removed before exit when the shim is killed", async () => {
    const dir = runningLaunchDir();
    const shim = new FakeShim();
    const child = launched(shim, dir);
    const events = dirAtEachEvent(child, dir);
    child.stderr.resume();
    shim.exit("SIGKILL");
    expect(await events.done).toEqual({ exit: false, close: false });
  });

  // 垫片写完退出记录却一直不退出：到时间 SIGKILL 它，等它退出以后再删除目录。
  it("kills a shim that does not exit in time, and removes the directory after it exits", async () => {
    const dir = finishedLaunchDir();
    const shim = new FakeShim();
    const child = launched(shim, dir, null, { shimExitWaitMs: 50 });
    const events = dirAtEachEvent(child, dir);
    const atKill: { dir: boolean; events: string[] }[] = [];
    shim.onKill = (signal) => {
      atKill.push({ dir: existsSync(dir), events: events.fired() });
      setImmediate(() => shim.exit(signal));
    };
    expect(await events.done).toEqual({ exit: false, close: false });
    expect(shim.kills).toEqual(["SIGKILL"]);
    expect(atKill).toEqual([{ dir: true, events: [] }]);
  });

  it("is removed right away when the shim has already exited", async () => {
    const dir = finishedLaunchDir();
    const shim = new FakeShim();
    shim.exitCode = 0;
    const child = launched(shim, dir);
    await closed(child).done;
    expect(existsSync(dir)).toBe(false);
  });
});
