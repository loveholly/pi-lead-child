// 工单 #817：几个进程同时起真的 bubblewrap 沙箱，共用同一个工作目录和 home（Lead、执行者、并发跑的测试文件就是这样）。
// 以前一个进程的命令结束时删掉占位文件（工作目录里还没有的 .gitconfig、.bashrc 这类），别的进程的沙箱正绑在上面：
//   - 那边的 bubblewrap 报「Can't bind mount /oldroot/dev/null ...」，命令没有运行（2026-12-21 PR #161、#162 的 CI）；
//   - 那边的命令已经在跑时，绑定脱落，禁写规则不再生效，命令能写 .gitconfig。
// 现在 plc 不删任何占位文件（决定 #82）。这里验证三件事：
//   1. 只有 plc 的进程时：每条命令都跑了，每次写都被挡住，没有一次靠重跑，跑完以后占位文件都还在。
//   2. 另一个进程在 plc 的命令运行时删掉了占位文件：禁写不会悄悄脱落，要么写不进去，要么命令报错。
//   3. 和不拿这把锁的 sandbox-runtime（例如 Claude Code 执行者自带的）同时跑、共用 home：plc 的命令都跑了，
//      禁写都守住了；对方删的只是它自己建的占位，plc 留下的占位它不删。
// 只在 Linux 上用真的 bubblewrap 跑（CI 的 ubuntu runner 装了它）；macOS 的沙箱不建占位文件。
import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_MOUNT_POINT_DIR_ENV, sandboxPolicy } from "@pi-lead-child/core";
import { realSandboxAvailable, tempDir } from "@pi-lead-child/core/testing";

const WORKER = resolve("packages/engine/testing/sandbox-mount-point-worker.ts");
const PROCESSES = 4;
const COMMANDS = 8;
const PARALLEL = 2;
const DENIED = [".gitconfig", ".bashrc", ".zshrc"];
const tryWrites = (dir: string) => `for p in ${DENIED.map((name) => `'${join(dir, name)}'`).join(" ")}; do (echo x > "$p") 2>/dev/null && echo "WROTE $p"; done`;

type Result = { exitCode?: number | null; output: string; error?: string };
type Report = { results: Result[]; retries: number };

function worker(args: string[], lockDir: string): Promise<Report> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import=tsx", WORKER, ...args], {
      env: { ...process.env, [SANDBOX_MOUNT_POINT_DIR_ENV]: lockDir }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    child.on("error", fail);
    child.on("exit", (code) => {
      if (code !== 0) {
        fail(new Error(`worker exited with ${code}: ${stderr}`));
        return;
      }
      const lines = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Result & { retries?: number });
      const tail = lines.at(-1);
      if (tail && "retries" in tail) {
        lines.pop();
        done({ results: lines, retries: tail.retries ?? -1 });
      } else {
        done({ results: lines, retries: 0 });
      }
    });
  });
}

const unexpected = (results: Result[]) =>
  results.filter((result) => result.error !== undefined || result.exitCode !== 0 || result.output !== "done");

