// 工单 #817：Linux 上 sandboxedBashOperations 从包装之前到命令结束都拿着占位挂载点的共享锁，接手 sandbox-runtime
// 记下的占位文件，命令结束后检查禁写路径有没有被写穿。占位文件一个都不删（决定 #82），#816 的重跑留着兜底。
// sandbox-runtime 换成假的：和真的一样，只记下包装时还不存在的路径；包装出来的命令先建这些占位文件（真的 bubblewrap
// 也是在命令运行前建），再跑命令。
// 只在 Linux 上做，这里把 process.platform 换成 linux。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
      const absent = fake.placeholders.filter((path) => !existsSync(path));
      fake.tracked.push(...absent);
      const failure = fake.failures.shift();
      if (failure !== undefined) {
        // sandbox-runtime 已经记下了占位文件，bubblewrap 还没建就失败了。
        return { argv: ["/bin/sh", "-c", "printf '%s\\n' \"$1\" >&2; exit 1", "sh", failure] };
      }
      const make = absent.map((path) => `: > '${path}'`).join("; ");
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
const { plcSandboxesRunning } = await import("../src/sandbox/mount-points.js");

const SETUP_FAILURE = "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.local/share/keyrings: Unable to remount "
  + "destination \"/newroot/home/alice/.local/share/keyrings\" with correct flags: No such file or directory";

