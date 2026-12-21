// 工单 #809：每次执行自己的 $TMPDIR。以前 PLC 启动 CLI 时不设 TMPDIR，Claude Code 命令里的 $TMPDIR 是 /tmp/claude-<uid>，
// 所有工单的执行共用。2026-12-21，#807 的核查把基线代码解压进 /tmp/claude-501/base，覆盖了另一张工单留下的同名文件。
// 决策边界：runItem 给每次执行建一个目录，放进启动请求（tempDir 和 env.TMPDIR）；清理扫描在执行结束满保留期后删掉它。
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTempDir, runTempRoot } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { runItem } from "../src/children/manager.js";
import { RUN_TEMP_RETENTION_MS, sweepRunTempDirs } from "../src/coordinator/run-temp-sweep.js";
import { ClaudeRuntime } from "@pi-lead-child/runtime";
import type { AgentRuntime, RuntimeHandle, RuntimeStartRequest } from "@pi-lead-child/runtime";
import { ReplayRuntime } from "@pi-lead-child/runtime/testing";
import { openDb, type Db } from "@pi-lead-child/store";
import { createItem, createRun, updateRun } from "@pi-lead-child/store";

const TSX = resolve("node_modules/.bin/tsx");
let dir: string;
let db: Db;

beforeEach(() => {
  dir = tempDir("plc-run-temp-dir-");
  db = openDb(join(dir, "plc.db"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", dir);
  // 每条用例自己的上级目录：别的用例留下的执行目录不算进来。
  vi.stubEnv("PLC_RUN_TEMP_ROOT", join(dir, "run-temp"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

// 两次启动都进来以后才一起结束：两次执行同时在跑。
class GatedRuntime implements AgentRuntime {
  readonly id = "claude" as const;
  readonly capabilities = new ClaudeRuntime().capabilities;
  readonly requests: RuntimeStartRequest[] = [];
  private release!: () => void;
  private readonly bothStarted = new Promise<void>((resolve) => { this.release = resolve; });

  constructor(private readonly expected: number) {}

  async start(request: RuntimeStartRequest): Promise<RuntimeHandle> {
    this.requests.push(request);
    if (this.requests.length === this.expected) this.release();
    await this.bothStarted;
    return new ReplayRuntime({
      runtime: "claude",
      events: [
        { type: "run.started", runtime: "claude", model: null },
        { type: "run.completed", exitCode: 0 },
      ],
    }).start(request);
  }
}

function runOpts(runtime: AgentRuntime) {
  return {
    dbPath: join(dir, "plc.db"), dataDir: dir, sessionDir: join(dir, "sessions"), prompt: "work",
    runtime, runtimeId: runtime.id, lingerMs: 0,
  };
}

describe("the temp dir of a run", () => {
  it("differs between two runs that run at the same time, and is the run's TMPDIR", async () => {
    const first = createItem(db, { title: "解压基线", brief: "b", createdBy: "user", workdir: join(dir, "a") });
    const second = createItem(db, { title: "另一张工单", brief: "b", createdBy: "user", workdir: join(dir, "b") });
    const runtime = new GatedRuntime(2);

    const [a, b] = await Promise.all([runItem(db, first, runOpts(runtime)), runItem(db, second, runOpts(runtime))]);

    expect(runtime.requests).toHaveLength(2);
    const byItem = new Map(runtime.requests.map((request) => [request.itemId, request]));
    const root = realpathSync(runTempRoot(dir));
    for (const [itemId, runId] of [[first, a.runId], [second, b.runId]] as const) {
      const request = byItem.get(itemId)!;
      expect(request.tempDir).toBe(join(root, `${itemId}-${runId}`));
      expect(request.env.TMPDIR).toBe(request.tempDir);
      expect(existsSync(request.tempDir!)).toBe(true);
    }
    expect(byItem.get(first)!.tempDir).not.toBe(byItem.get(second)!.tempDir);
  });

  it("reaches the CLI: a Claude Code child sees TMPDIR and CLAUDE_CODE_TMPDIR set to it", async () => {
    const itemId = createItem(db, { title: "看临时目录", brief: "b", createdBy: "user", workdir: join(dir, "w") });
    const capture = join(dir, "claude-capture.json");
    const claude = new ClaudeRuntime({
      bin: TSX, prefixArgs: [resolve("packages/runtime/testing/fake-claude.ts")],
      env: { FAKE_CLAUDE_SCENARIO: "inspect", FAKE_CLAUDE_CAPTURE: capture, FAKE_CAPTURE_ENV: "TMPDIR,CLAUDE_CODE_TMPDIR" },
    });
    const { runId } = await runItem(db, itemId, runOpts(claude));
    const captured = JSON.parse(readFileSync(capture, "utf8")) as { values: Record<string, string | null>; argv: string[] };
    const expected = join(realpathSync(runTempRoot(dir)), `${itemId}-${runId}`);
    expect(captured.values).toEqual({ TMPDIR: expected, CLAUDE_CODE_TMPDIR: expected });
    // 沙箱能写它（--settings 里的 allowWrite）。
    const settings = JSON.parse(captured.argv[captured.argv.indexOf("--settings") + 1]!) as {
      sandbox: { filesystem: { allowWrite: string[] } };
    };
    expect(settings.sandbox.filesystem.allowWrite).toContain(expected);
  });
});

describe("the sweep of run temp dirs", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const old = new Date(now.getTime() - RUN_TEMP_RETENTION_MS - 60_000);

  function dirFor(itemId: number, runId: number, modified = now): string {
    const path = runTempDir({ itemId, runId }, runTempRoot(dir));
    mkdirSync(join(path, "base"), { recursive: true });
    utimesSync(path, modified, modified);
    return path;
  }

  function run(itemId: number, state: "running" | "paused" | "finished", endedAt?: Date): number {
    const runId = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, runId, { state });
    if (endedAt) db.prepare("UPDATE runs SET ended_at=? WHERE id=?").run(endedAt.toISOString(), runId);
    return runId;
  }

  it("removes the dirs of runs that ended a day ago, and keeps running, paused and recent ones", async () => {
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "user" });
    const ended = dirFor(itemId, run(itemId, "finished", old));
    const recent = dirFor(itemId, run(itemId, "finished", new Date(now.getTime() - 60_000)), old);
    const running = dirFor(itemId, run(itemId, "running"), old);
    const paused = dirFor(itemId, run(itemId, "paused"), old);
    // 账本里没有的执行：按修改时间算。
    const unknownOld = dirFor(9_001, 9_001, old);
    const unknownNew = dirFor(9_002, 9_002);
    // 不是执行目录的名字：不碰。
    const foreign = join(runTempRoot(dir), "keep-me");
    mkdirSync(foreign, { recursive: true });
    utimesSync(foreign, old, old);

    const result = await sweepRunTempDirs(db, now, { root: runTempRoot(dir) });

    expect(result).toEqual({ removed: 2, failed: [] });
    expect(existsSync(ended)).toBe(false);
    expect(existsSync(unknownOld)).toBe(false);
    for (const kept of [recent, running, paused, unknownNew, foreign]) expect(existsSync(kept)).toBe(true);
  });

  it("does nothing when the root does not exist", async () => {
    expect(await sweepRunTempDirs(db, now, { root: join(dir, "missing") })).toEqual({ removed: 0, failed: [] });
  });
});