describe.runIf(realSandboxAvailable && process.platform === "linux")("several processes start bubblewrap sandboxes at once", () => {
  it("runs every command, blocks every denied write, needs no retry and keeps the placeholders", async () => {
    const cwd = tempDir("plc-sbx-concurrent-");
    const lockDir = tempDir("plc-sbx-concurrent-lock-");
    const command = `sleep 0.$((RANDOM % 4)); ${tryWrites(cwd)}; echo done`;
    const reports = await Promise.all(Array.from({ length: PROCESSES }, () =>
      worker(["run", cwd, String(COMMANDS), String(PARALLEL), command], lockDir)));
    const results = reports.flatMap((report) => report.results);

    expect(results).toHaveLength(PROCESSES * COMMANDS);
    expect(unexpected(results)).toEqual([]);
    // 都是 plc 的进程：plc 不删占位文件，它们之间没有竞争，#816 的重跑一次也没用上。
    expect(reports.map((report) => report.retries)).toEqual(Array.from({ length: PROCESSES }, () => 0));
    // 跑完以后占位文件还在，还是空的。
    for (const name of DENIED) expect(readFileSync(join(cwd, name), "utf8")).toBe("");
  }, 240_000);

  it("does not let a deny lapse silently when another process removes a placeholder mid-command", async () => {
    const cwd = tempDir("plc-sbx-removed-");
    const lockDir = tempDir("plc-sbx-removed-lock-");
    process.env[SANDBOX_MOUNT_POINT_DIR_ENV] = lockDir;
    const { resetSandboxForTests, sandboxedBashOperations } = await import("../src/sandbox/bash.js");
    await resetSandboxForTests();
    try {
      const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "executor", writable: [cwd], env: {}, home: cwd, dataDir: join(cwd, ".plc-data") }));
      const run = async (command: string) => {
        let output = "";
        try {
          const result = await ops.exec(command, cwd, { onData: (data) => { output += data.toString(); }, timeout: 60 });
          return { exitCode: result.exitCode, output: output.trim(), error: null as string | null };
        } catch (error) {
          return { exitCode: null, output: output.trim(), error: error instanceof Error ? error.message : String(error) };
        }
      };
      // 第一条命令建好占位文件，之后一直留着。
      expect(await run("echo first")).toMatchObject({ exitCode: 0, output: "first" });
      const target = join(cwd, ".gitconfig");
      expect(existsSync(target)).toBe(true);
      // 第二条命令运行时，另一个进程（这里是测试自己）删掉主机上的占位文件，命令接着试着写它。
      const running = run(`sleep 1; ${tryWrites(cwd)}; echo done`);
      await new Promise((done) => setTimeout(done, 400));
      rmSync(target);
      const outcome = await running;
      const blocked = outcome.error === null && outcome.output === "done";
      const reported = outcome.error !== null && outcome.error.includes("禁写规则在命令运行期间没守住");
      // 要么写不进去，要么明确报错；不能写进去了还当成正常结果交出去。
      expect(blocked || reported, JSON.stringify(outcome)).toBe(true);
    } finally {
      await resetSandboxForTests();
      delete process.env[SANDBOX_MOUNT_POINT_DIR_ENV];
    }
  }, 120_000);

  it("runs next to a sandbox-runtime that does not take the lock and shares the home", async () => {
    const home = tempDir("plc-sbx-shared-home-");
    const plcCwd = tempDir("plc-sbx-shared-plc-");
    const externalCwd = tempDir("plc-sbx-shared-external-");
    const lockDir = tempDir("plc-sbx-shared-lock-");
    const command = `sleep 0.$((RANDOM % 4)); ${tryWrites(home)}; echo done`;
    const plc = Array.from({ length: 2 }, () =>
      worker(["run", plcCwd, String(COMMANDS), String(PARALLEL), command, home], lockDir));
    const external = Array.from({ length: 2 }, () => worker(["external", externalCwd, home, String(COMMANDS), command], lockDir));
    const [plcReports, externalReports] = await Promise.all([Promise.all(plc), Promise.all(external)]);

    // plc 的命令都跑了，禁写都守住了。对方在 plc 的占位出现之前删掉自己的占位时，重跑兜底，所以这里不要求重跑次数为 0。
    expect(unexpected(plcReports.flatMap((report) => report.results))).toEqual([]);
    // 对方的命令也都跑了：plc 从不删它正绑着的占位文件。
    expect(unexpected(externalReports.flatMap((report) => report.results))).toEqual([]);
    // plc 建的占位留着；对方只删它自己建的，plc 留下的它当成已有的文件，不删。
    for (const name of DENIED) {
      const path = join(home, name);
      if (existsSync(path)) expect(readFileSync(path, "utf8")).toBe("");
    }
  }, 240_000);
});
