// 工单 #696：启动垫片的进程看守的决策边界。进程表和信号都是注入的，不碰真实进程。
// 真实进程上的回归测试在 launcher.test.ts（「the process warden」）。
import { describe, expect, it } from "vitest";
import {
  COMMAND_CHARS, TAG_ENV, createWarden, inside, ownedProcesses, parseCpuTime, parseProcessTable, usableWorkdir,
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

function harness(
  table: Row[],
  options: { workdir?: string; cwds?: Map<number, string> } = {},
): Harness & { warden: ReturnType<typeof createWarden> } {
  const h: Harness = { table, signals: [], dead: new Set(), failList: false };
  const warden = createWarden({
    workdir: options.workdir ?? null,
    home: "/Users/alice",
    findCwds: async (pids) => new Map([...(options.cwds ?? new Map<number, string>())].filter(([pid]) => pids.includes(pid))),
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

// 宿主机实测（2026-12-14）：真实 Claude Code 和 pi 每个命令起一个自己领进程组的 shell。`(cmd &)` 里这个 shell
// 几毫秒就退出，看守看不到它；setsid 脱离的进程连进程组都换了；macOS 又读不到它们的环境。
// 收尾时留下的是父进程为 1、进程组的领头进程已经不在的循环。它们的工作目录仍是这次执行的工作目录。
describe("leftovers matched by the run's working directory", () => {
  // 进程的启动时间要在看守启动之后。
  const now = () => new Date(Date.now() + 1_000).toString();
  const WORK = "/Users/alice/worktrees/item-7";

  it("takes an adopted process that started during the run in the run's working directory, and its children", async () => {
    const started = now();
    const h = harness([
      row(10, 1, 10), row(20, 10, 20), row(30, 20, 30),
      row(71894, 1, 71888, 0, "sh -c while :; do sleep 1.04; done", started), // `(cmd &)`: its shell 71888 is gone
      row(71934, 71894, 71888, 0, "sleep 1.04", started),
      row(71918, 1, 71918, 0, "sh -c while :; do sleep 1.05; done", started), // setsid
      row(80, 1, 80, 0, "an app the user opened", started), // its own working directory
      row(81, 1, 81, 0, "the user's nohup job elsewhere", started),
    ], {
      workdir: WORK,
      cwds: new Map([[71894, WORK], [71918, `${WORK}/packages/x`], [80, "/"], [81, "/Users/alice/other"]]),
    });
    h.warden.start();
    await sleep(120);
    h.dead.add(30);
    await h.warden.reap();
    expect(h.warden.records.map((entry) => entry.pid).sort()).toEqual([71894, 71918, 71934]);
    expect(h.signals.some(([pid]) => pid === 80 || pid === 81 || pid === 10 || pid === 20)).toBe(false);
  });

  it("does not use the working directory while another run works in the same directory", async () => {
    const started = now();
    const h = harness([
      row(10, 1, 10), row(20, 10, 20), row(30, 20, 30),
      row(40, 10, 40, 0, "node /app/launcher-shim.mjs"), row(41, 40, 41, 0, "claude -p"), // another run
      row(71894, 1, 71888, 0, "sh -c while :; do sleep 1.04; done", started),
    ], { workdir: WORK, cwds: new Map([[41, `${WORK}/sub`], [71894, WORK]]) });
    h.warden.start();
    await sleep(120);
    h.dead.add(30);
    await h.warden.reap();
    expect(h.warden.records).toEqual([]);
    expect(h.signals).toEqual([]);
  });

  it("still uses the working directory when the other run works in a wide directory, such as the home directory", async () => {
    const started = now();
    const h = harness([
      row(10, 1, 10), row(20, 10, 20), row(30, 20, 30),
      row(40, 10, 40, 0, "node /app/launcher-shim.mjs"), row(41, 40, 41, 0, "claude -p"),
      row(71894, 1, 71888, 0, "sh -c while :; do sleep 1.04; done", started),
    ], { workdir: WORK, cwds: new Map([[41, "/Users/alice"], [71894, WORK]]) });
    h.warden.start();
    await sleep(120);
    h.dead.add(30);
    await h.warden.reap();
    expect(h.warden.records.map((entry) => entry.pid)).toEqual([71894]);
  });

  it("does not take a process that started before the run", async () => {
    const h = harness([
      row(10, 1, 10), row(20, 10, 20), row(30, 20, 30),
      row(70, 1, 70, 0, "a server from an earlier run", "Mon Dec 1 10:00:00 2025"),
    ], { workdir: WORK, cwds: new Map([[70, WORK]]) });
    h.warden.start();
    await sleep(120);
    h.dead.add(30);
    await h.warden.reap();
    expect(h.signals).toEqual([]);
  });

  it("is off for a working directory that is too wide", () => {
    expect(usableWorkdir("/", "/Users/alice")).toBe(false);
    expect(usableWorkdir("/Users/alice", "/Users/alice")).toBe(false);
    expect(usableWorkdir("/Users", "/Users/alice")).toBe(false);
    expect(usableWorkdir(null, "/Users/alice")).toBe(false);
    expect(usableWorkdir("relative/dir", "/Users/alice")).toBe(false);
    expect(usableWorkdir(WORK, "/Users/alice")).toBe(true);
    expect(inside("/a/bc", "/a/b")).toBe(false);
    expect(inside("/a/b/c", "/a/b")).toBe(true);
  });
});
