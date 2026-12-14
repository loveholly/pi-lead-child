// 工单 #696：启动垫片的看守结束的进程记进这次执行的事件；执行者的提示说明 CPU 上限是什么样。
// Seam：runItem 加回放型 runtime，跑在真实 SQLite 上。进程是构造的，带着看守的记录（launcher-warden.mjs 写进退出记录的那些）。
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createItem, openDb } from "@pi-lead-child/store";
import { ReplayRuntime } from "@pi-lead-child/runtime/testing";
import type { EndedProcessRecord, RuntimeHandle, RuntimeProcess, RuntimeStartRequest } from "@pi-lead-child/runtime";
import { runItem } from "../src/children/manager.js";
import { endedProcessEventTexts, processLimitsPromptSection } from "../src/children/ended-processes.js";

const SPIN = `grep -a -o ".\\{200\\}xxx.\\{100\\}" ${"/data/big.bin ".repeat(30)}`;

const ENDED: EndedProcessRecord[] = [
  { pid: 4242, command: SPIN.slice(0, 200), cpuSeconds: 300.4, reason: "cpu_limit", signal: "SIGXCPU", at: "2026-12-14T10:00:00.000Z" },
  { pid: 4243, command: "sh -c while :; do sleep 1; done", cpuSeconds: 0.2, reason: "run_ended", signal: "SIGTERM", at: "2026-12-14T10:01:00.000Z" },
];

// 回放的 runtime，加上一个已经退出的进程，进程上有看守的记录。
class RuntimeWithEndedProcesses extends ReplayRuntime {
  prompts: string[] = [];

  override async start(request: RuntimeStartRequest): Promise<RuntimeHandle> {
    this.prompts.push(request.prompt);
    const handle = await super.start(request);
    const proc: RuntimeProcess = {
      exitCode: 0, signalCode: null, killed: false, kill: () => false,
      once() { return this; },
      endedProcesses: ENDED, endedProcessesOmitted: 3,
    };
    return { ...handle, process: proc };
  }
}

describe("processes the warden stopped (#696)", () => {
  it("records each one as an event of the run, with the command and the CPU time", async () => {
    const dir = tempDir("plc-ended-processes-");
    const dbPath = join(dir, "plc.db");
    const db = openDb(dbPath);
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "system" });
    const runtime = new RuntimeWithEndedProcesses({
      runtime: "claude",
      events: [
        { type: "run.started", runtime: "claude", model: null },
        { type: "message.completed", messageId: "m", role: "assistant", text: "done", stopReason: "stop" },
        { type: "run.completed", exitCode: 0 },
      ],
    });

    const { runId } = await runItem(db, itemId, {
      dbPath, dataDir: dir, sessionDir: join(dir, "sessions", "item-1"), prompt: "do it", lingerMs: 0, runtime,
    });

    const rows = db.prepare("SELECT seq, event_type, payload FROM runtime_events WHERE run_id=? ORDER BY seq").all(runId) as
      Array<{ seq: number; event_type: string; payload: string }>;
    // 接在执行自己的事件后面，seq 连续。
    expect(rows.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    const texts = rows.filter((row) => row.event_type === "runtime.stderr").map((row) => (JSON.parse(row.payload) as { text: string }).text);
    expect(texts).toEqual([
      `[plc] CPU limit: stopped pid 4242 with SIGXCPU after 300.4 s of CPU: ${SPIN.slice(0, 200)}\n`,
      "[plc] run ended: stopped leftover pid 4243 with SIGTERM (0.2 s of CPU): sh -c while :; do sleep 1; done\n",
      "[plc] 3 more processes were stopped; they are not listed.\n",
    ]);
    expect(db.prepare("SELECT state FROM runs WHERE id=?").get(runId)).toEqual({ state: "finished" });
    expect(runtime.prompts[0]).toContain(processLimitsPromptSection(300));
    db.close();
  });

  it("writes nothing for a process without records", () => {
    expect(endedProcessEventTexts(undefined)).toEqual([]);
    expect(endedProcessEventTexts({ exitCode: 0, signalCode: null, killed: false, kill: () => false, once() { return this; } })).toEqual([]);
  });

  it("tells the executor what a command over the CPU limit looks like", () => {
    const section = processLimitsPromptSection(300);
    expect(section).toContain("at most 300 seconds of CPU time");
    expect(section).toContain("exits with code 152");
    expect(section).toContain("stops every process that the run started");
    expect(processLimitsPromptSection(null)).not.toContain("CPU time");
  });
});
