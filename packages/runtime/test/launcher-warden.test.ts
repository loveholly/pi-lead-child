// 工单 #696：启动垫片的进程看守的决策边界。进程表和信号都是注入的，不碰真实进程。
// 真实进程上的回归测试在 launcher.test.ts（「the process warden」）。
import { describe, expect, it } from "vitest";
import {
  COMMAND_CHARS, TAG_ENV, createWarden, ownedProcesses, parseCpuTime, parseProcessTable,
} from "../src/launcher-warden.mjs";

type Row = ReturnType<typeof parseProcessTable>[number];

const STARTED = "Mon Dec 14 10:00:00 2026";

function row(pid: number, ppid: number, pgid: number, cpuSeconds = 0, command = `cmd-${pid}`, started = STARTED): Row {
  return { pid, ppid, pgid, uid: process.getuid?.() ?? 0, cpuSeconds, started, command };
}

function state(rootPid: number, excluded: number[] = []) {
  return {
    rootPid,
    excludedPids: new Set(excluded),
    known: new Set<string>(),
    groups: new Set([rootPid]),
    tagged: new Set<string>(),
  };
}

const pids = (rows: Row[]) => rows.map((entry) => entry.pid).sort((a, b) => a - b);

describe("ps parsing", () => {
  it("reads the TIME column of macOS and Linux", () => {
    expect(parseCpuTime("0:00.01")).toBeCloseTo(0.01);
    expect(parseCpuTime("7:30.50")).toBeCloseTo(450.5);
    expect(parseCpuTime("123:00.00")).toBe(7_380);
    expect(parseCpuTime("00:05:00")).toBe(300);
    expect(parseCpuTime("01:00:01")).toBe(3_601);
    expect(parseCpuTime("2-00:00:00")).toBe(172_800);
    expect(parseCpuTime("n/a")).toBeNull();
  });

  it("splits pid, ppid, pgid, uid, cpu time, start time and the full command", () => {
    const rows = parseProcessTable([
      "  4242     1  4100   501   7:30.50 Mon Dec  7 09:05:01 2026     grep -a -o .{200}x.{100} big.bin",
      "    12     0    12     0  00:05:00 Tue Dec  1 00:00:00 2026 /sbin/init",
      "garbage line",
    ].join("\n"));
    expect(rows).toEqual([
      { pid: 4242, ppid: 1, pgid: 4100, uid: 501, cpuSeconds: 450.5, started: "Mon Dec 7 09:05:01 2026", command: "grep -a -o .{200}x.{100} big.bin" },
      { pid: 12, ppid: 0, pgid: 12, uid: 0, cpuSeconds: 300, started: "Tue Dec 1 00:00:00 2026", command: "/sbin/init" },
    ]);
  });
});

describe("which processes belong to the run", () => {
  it("takes the CLI and its descendants, not the host, the shim or other runs", () => {
    const rows = [
      row(10, 1, 10), // daemon (host)
      row(20, 10, 20), // shim
      row(30, 20, 30), // CLI
      row(31, 30, 31), // command shell that started a new group
      row(32, 31, 31), // its child
      row(40, 10, 40), // another run's shim
      row(41, 40, 41), // another run's CLI
      row(42, 41, 41),
    ];
    expect(pids(ownedProcesses(rows, state(30, [10, 20])))).toEqual([30, 31, 32]);
  });

  it("keeps a background command after its parent exits, by its process group", () => {
    const tracked = state(30, [10, 20]);
    ownedProcesses([row(10, 1, 10), row(20, 10, 20), row(30, 20, 30), row(31, 30, 31), row(32, 31, 31)], tracked);
    // The CLI and the shell are gone; nohup'd child 32 and a new child 33 of the same group were adopted by pid 1.
    const later = [row(10, 1, 10), row(20, 10, 20), row(32, 1, 31), row(33, 1, 31), row(50, 1, 50)];
    expect(pids(ownedProcesses(later, tracked))).toEqual([32, 33]);
  });

  it("remembers a process that left the group and the session once it was seen", () => {
    const tracked = state(30, [10, 20]);
    ownedProcesses([row(10, 1, 10), row(20, 10, 20), row(30, 20, 30), row(35, 30, 35)], tracked);
    expect(pids(ownedProcesses([row(10, 1, 10), row(35, 1, 35)], tracked))).toEqual([35]);
    // The same pid with another start time, in another group, is a different process.
    expect(pids(ownedProcesses([row(10, 1, 10), row(35, 1, 99, 0, "x", "Tue Dec 15 10:00:00 2026")], tracked))).toEqual([]);
  });

  it("takes a process with the run's tag, also when it was never seen in the tree", () => {
    const tracked = state(30, [10, 20]);
    const daemonized = row(60, 1, 60);
    tracked.tagged.add(`60@${STARTED}`);
    expect(pids(ownedProcesses([row(10, 1, 10), daemonized, row(61, 60, 60)], tracked))).toEqual([60, 61]);
  });

  it("never takes the host's or the shim's process group, even when a descendant joins it", () => {
    const rows = [row(10, 1, 10), row(11, 10, 10), row(20, 10, 20), row(30, 20, 30), row(31, 30, 10)];
    const owned = ownedProcesses(rows, state(30, [10, 20]));
    expect(pids(owned)).toEqual([30]);
  });

  it("forgets a process group once it is empty, so a reused group id is not taken", () => {
    const tracked = state(30, [10, 20]);
    ownedProcesses([row(10, 1, 10), row(20, 10, 20), row(30, 20, 30), row(31, 30, 31)], tracked);
    ownedProcesses([row(10, 1, 10), row(20, 10, 20)], tracked);
    expect(tracked.groups.has(31)).toBe(false);
    expect(pids(ownedProcesses([row(10, 1, 10), row(77, 1, 31, 0, "new", "Wed Dec 16 10:00:00 2026")], tracked))).toEqual([]);
  });
});

