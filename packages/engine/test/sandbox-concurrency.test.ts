// 工单 #817：几个进程同时起真的 bubblewrap 沙箱，共用同一个工作目录和 home（Lead、执行者、并发跑的测试文件就是这样）。
// 以前一个进程的命令结束时删掉占位文件（工作目录里还没有的 .gitconfig、.bashrc 这类），别的进程的沙箱正绑在上面：
//   - 那边的 bubblewrap 报「Can't bind mount /oldroot/dev/null ...」，命令没有运行（2026-12-21 PR #161、#162 的 CI）；
//   - 那边的命令已经在跑时，绑定脱落，禁写规则不再生效，命令能写 .gitconfig。
// 这里每条命令先等一会儿（让别的进程的命令在这期间结束），再试着写这几个禁写的路径。
// 修好以后：每条命令都跑了，每次写都被挡住，没有一次靠重跑，全部结束后没有留下占位文件。
// 只在 Linux 上用真的 bubblewrap 跑（CI 的 ubuntu runner 装了它）；macOS 的沙箱不建占位文件。
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { SANDBOX_MOUNT_POINT_DIR_ENV } from "@pi-lead-child/core";
import { realSandboxAvailable, tempDir } from "@pi-lead-child/core/testing";

const WORKER = resolve("packages/engine/testing/sandbox-mount-point-worker.ts");
const PROCESSES = 4;
const COMMANDS = 8;
const PARALLEL = 2;
const DENIED = [".gitconfig", ".bashrc", ".zshrc"];
const COMMAND = `sleep 0.$((RANDOM % 4)); for p in ${DENIED.join(" ")}; do (echo x > "$p") 2>/dev/null && echo "WROTE $p"; done; echo done`;

type Result = { exitCode?: number | null; output: string; error?: string };
type Report = { results: Result[]; retries: number };

function worker(cwd: string, lockDir: string): Promise<Report> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import=tsx", WORKER, "run", cwd, String(COMMANDS), String(PARALLEL), COMMAND], {
      env: { ...process.env, [SANDBOX_MOUNT_POINT_DIR_ENV]: lockDir }, stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => { stdout += data.toString(); });
    child.stderr.on("data", (data: Buffer) => { stderr += data.toString(); });
    child.on("error", fail);
    child.on("exit", (code) => {
      if (code !== 0) fail(new Error(`worker exited with ${code}: ${stderr}`));
      else {
        const lines = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as Result & { retries?: number });
        const tail = lines.pop();
        done({ results: lines, retries: tail?.retries ?? -1 });
      }
    });
  });
}

describe.runIf(realSandboxAvailable && process.platform === "linux")("several processes start bubblewrap sandboxes at once", () => {
  it("runs every command, blocks every denied write and leaves no placeholder behind", async () => {
    const cwd = tempDir("plc-sbx-concurrent-");
    const lockDir = tempDir("plc-sbx-concurrent-lock-");
    const reports = await Promise.all(Array.from({ length: PROCESSES }, () => worker(cwd, lockDir)));
    const results = reports.flatMap((report) => report.results);

    expect(results).toHaveLength(PROCESSES * COMMANDS);
    const unexpected = results.filter((result) => result.error !== undefined || result.exitCode !== 0 || result.output !== "done");
    expect(unexpected).toEqual([]);
    for (const name of DENIED) expect(existsSync(join(cwd, name))).toBe(false);
    expect(readdirSync(join(lockDir, "pending"))).toEqual([]);
    // 都是 plc 的进程：锁让它们之间没有竞争，#816 的重跑一次也没用上。
    expect(reports.map((report) => report.retries)).toEqual(Array.from({ length: PROCESSES }, () => 0));
  }, 240_000);
});
