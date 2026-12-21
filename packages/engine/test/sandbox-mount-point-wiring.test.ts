// 工单 #817：Linux 上 sandboxedBashOperations 从包装之前到命令结束都拿着占位挂载点的共享锁，接手 sandbox-runtime
// 记下的占位文件，命令结束后检查它们，再交给锁去删。#816 的重跑留着，给不拿这把锁的程序兜底。
// sandbox-runtime 换成假的：包装出来的命令先建占位文件（真的 bubblewrap 也是在命令运行前建），再跑命令。
// 只在 Linux 上做，这里把 process.platform 换成 linux。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sandboxPolicy, SANDBOX_MOUNT_POINT_DIR_ENV } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";

const fake = vi.hoisted(() => ({
  // 下一次包装时要建的占位文件，和 sandbox-runtime 记下、还没被接手的。
  placeholders: [] as string[],
  tracked: [] as string[],
  // 还要失败几次：每次包装出来的命令不建占位文件，只打印这段 bubblewrap 的报错并失败（沙箱没建成）。
  failures: [] as string[],
  wraps: 0,
  cleanups: 0,
}));

vi.mock("@anthropic-ai/sandbox-runtime", () => ({
  SandboxManager: {
    isSupportedPlatform: () => true,
    initialize: async () => undefined,
    reset: async () => undefined,
    cleanupAfterCommand: () => { fake.cleanups += 1; },
    wrapWithSandboxArgv: async (command: string) => {
      fake.wraps += 1;
      const failure = fake.failures.shift();
      if (failure !== undefined) {
        // sandbox-runtime 已经记下了占位文件，bubblewrap 还没建就失败了。
        fake.tracked.push(...fake.placeholders);
        return { argv: ["/bin/sh", "-c", "printf '%s\\n' \"$1\" >&2; exit 1", "sh", failure] };
      }
      const make = fake.placeholders.map((path) => `: > '${path}'`).join("; ");
      fake.tracked.push(...fake.placeholders);
      return { argv: ["/bin/sh", "-c", `${make ? `${make}; ` : ""}${command}`] };
    },
  },
}));

vi.mock("@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js", () => ({
  takeBwrapMountPoints: () => fake.tracked.splice(0),
}));

const lockDir = tempDir("plc-mp-wiring-lock-");
process.env[SANDBOX_MOUNT_POINT_DIR_ENV] = lockDir;
const { resetSandboxForTests, sandboxedBashOperations } = await import("../src/sandbox/bash.js");
const { acquireMountPointLease, sweepMountPoints } = await import("../src/sandbox/mount-points.js");

const SETUP_FAILURE = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.local/share/keyrings: Unable to remount "
  + "destination \"/newroot/home/alice/.local/share/keyrings\" with correct flags: No such file or directory";

describe("sandboxed bash with the mount point lease (Linux)", () => {
  const cwd = tempDir("plc-mp-wiring-");
  const placeholder = join(cwd, ".gitconfig");
  const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "lead", writable: [cwd], env: {}, home: cwd, dataDir: join(cwd, ".plc") }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

  async function run(command: string) {
    let output = "";
    const result = await ops.exec(command, cwd, { onData: (data) => { output += data.toString(); }, timeout: 30 });
    return { exitCode: result.exitCode, output: output.trim() };
  }

  beforeAll(() => Object.defineProperty(process, "platform", { ...platform, value: "linux" }));
  afterAll(() => {
    Object.defineProperty(process, "platform", platform);
    delete process.env[SANDBOX_MOUNT_POINT_DIR_ENV];
  });

  beforeEach(async () => {
    fake.placeholders = [placeholder];
    fake.tracked = [];
    fake.failures = [];
    fake.wraps = 0;
    fake.cleanups = 0;
    await resetSandboxForTests();
  });

  it("holds the lease while the command runs and removes the placeholder after it", async () => {
    const running = run("sleep 0.5; echo ran");
    await vi.waitFor(() => expect(existsSync(placeholder)).toBe(true), { timeout: 5_000 });
    // 命令还在跑：别的进程这时删不了占位文件。
    expect(sweepMountPoints(lockDir)).toBe(false);
    expect(await running).toEqual({ exitCode: 0, output: "ran" });
    expect(existsSync(placeholder)).toBe(false);
    expect(fake.cleanups).toBe(1);
  });

  it("leaves the placeholder to another process that still runs a sandbox", async () => {
    const other = await acquireMountPointLease(lockDir);
    expect(await run("echo ran")).toEqual({ exitCode: 0, output: "ran" });
    expect(existsSync(placeholder)).toBe(true);
    other.release([]);
    expect(existsSync(placeholder)).toBe(false);
  });

  it("reports a deny that did not hold instead of returning the result", async () => {
    const error = await run(`echo leaked > '${placeholder}'; echo ran`).then(() => null, (failure: Error) => failure);
    expect(error?.message).toMatch(/禁写规则在命令运行期间没守住/);
    expect(error?.message).toContain(`${placeholder}（被写进了内容）`);
    // 写进了内容的文件不当占位文件删。
    expect(readFileSync(placeholder, "utf8")).toBe("leaked\n");
  });

  // 别的程序（不拿这把锁）在命令运行时删掉了占位文件：绑定脱落，命令写进了禁写的路径。
  it("reports a write that got through after the placeholder was removed", async () => {
    const error = await run(`rm '${placeholder}'; echo leaked > '${placeholder}'; echo ran`).then(() => null, (failure: Error) => failure);
    expect(error?.message).toMatch(/禁写规则在命令运行期间没守住/);
    expect(error?.message).toContain(`${placeholder}（被写进了内容）`);
  });

  it("does not call a placeholder that is simply absent a failed deny", async () => {
    expect(await run(`rm '${placeholder}'; echo ran`)).toEqual({ exitCode: 0, output: "ran" });
  });

  // 不拿这把锁的程序（Claude Code 执行者自带的 sandbox-runtime）删掉占位文件时，沙箱没建成，重跑兜底（#816）。
  // 两次包装接手的占位文件都交给锁去删。
  it("wraps again after a setup race and hands every taken placeholder to the lock", async () => {
    fake.failures = [SETUP_FAILURE];
    const { bwrapSetupRetryCount } = await import("../src/sandbox/bash.js");
    const before = bwrapSetupRetryCount();
    expect(await run("echo ran")).toEqual({ exitCode: 0, output: "ran" });
    expect(fake.wraps).toBe(2);
    expect(fake.cleanups).toBe(2);
    expect(bwrapSetupRetryCount()).toBe(before + 1);
    expect(existsSync(placeholder)).toBe(false);
  });

  it("gives the bwrap error to the caller when every attempt hits it", async () => {
    const { BWRAP_SETUP_ATTEMPTS } = await import("../src/sandbox/bash.js");
    fake.failures = Array.from({ length: BWRAP_SETUP_ATTEMPTS }, () => SETUP_FAILURE);
    expect(await run("echo ran")).toEqual({ exitCode: 1, output: SETUP_FAILURE });
    expect(fake.wraps).toBe(BWRAP_SETUP_ATTEMPTS);
  });
});