interface Harness {
  table: Row[];
  signals: Array<[number, string]>;
  dead: Set<number>;
  failList: boolean;
}

function harness(table: Row[]): Harness & { warden: ReturnType<typeof createWarden> } {
  const h: Harness = { table, signals: [], dead: new Set(), failList: false };
  const warden = createWarden({
    rootPid: 30,
    tag: "t",
    hostPid: 10,
    cpuLimitSeconds: 300,
    pollMs: 50,
    graceMs: 100,
    list: async () => {
      if (h.failList) throw new Error("ps: operation not permitted");
      return h.table.filter((entry) => !h.dead.has(entry.pid));
    },
    findTagged: async () => new Set(),
    kill: (pid, signal) => {
      if (signal === 0) return !h.dead.has(pid);
      h.signals.push([pid, signal]);
      if (signal === "SIGKILL") h.dead.add(pid);
      return true;
    },
  });
  return Object.assign(h, { warden });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the warden", () => {
  it("stops a command over the CPU limit with SIGXCPU, then SIGKILL; the CLI itself and slow commands are not limited", async () => {
    const longCommand = `grep -a -o ${"x".repeat(300)}`;
    const h = harness([
      row(10, 1, 10), row(20, 10, 20),
      row(30, 20, 30, 900, "claude"), // the CLI: over the limit, not counted
      row(31, 30, 30, 301, longCommand), // spinning command
      row(32, 30, 30, 2, "sleep 600"), // waiting command
    ]);
    h.warden.start();
    await sleep(500);
    await h.warden.reap();
    expect(h.signals.filter(([pid]) => pid === 31).map(([, signal]) => signal).slice(0, 2)).toEqual(["SIGXCPU", "SIGKILL"]);
    expect(h.signals.some(([pid]) => pid === 30)).toBe(false);
    expect(h.signals.some(([pid, signal]) => pid === 32 && signal === "SIGXCPU")).toBe(false);
    const limited = h.warden.records.filter((entry) => entry.reason === "cpu_limit");
    expect(limited).toHaveLength(1);
    expect(limited[0]).toMatchObject({ pid: 31, cpuSeconds: 301, signal: "SIGXCPU" });
    expect(limited[0]!.command).toHaveLength(COMMAND_CHARS);
  });

  it("at the end of the run stops every leftover process with SIGTERM, then SIGKILL, and records each one", async () => {
    const h = harness([
      row(10, 1, 10), row(20, 10, 20),
      row(30, 20, 30), row(31, 30, 31, 0.4, "sh -c while :; do sleep 1; done"), row(32, 31, 31, 0, "sleep 1"),
      row(41, 40, 41, 0, "another run"),
    ]);
    h.warden.start();
    await sleep(120);
    // The CLI exits; its shell and the sleep stay behind and ignore SIGTERM.
    h.dead.add(30);
    await h.warden.reap();
    expect(h.signals).toEqual(expect.arrayContaining([[31, "SIGTERM"], [32, "SIGTERM"], [31, "SIGKILL"], [32, "SIGKILL"]]));
    expect(h.signals.some(([pid]) => pid === 10 || pid === 20 || pid === 41)).toBe(false);
    expect(h.warden.records.map((entry) => [entry.pid, entry.reason, entry.cpuSeconds])).toEqual([
      [31, "run_ended", 0.4], [32, "run_ended", 0],
    ]);
  });

  it("without a process list stops only the CLI's process group and records nothing", async () => {
    const h = harness([row(30, 20, 30)]);
    h.failList = true;
    h.warden.start();
    await sleep(120);
    await h.warden.reap();
    expect(h.signals).toEqual([[-30, "SIGTERM"], [-30, "SIGKILL"]]);
    expect(h.warden.records).toEqual([]);
  });

  it("names its tag variable", () => {
    expect(TAG_ENV).toBe("PLC_LAUNCH_TAG");
  });
});
