// 工单 #816：Linux 上别的进程（执行者、并发跑的测试文件）删掉了 bubblewrap 刚绑上的占位文件，沙箱没建成，命令没有运行。
// 2026-12-21 PR #161、#162 的 CI 上，sandbox-secrets 和 sandbox-extension 的命令因此只拿到 bwrap 的报错。
// sandboxedBashOperations 这时要重新包一次再跑，调用方只看到命令自己的输出。
// sandbox-runtime 换成假的：第一次包装出来的命令打印 bubblewrap 的报错并失败，以后的照常跑命令。
// 重跑只在 Linux 上做，这里把 process.platform 换成 linux。
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { sandboxPolicy } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";

const fake = vi.hoisted(() => ({
  // 还要失败几次，和每次失败时打印的 bubblewrap 报错。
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
      if (failure === undefined) return { argv: ["/bin/sh", "-c", command] };
      return { argv: ["/bin/sh", "-c", "printf '%s\\n' \"$1\" >&2; exit 1", "sh", failure] };
    },
  },
}));

const { BWRAP_SETUP_ATTEMPTS, resetSandboxForTests, sandboxedBashOperations } = await import("../src/sandbox/bash.js");

const REMOUNT_RACE = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.local/share/keyrings: Unable to remount "
  + "destination \"/newroot/home/alice/.local/share/keyrings\" with correct flags: No such file or directory";
const MOUNT_TABLE_RACE = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/work/acme/.gitconfig: Unable to find "
  + "\"/newroot/home/alice/work/acme/.gitconfig\" in mount table";

describe("sandboxed bash when another process removes a mount point during bwrap setup", () => {
  const cwd = tempDir("plc-sbx-race-");
  const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "lead", writable: [cwd], env: {}, home: cwd, dataDir: join(cwd, ".plc") }));
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

  async function run(command: string) {
    let output = "";
    const result = await ops.exec(command, cwd, { onData: (data) => { output += data.toString(); }, timeout: 30 });
    return { exitCode: result.exitCode, output: output.trim() };
  }

  beforeAll(() => Object.defineProperty(process, "platform", { ...platform, value: "linux" }));
  afterAll(() => Object.defineProperty(process, "platform", platform));

  beforeEach(async () => {
    fake.failures = [];
    fake.wraps = 0;
    fake.cleanups = 0;
    await resetSandboxForTests();
  });

  it.each([["remount", REMOUNT_RACE], ["mount table", MOUNT_TABLE_RACE]])(
    "wraps again after the %s failure and returns only the command's output",
    async (_name, failure) => {
      fake.failures = [failure];
      const result = await run("echo ran");
      expect(result).toEqual({ exitCode: 0, output: "ran" });
      expect(fake.wraps).toBe(2);
      // 每次包装都配一次清理：sandbox-runtime 按它数还在跑的沙箱。
      expect(fake.cleanups).toBe(2);
    },
  );

  it("gives the bwrap error to the caller when every attempt hits it", async () => {
    fake.failures = Array.from({ length: BWRAP_SETUP_ATTEMPTS }, () => REMOUNT_RACE);
    const result = await run("echo ran");
    expect(result.exitCode).toBe(1);
    expect(result.output).toBe(REMOUNT_RACE);
    expect(fake.wraps).toBe(BWRAP_SETUP_ATTEMPTS);
  });
});