describe("sandboxed bash with the mount point lease (Linux)", () => {
  // 每条用例一个新的工作目录：占位文件会一直留着。
  let cwd = "";
  let placeholder = "";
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
    cwd = tempDir("plc-mp-wiring-");
    placeholder = join(cwd, ".gitconfig");
    fake.placeholders = [placeholder];
    fake.tracked = [];
    fake.failures = [];
    fake.wraps = 0;
    fake.cleanups = 0;
    await resetSandboxForTests();
  });

  afterEach(() => vi.restoreAllMocks());

  it("holds the lease while the command runs and keeps the placeholder after it", async () => {
    const running = run("sleep 0.5; echo ran");
    await vi.waitFor(() => expect(existsSync(placeholder)).toBe(true), { timeout: 5_000 });
    expect(plcSandboxesRunning(lockDir)).toBe(true);
    expect(await running).toEqual({ exitCode: 0, output: "ran" });
    // plc 不删占位文件：Claude Code 沙箱可能正绑在上面（决定 #82）。
    expect(existsSync(placeholder)).toBe(true);
    expect(readFileSync(placeholder, "utf8")).toBe("");
    expect(fake.cleanups).toBe(1);
    // 第二条命令看到占位文件已经在，sandbox-runtime 不再记下它，也就不会有谁去删。
    expect(await run("echo again")).toEqual({ exitCode: 0, output: "again" });
    expect(fake.tracked).toEqual([]);
    expect(existsSync(placeholder)).toBe(true);
  });

  // pi 执行者的进程工作目录就是它的 worktree：sandbox-runtime 在那里建的占位留着，但不能出现在 git status 里（2026-12-21 用户）。
  it("leaves git status clean after running in a git worktree", async () => {
    const git = (dir: string, ...args: string[]) => execFileSync("git", args, {
      cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });
    const repo = tempDir("plc-mp-wiring-repo-");
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "hi\n");
    git(repo, "add", "README.md");
    git(repo, "-c", "user.name=Ethan", "-c", "user.email=ethan@example.com", "commit", "-q", "-m", "init");
    const worktree = join(tempDir("plc-mp-wiring-wt-"), "wt");
    git(repo, "worktree", "add", "-q", worktree);
    cwd = worktree;
    const names = [".gitconfig", ".mcp.json", ".bashrc"];
    fake.placeholders = names.map((name) => join(worktree, name));
    const saved = process.cwd();
    process.chdir(worktree);
    try {
      expect(await run("echo ran")).toEqual({ exitCode: 0, output: "ran" });
    } finally {
      process.chdir(saved);
    }
    for (const name of names) expect(existsSync(join(worktree, name))).toBe(true);
    expect(git(worktree, "status", "--porcelain")).toBe("");
  });

  // 占位一直留着，所以本来是目录的禁写路径不能留成空文件（2026-12-21 PR #164 的 CI：~/.config/systemd/user、数据目录的
  // agent、backups 留成空文件以后谁也建不了这个目录）。包装之前先建成空目录，sandbox-runtime 就不再给它建占位。
  it("creates the folder-type denied paths as folders before the wrap", async () => {
    expect(await run("echo ran")).toEqual({ exitCode: 0, output: "ran" });
    for (const path of [".config/systemd/user", ".local/share/keyrings", ".ssh", join(".plc", "agent"), join(".plc", "backups")]) {
      expect(statSync(join(cwd, path)).isDirectory(), path).toBe(true);
    }
    // macOS 才有的条目在 Linux 上不挡，也就不会在 home 里留下 Library。
    expect(existsSync(join(cwd, "Library"))).toBe(false);
  });

  it("reports a deny that did not hold instead of returning the result", async () => {
    const error = await run(`echo leaked > '${placeholder}'; echo ran`).then(() => null, (failure: Error) => failure);
    expect(error?.message).toMatch(/禁写规则在命令运行期间没守住/);
    expect(error?.message).toContain(`${placeholder}（被写进了内容）`);
    expect(readFileSync(placeholder, "utf8")).toBe("leaked\n");
  });

  // 模拟另一个进程（例如 Claude Code 执行者自带的 sandbox-runtime）：plc 的命令还在跑时，它删掉了留下来的占位文件，
  // plc 沙箱里的绑定跟着脱落，命令接着写进了禁写的路径。不能悄悄放过。
  it("reports a write that got through after another process removed a kept placeholder mid-command", async () => {
    expect(await run("echo first")).toEqual({ exitCode: 0, output: "first" });
    expect(existsSync(placeholder)).toBe(true);
    const running = run(`sleep 0.5; echo leaked > '${placeholder}'; echo ran`).then(() => null, (failure: Error) => failure);
    await new Promise((resolve) => setTimeout(resolve, 150));
    rmSync(placeholder);
    const error = await running;
    expect(error?.message).toMatch(/禁写规则在命令运行期间没守住/);
    expect(error?.message).toContain(`${placeholder}（被写进了内容）`);
  });

  it("does not call a placeholder that is simply absent a failed deny", async () => {
    expect(await run(`rm '${placeholder}'; echo ran`)).toEqual({ exitCode: 0, output: "ran" });
  });

  // 别的程序在 plc 的占位出现之前自己建了一个、又删掉时，沙箱没建成，重跑兜底（#816），日志写明是哪个路径。
  it("wraps again after a setup race and logs which path another process removed", async () => {
    fake.failures = [SETUP_FAILURE];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { bwrapSetupRetryCount } = await import("../src/sandbox/bash.js");
    const before = bwrapSetupRetryCount();
    expect(await run("echo ran")).toEqual({ exitCode: 0, output: "ran" });
    expect(fake.wraps).toBe(2);
    expect(fake.cleanups).toBe(2);
    expect(bwrapSetupRetryCount()).toBe(before + 1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("/home/alice/.local/share/keyrings 被别的进程删掉了");
    expect(existsSync(placeholder)).toBe(true);
  });

  it("gives the bwrap error to the caller when every attempt hits it", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { BWRAP_SETUP_ATTEMPTS } = await import("../src/sandbox/bash.js");
    fake.failures = Array.from({ length: BWRAP_SETUP_ATTEMPTS }, () => SETUP_FAILURE);
    expect(await run("echo ran")).toEqual({ exitCode: 1, output: SETUP_FAILURE });
    expect(fake.wraps).toBe(BWRAP_SETUP_ATTEMPTS);
  });
});
