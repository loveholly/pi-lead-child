import { describe, it, expect, beforeEach } from "vitest";
import { join } from "node:path";
import { openDb, type Db, createItem, createRun } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  backgroundOutputPaths, createRunActivityProbe, descendantCpuMs, listProcesses, parseCpuTime, parseProcessList,
  type ProcessSample,
} from "../src/pipeline/run-activity.js";

// 工单 #686：执行者后台跑 vitest 时没有事件，但子进程在用 CPU、后台输出文件在写。这里判断它是不是还在干活。
let db: Db;
let runId: number;
beforeEach(() => {
  db = openDb(join(tempDir("plc-activity-"), "plc.db"));
  const itemId = createItem(db, { title: "t", brief: "b", createdBy: "user" });
  runId = createRun(db, { itemId, role: "executor" });
});

const OUTPUT = "/tmp/claude-501/-Users-alice-acme-x/session/tasks/be7hw5gek.output";
function backgroundTask(path: string, seq = 1): void {
  db.prepare(
    `INSERT INTO runtime_events (run_id, seq, event_type, payload, occurred_at) VALUES (?, ?, 'tool.completed', ?, ?)`,
  ).run(runId, seq, JSON.stringify({
    type: "tool.completed", name: "Bash",
    result: `Command running in background with ID: be7hw5gek. Output is being written to: ${path}. You will be notified when it completes.`,
  }), new Date().toISOString());
}

const tree = (vitestCpuMs: number): ProcessSample[] => [
  { pid: 1, ppid: 0, cpuMs: 999_999 },
  { pid: 100, ppid: 1, cpuMs: 50_000 }, // runtime（claude）
  { pid: 101, ppid: 100, cpuMs: 2_000 }, // MCP server，空闲
  { pid: 102, ppid: 100, cpuMs: 10 }, // shell
  { pid: 103, ppid: 102, cpuMs: vitestCpuMs }, // vitest
  { pid: 200, ppid: 1, cpuMs: 7_000_000 }, // 别的进程
];

describe("run activity probe", () => {
  it("parses ps CPU times", () => {
    expect(parseCpuTime("0:01.50")).toBe(1_500);
    expect(parseCpuTime("12:03.00")).toBe(723_000);
    expect(parseCpuTime("1:02:03")).toBe(3_723_000);
    expect(parseCpuTime("2-01:00:00")).toBe(49 * 3_600_000);
    expect(parseCpuTime("garbage")).toBeNull();
  });

  it("sums only the descendants of the runtime process", () => {
    expect(descendantCpuMs(tree(30_000), 100)).toEqual({ cpuMs: 32_010, count: 3 });
    expect(descendantCpuMs(tree(30_000), 999)).toEqual({ cpuMs: 0, count: 0 });
  });

  it("counts a child process that keeps using CPU as active, and idle MCP servers as idle", async () => {
    let vitest = 30_000;
    const probe = createRunActivityProbe(db, { listProcesses: async () => tree(vitest), statMtimeMs: async () => null });
    const at = new Date();
    expect(await probe({ runId, pid: 100, at, windowMs: 900_000 })).toEqual({ state: "unknown" });
    vitest += 45_000;
    expect(await probe({ runId, pid: 100, at, windowMs: 900_000 })).toMatchObject({ state: "active" });
    // vitest 结束：只剩空闲的 MCP server。
    expect(await probe({ runId, pid: 100, at, windowMs: 900_000 })).toEqual({ state: "idle" });
  });

  it("counts a background output file written within the window as active", async () => {
    backgroundTask(OUTPUT);
    const at = new Date("2026-12-14T04:40:00.000Z");
    let mtime = at.getTime() - 60_000;
    const probe = createRunActivityProbe(db, { listProcesses: async () => [], statMtimeMs: async (path) => (path === OUTPUT ? mtime : null) });
    expect(await probe({ runId, pid: 100, at, windowMs: 900_000 })).toMatchObject({ state: "active" });
    mtime = at.getTime() - 20 * 60_000;
    expect(await probe({ runId, pid: 100, at, windowMs: 900_000 })).toEqual({ state: "idle" });
  });

  it("is idle without a process id or a process list", async () => {
    const probe = createRunActivityProbe(db, { listProcesses: async () => null, statMtimeMs: async () => null });
    expect(await probe({ runId, pid: null, at: new Date(), windowMs: 900_000 })).toEqual({ state: "idle" });
    expect(await probe({ runId, pid: 100, at: new Date(), windowMs: 900_000 })).toEqual({ state: "idle" });
  });

  it("parses the ps output and skips lines it cannot read", () => {
    expect(parseProcessList("  100     1   0:01.50\n  101   100 1:02:03\nbad line\n\n")).toEqual([
      { pid: 100, ppid: 1, cpuMs: 1_500 },
      { pid: 101, ppid: 100, cpuMs: 3_723_000 },
    ]);
  });

  // ps 跑不了（沙箱禁止）、失败或超时时返回 null，不抛错、不卡住：调用方当作没有进程活动。
  it("returns a process list or null, never throws, and stops waiting after the timeout", async () => {
    const started = Date.now();
    const result = await listProcesses(1);
    expect(result === null || Array.isArray(result)).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("treats a failing process list as no process activity", async () => {
    const probe = createRunActivityProbe(db, {
      listProcesses: async () => { throw new Error("ps timed out"); }, statMtimeMs: async () => null,
    });
    expect(await probe({ runId, pid: 100, at: new Date(), windowMs: 900_000 })).toEqual({ state: "idle" });
  });

  it("only reads absolute, normalized output paths of this run", () => {
    backgroundTask(OUTPUT, 1);
    backgroundTask("/tmp/../etc/x.output", 2);
    expect(backgroundOutputPaths(db, runId)).toEqual([OUTPUT]);
    expect(backgroundOutputPaths(db, runId + 1)).toEqual([]);
  });
});
