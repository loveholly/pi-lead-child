// 执行者没有事件时，它是不是还在干活（工单 #686）。
// #644：Claude Code 把 vitest 放到后台跑，engine 包要 20 分钟以上。这期间 Run 没有事件，看门狗每分钟报一次「疑似卡死」，
// 其实 vitest 进程一直在，后台输出文件也在写。看门狗报卡死之前先问这里：有活动就不算卡死。
// 两种活动，任意一种就算：
//   1. 进程：runtime 进程的子孙进程在用 CPU（两次探测之间累计 CPU 时间涨了）。只看「活着」不够：
//      MCP server 也是它的子进程，从头活到尾，空闲时几乎不用 CPU。
//   2. 后台输出：runtime 报给我们的后台输出文件（Claude Code 的 Bash 后台任务回「Output is being written to: <path>」），
//      在最近一个卡死阈值之内被写过。
//
// 探测是异步的（工单 #686 返工）：daemon 的主线程不能被同步的子进程卡住（host-isolation-architecture 的 P0 规则）。
// ps 用 execFile，最多等 PS_TIMEOUT_MS；失败或超时就当作没有进程活动，退回原来的判定。
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute, normalize } from "node:path";
import type { Db } from "@pi-lead-child/store";

export interface ProcessSample { pid: number; ppid: number; cpuMs: number }

export interface RunActivityInput {
  runId: number;
  pid: number | null;
  at: Date;
  // 多近的写入算「还在写」：看门狗的卡死阈值。
  windowMs: number;
}

export type RunActivity =
  | { state: "active"; reason: string }
  // 第一次看这个 Run 的进程：还没有上一次的 CPU 时间可比。看门狗这一轮先不报，下一轮再看。
  | { state: "unknown" }
  | { state: "idle" };

export type RunActivityProbe = (input: RunActivityInput) => Promise<RunActivity>;

// ps 最多等这么久。
export const PS_TIMEOUT_MS = 2_000;

// 两次探测之间子孙进程至少用了这么多 CPU，才算在干活。空闲的 node MCP server 一分钟用几十毫秒。
export const BUSY_CPU_MS = 1_000;
const OUTPUT_PATH = /Output is being written to: (\/[^\s]+?\.output)\b/g;
// 只看最近这么多条带后台输出的事件。
const OUTPUT_EVENT_LIMIT = 20;

// ps 的 TIME 列：[[dd-]hh:]mm:ss[.xx]。
export function parseCpuTime(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return Math.round(
    ((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60_000 + Number(seconds) * 1000,
  );
}

export function parseProcessList(stdout: string): ProcessSample[] {
  const rows: ProcessSample[] = [];
  for (const line of stdout.split("\n")) {
    const [pid, ppid, time] = line.trim().split(/\s+/);
    const cpuMs = time ? parseCpuTime(time) : null;
    if (!pid || !ppid || cpuMs === null) continue;
    rows.push({ pid: Number(pid), ppid: Number(ppid), cpuMs });
  }
  return rows;
}

// 失败、超时或输出不对时返回 null：调用方当作没有进程活动。
export function listProcesses(timeoutMs = PS_TIMEOUT_MS): Promise<ProcessSample[] | null> {
  return new Promise((resolve) => {
    try {
      execFile(
        "ps", ["-A", "-o", "pid=,ppid=,time="],
        { encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 },
        (error, stdout) => resolve(error || typeof stdout !== "string" ? null : parseProcessList(stdout)),
      );
    } catch {
      resolve(null);
    }
  });
}

// root 的子孙进程（不含 root 自己）的累计 CPU 时间。
export function descendantCpuMs(processes: readonly ProcessSample[], root: number): { cpuMs: number; count: number } {
  const children = new Map<number, ProcessSample[]>();
  for (const row of processes) {
    const list = children.get(row.ppid) ?? [];
    list.push(row);
    children.set(row.ppid, list);
  }
  let cpuMs = 0;
  let count = 0;
  const seen = new Set<number>([root]);
  const queue = [...(children.get(root) ?? [])];
  while (queue.length) {
    const row = queue.shift()!;
    if (seen.has(row.pid)) continue;
    seen.add(row.pid);
    cpuMs += row.cpuMs;
    count += 1;
    queue.push(...(children.get(row.pid) ?? []));
  }
  return { cpuMs, count };
}

// 这个 Run 最近报出的后台输出文件。只取绝对路径，规范化后不变的（不含 ..），只做 stat。
export function backgroundOutputPaths(db: Db, runId: number): string[] {
  const rows = db.prepare(
    `SELECT payload FROM runtime_events
     WHERE run_id=? AND event_type='tool.completed' AND payload LIKE '%Output is being written to:%'
     ORDER BY seq DESC LIMIT ?`,
  ).all(runId, OUTPUT_EVENT_LIMIT) as Array<{ payload: string }>;
  const paths = new Set<string>();
  for (const row of rows) {
    for (const match of row.payload.matchAll(OUTPUT_PATH)) {
      const path = match[1]!;
      if (isAbsolute(path) && normalize(path) === path) paths.add(path);
    }
  }
  return [...paths];
}

export function createRunActivityProbe(
  db: Db,
  deps: {
    listProcesses?: () => Promise<ProcessSample[] | null>;
    statMtimeMs?: (path: string) => Promise<number | null>;
  } = {},
): RunActivityProbe {
  const list = deps.listProcesses ?? (() => listProcesses());
  const mtime = deps.statMtimeMs ?? (async (path: string) => {
    try { return (await stat(path)).mtimeMs; } catch { return null; }
  });
  // 每个 Run 上一次看到的子孙进程 CPU 时间。只留最近探测过的 Run。
  const lastCpu = new Map<number, number>();

  return async (input) => {
    for (const path of backgroundOutputPaths(db, input.runId)) {
      const written = await mtime(path);
      if (written !== null && written >= input.at.getTime() - input.windowMs) {
        return { state: "active", reason: `后台输出 ${path} 在 ${new Date(written).toISOString()} 写过` };
      }
    }
    if (input.pid === null) return { state: "idle" };
    let processes: ProcessSample[] | null;
    try { processes = await list(); } catch { processes = null; }
    if (!processes) return { state: "idle" };
    const { cpuMs, count } = descendantCpuMs(processes, input.pid);
    const before = lastCpu.get(input.runId);
    lastCpu.set(input.runId, cpuMs);
    if (lastCpu.size > 200) lastCpu.delete(lastCpu.keys().next().value!);
    if (count === 0) return { state: "idle" };
    if (before === undefined) return { state: "unknown" };
    // 子进程退出时累计值会变小：只看涨了多少。
    if (cpuMs - before >= BUSY_CPU_MS) {
      return { state: "active", reason: `${count} 个子进程上一轮用了 ${Math.round((cpuMs - before) / 1000)} 秒 CPU` };
    }
    return { state: "idle" };
  };
}
