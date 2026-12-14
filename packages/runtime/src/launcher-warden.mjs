// @ts-check
// 启动垫片的进程看守（工单 #696）。垫片（launcher-shim.mjs）为它启动的每个 CLI 开一个看守。看守做两件事：
// 1. CPU 上限：CLI 起的每个进程（命令、后台命令、它们的子孙）各自最多用 cpuLimitSeconds 秒 CPU。
//    超过的进程收到 SIGXCPU，和内核的 RLIMIT_CPU 用同一个信号：命令的退出码是 152，bash 打印「Cputime limit exceeded」。
//    宽限期后还活着（例如它忽略了 SIGXCPU），再发 SIGKILL。
// 2. 收尾：CLI 退出以后（正常结束、失败、停止、取消都一样），结束这次执行起的所有进程，包括脱离了进程组的后台命令。
//
// 为什么不用 ulimit -t（RLIMIT_CPU）：实测（工单 #696）Claude Code 和 pi 起的命令都继承 CLI 的 RLIMIT_CPU，
// 但上限也会落在 CLI 本身上。CLI 是长时间运行的进程：Claude Code 在 10 次工具调用里就用了约 6 秒 CPU，
// 长的执行会超过 300 秒，内核会把 CLI 自己杀掉。macOS 没有 prlimit，不能只给 CLI 的子进程设上限，
// 每家 CLI 起 shell 的方式也不一样。所以看守在 CLI 外面按进程计 CPU：CLI 本身不计，它起的每个进程都计。
// 看守只看进程表，不依赖某一家 CLI，所以对所有执行器都适用。
//
// 怎么认出这次执行的进程（不误杀 daemon 和别的执行的进程）：
// - CLI 本身和它的子孙（按父进程追）。
// - 进程组：CLI 是 detached 启动的，自己领一个进程组。nohup、`cmd &`、`(cmd &)` 不换进程组，
//   父进程退出、被 launchd 或 init 收养以后，它们仍在这个组里。看守记下每个认出的进程所在的组，
//   所以后来新开了组的命令（例如 CLI 为每个命令起的 detached shell），它的后台子进程也认得出。
// - 认出过的进程：pid 加启动时间记下来，以后父进程变了也认得。
// - 环境变量标记：垫片给 CLI 的环境加一个随机标记（TAG_ENV），子孙进程默认继承它。
//   setsid 再 fork（守护进程化）的进程既换了组又换了父进程，看守在一个轮询周期里没看到它时，只能靠这个标记认出。
//   Linux 从 /proc/<pid>/environ 读；别的系统用 ps -E，先拿 CLI 自己试一次，读不到（macOS 通常读不到）就不用这一层：
//   宿主机实测（工单 #696）：macOS 上 /bin/sh 和 node 这类签名程序的环境 ps -E 读不到。
// - 工作目录：被收养（父进程是 1）的进程，属于同一个用户、在这次执行开始以后启动、工作目录在这次执行的工作目录里，
//   就算这次执行的。为什么需要它：宿主机实测，Claude Code 和 pi 每个命令起一个新的 shell，这个 shell 自己领一个进程组，
//   `(cmd &)` 这类命令里它几毫秒就退出了，看守轮询时看不到它，也就不知道它的进程组；setsid 脱离的进程连进程组都换了。
//   这些进程的工作目录仍是这次执行的工作目录（除非命令 cd 到了别处）。为了不误杀，这一条在两种情况下不用：
//   工作目录太宽（/、主目录和它的上级）；另一个还在跑的执行（别的垫片起的 CLI）的工作目录和这次的重叠，这时分不清是谁的。
//   Linux 从 /proc/<pid>/cwd 读，别的系统用 lsof。
// 不认的进程：pid 1、垫片自己、daemon（hostPid），以及垫片和 daemon 所在的进程组。看守只认 CLI 这一支，
// 别的执行由它们自己的垫片看守。
// ps 不能用时（例如在沙箱里），看守不轮询；收尾时退回到给 CLI 的进程组发信号，不记录进程。
import { execFile } from "node:child_process";
import { readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";

export const TAG_ENV = "PLC_LAUNCH_TAG";
// 记录里命令的长度上限。
export const COMMAND_CHARS = 200;
// 一次执行最多记多少条；超出的只计数。
export const MAX_RECORDS = 100;
const PS_TIMEOUT_MS = 10_000;
// 连续失败这么多次就不再轮询。
const MAX_PS_FAILURES = 3;
// 收尾最多扫几轮：上一轮杀掉的进程可能刚起了新的子进程。
const REAP_ROUNDS = 4;
const PS_ENV = { PATH: "/bin:/usr/bin:/usr/sbin:/sbin", LC_ALL: "C" };
// 别的执行的垫片：命令行里有这个脚本名。
const SHIM_SCRIPT = "launcher-shim.mjs";
// 看守多久看一次进程表。每次是一个 ps -A，几个执行同时跑时也不占多少 CPU；上限因此最多晚这么久生效。
const DEFAULT_POLL_MS = 2_000;

/**
 * @typedef {{ pid: number, ppid: number, pgid: number, uid: number, cpuSeconds: number, started: string, command: string }} ProcessRow
 * @typedef {{ pid: number, command: string, cpuSeconds: number, reason: "cpu_limit" | "run_ended", signal: string, at: string }} EndedProcess
 */

// ps 的 TIME 列：macOS 是 [mmm:]ss.xx，Linux 是 [[dd-]hh:]mm:ss。
/** @param {string} text @returns {number | null} */
export function parseCpuTime(text) {
  const match = /^(?:(\d+)-)?([\d:.]+)$/.exec(text.trim());
  if (!match) return null;
  const parts = match[2].split(":").map(Number);
  if (parts.some((part) => !Number.isFinite(part))) return null;
  const seconds = parts.reduce((total, part) => total * 60 + part, 0);
  return Number(match[1] ?? 0) * 86_400 + seconds;
}

// ps -o pid=,ppid=,pgid=,uid=,time=,lstart=,command= 的输出。lstart 固定是 5 段（Mon Dec 14 10:00:00 2026）。
/** @param {string} stdout @returns {ProcessRow[]} */
export function parseProcessTable(stdout) {
  /** @type {ProcessRow[]} */
  const rows = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s*(.*)$/.exec(line);
    if (!match) continue;
    const cpuSeconds = parseCpuTime(match[5]);
    if (cpuSeconds === null) continue;
    rows.push({
      pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), uid: Number(match[4]),
      cpuSeconds, started: match[6].replace(/\s+/g, " "), command: match[7],
    });
  }
  return rows;
}

/** @param {ProcessRow} row */
function keyOf(row) {
  return `${row.pid}@${row.started}`;
}

/** @returns {Promise<ProcessRow[]>} */
export function listProcesses() {
  return new Promise((resolve, reject) => {
    execFile("ps", ["-A", "-ww", "-o", "pid=,ppid=,pgid=,uid=,time=,lstart=,command="], {
      env: PS_ENV, timeout: PS_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parseProcessTable(stdout));
    });
  });
}

// 返回这些进程里带着标记的 pid。读不到环境的进程算没有标记。
/** @param {number[]} pids @param {string} marker @returns {Promise<Set<number>>} */
export async function taggedProcesses(pids, marker) {
  /** @type {Set<number>} */
  const tagged = new Set();
  if (pids.length === 0) return tagged;
  if (process.platform === "linux") {
    await Promise.all(pids.map(async (pid) => {
      try {
        const environ = await readFile(`/proc/${pid}/environ`, "latin1");
        if (environ.split("\0").includes(marker)) tagged.add(pid);
      } catch { /* 已经退出或读不了 */ }
    }));
    return tagged;
  }
  const stdout = await new Promise((resolve) => {
    execFile("ps", ["-E", "-ww", "-o", "pid=,command=", "-p", pids.join(",")], {
      env: PS_ENV, timeout: PS_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
    }, (_error, out) => resolve(typeof out === "string" ? out : ""));
  });
  for (const line of String(stdout).split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (match && ` ${match[2]} `.includes(` ${marker} `)) tagged.add(Number(match[1]));
  }
  return tagged;
}

// 进程的工作目录。读不到的进程不在结果里。
/** @param {number[]} pids @returns {Promise<Map<number, string>>} */
export async function processCwds(pids) {
  /** @type {Map<number, string>} */
  const cwds = new Map();
  if (pids.length === 0) return cwds;
  if (process.platform === "linux") {
    await Promise.all(pids.map(async (pid) => {
      try { cwds.set(pid, await readlink(`/proc/${pid}/cwd`)); } catch { /* 已经退出或读不了 */ }
    }));
    return cwds;
  }
  const stdout = await new Promise((resolve) => {
    execFile("lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fpn"], {
      env: PS_ENV, timeout: PS_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
    }, (_error, out) => resolve(typeof out === "string" ? out : ""));
  });
  let pid = 0;
  for (const line of String(stdout).split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/** @param {string} path @param {string} dir */
export function inside(path, dir) {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

// 工作目录能不能用来认进程：太宽的目录（/、主目录和它的上级）不能。
/** @param {string | null | undefined} dir @param {string} [home] */
export function usableWorkdir(dir, home = homedir()) {
  if (!dir || !dir.startsWith("/") || dir === "/") return false;
  return !inside(home, dir);
}

/**
 * 认出这次执行的进程（决策边界，纯函数）。state 跨轮询保留：认出过的进程、认出过的进程组、查过标记的进程。
 * @param {ProcessRow[]} rows
 * @param {{ rootPid: number, excludedPids: Set<number>, known: Set<string>, groups: Set<number>, tagged: Set<string> }} state
 * @returns {ProcessRow[]}
 */
export function ownedProcesses(rows, state) {
  const excludedGroups = new Set(rows.filter((row) => state.excludedPids.has(row.pid)).map((row) => row.pgid));
  const eligible = (/** @type {ProcessRow} */ row) =>
    row.pid > 1 && !state.excludedPids.has(row.pid) && !excludedGroups.has(row.pgid);
  // 进程组只在组里还有进程时算数：空了的组号以后可能被别的进程重新用。
  const liveGroups = new Set(rows.map((row) => row.pgid));
  for (const group of state.groups) if (!liveGroups.has(group)) state.groups.delete(group);
  /** @type {Set<number>} */
  const owned = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (owned.has(row.pid) || !eligible(row)) continue;
      const key = keyOf(row);
      if (row.pid === state.rootPid || owned.has(row.ppid) || state.known.has(key)
        || state.groups.has(row.pgid) || state.tagged.has(key)) {
        owned.add(row.pid);
        state.known.add(key);
        if (!excludedGroups.has(row.pgid) && row.pgid > 1) state.groups.add(row.pgid);
        changed = true;
      }
    }
  }
  return rows.filter((row) => owned.has(row.pid));
}

// 发信号。返回信号是否送到。
/** @param {number} pid @param {NodeJS.Signals | 0} sig */
function sendSignal(pid, sig) {
  try {
    process.kill(pid, sig);
    return true;
  } catch (error) {
    // 0 只是探测：EPERM 说明进程还在，只是不归我们管。
    return sig === 0 && /** @type {NodeJS.ErrnoException} */ (error).code === "EPERM";
  }
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {{
 *   rootPid: number,
 *   tag: string,
 *   hostPid?: number | null,
 *   cpuLimitSeconds?: number | null,
 *   pollMs?: number,
 *   graceMs?: number,
 *   log?: (message: string) => void,
 *   list?: () => Promise<ProcessRow[]>,
 *   findTagged?: (pids: number[], marker: string) => Promise<Set<number>>,
 *   kill?: (pid: number, signal: NodeJS.Signals | 0) => boolean,
 *   workdir?: string | null,
 *   findCwds?: (pids: number[]) => Promise<Map<number, string>>,
 *   home?: string,
 * }} options
 */
export function createWarden(options) {
  const list = options.list ?? listProcesses;
  const findTagged = options.findTagged ?? taggedProcesses;
  const findCwds = options.findCwds ?? processCwds;
  const home = options.home ?? homedir();
  const workdir = usableWorkdir(options.workdir, home) ? /** @type {string} */ (options.workdir) : null;
  // 按工作目录查过的被收养进程（pid 加启动时间），每个只查一次。
  const cwdChecked = new Set(/** @type {string[]} */ ([]));
  // 别的执行的 CLI 的工作目录（pid 加启动时间 → 目录）。
  const otherCliCwds = new Map(/** @type {Array<[string, string | null]>} */ ([]));
  let ambiguityLogged = false;
  const log = options.log ?? (() => {});
  const kill = options.kill ?? sendSignal;
  /** @param {number} pid @param {NodeJS.Signals} sig */
  const signal = (pid, sig) => kill(pid, sig);
  /** @param {number} pid */
  const alive = (pid) => kill(pid, 0);
  const cpuLimit = options.cpuLimitSeconds && options.cpuLimitSeconds > 0 ? options.cpuLimitSeconds : null;
  const pollMs = Math.max(50, options.pollMs ?? DEFAULT_POLL_MS);
  const graceMs = Math.max(0, options.graceMs ?? 2_000);
  const marker = `${TAG_ENV}=${options.tag}`;
  const uid = typeof process.getuid === "function" ? process.getuid() : -1;
  const startedAt = Date.now();
  const state = {
    rootPid: options.rootPid,
    excludedPids: new Set([process.pid, ...(options.hostPid ? [options.hostPid] : [])]),
    known: new Set(/** @type {string[]} */ ([])),
    groups: new Set([options.rootPid]),
    tagged: new Set(/** @type {string[]} */ ([])),
  };
  // 查过标记的进程（pid 加启动时间），每个只查一次。
  const checked = new Set(/** @type {string[]} */ ([]));
  // 因为 CPU 上限发过 SIGXCPU 的进程：什么时候发的。
  const limited = new Map(/** @type {Array<[string, number]>} */ ([]));
  // 收尾时记过的进程，每个只记一次。
  const reaped = new Set(/** @type {string[]} */ ([]));
  /** @type {EndedProcess[]} */
  const records = [];
  let omitted = 0;
  let psFailures = 0;
  // 读得到别的进程的环境吗：Linux 总读得到（/proc）。别的系统先拿 CLI 自己试一次（它一定带着标记），
  // 读不到就不再查，省掉每次轮询的 ps -E。
  /** @type {"on" | "off" | "unknown"} */
  let tagScan = process.platform === "linux" ? "on" : "unknown";
  let stopped = false;
  /** @type {NodeJS.Timeout | null} */
  let timer = null;
  /** @type {Promise<void> | null} */
  let reaping = null;

  /** @param {ProcessRow} row @param {EndedProcess["reason"]} reason @param {NodeJS.Signals} sent */
  function record(row, reason, sent) {
    const entry = {
      pid: row.pid, command: row.command.slice(0, COMMAND_CHARS), cpuSeconds: Math.round(row.cpuSeconds * 10) / 10,
      reason, signal: sent, at: new Date().toISOString(),
    };
    log(`${reason}: pid ${entry.pid} cpu ${entry.cpuSeconds}s ${sent}: ${entry.command}`);
    if (records.length < MAX_RECORDS) records.push(entry);
    else omitted += 1;
  }

  // 一次快照：列进程，查新出现的候选进程的标记，返回这次执行的进程。ps 不能用时返回 null。
  /** @returns {Promise<ProcessRow[] | null>} */
  async function snapshot() {
    let rows;
    try {
      rows = await list();
      psFailures = 0;
    } catch (error) {
      psFailures += 1;
      if (psFailures === 1) log(`cannot list processes: ${String(/** @type {Error} */ (error)?.message ?? error)}`);
      return null;
    }
    if (tagScan === "unknown" && rows.some((row) => row.pid === state.rootPid)) {
      const probe = await findTagged([state.rootPid], marker).catch(() => new Set());
      tagScan = probe.has(state.rootPid) ? "on" : "off";
      if (tagScan === "off") log("cannot read the environment of other processes; daemonized processes are found by their tree and group only");
    }
    if (tagScan === "on") {
      // 候选：同一个用户、在这次执行开始以后启动、还没认出也没查过的进程。
      const owned = new Set(ownedProcesses(rows, state).map((row) => row.pid));
      const candidates = rows.filter((row) => !owned.has(row.pid) && !checked.has(keyOf(row))
        && (uid < 0 || row.uid === uid) && startedSince(row.started));
      for (const row of candidates) checked.add(keyOf(row));
      if (candidates.length > 0) {
        const tagged = await findTagged(candidates.map((row) => row.pid), marker).catch(() => new Set());
        for (const row of candidates) if (tagged.has(row.pid)) state.tagged.add(keyOf(row));
      }
    }
    if (workdir !== null) await attributeByWorkdir(rows, workdir);
    return ownedProcesses(rows, state);
  }

  // 被收养的进程按工作目录认（见文件开头）。认出的进程记进 state.tagged，它们的子孙按父进程认出。
  /** @param {ProcessRow[]} rows @param {string} dir */
  async function attributeByWorkdir(rows, dir) {
    const owned = new Set(ownedProcesses(rows, state).map((row) => row.pid));
    const orphans = rows.filter((row) => row.ppid === 1 && !owned.has(row.pid) && !cwdChecked.has(keyOf(row))
      && (uid < 0 || row.uid === uid) && startedSince(row.started));
    if (orphans.length === 0) return;
    if (await sharedWorkdir(rows, dir)) {
      if (!ambiguityLogged) log(`another run works in ${dir}; leftovers are not matched by working directory`);
      ambiguityLogged = true;
      return;
    }
    const cwds = await findCwds(orphans.map((row) => row.pid)).catch(() => new Map());
    for (const row of orphans) {
      cwdChecked.add(keyOf(row));
      const cwd = cwds.get(row.pid);
      if (cwd !== undefined && inside(cwd, dir)) state.tagged.add(keyOf(row));
    }
  }

  // 另一个还在跑的执行（别的垫片起的 CLI）的工作目录和这次的重叠吗。
  /** @param {ProcessRow[]} rows @param {string} dir */
  async function sharedWorkdir(rows, dir) {
    const shims = new Set(rows.filter((row) => row.pid !== process.pid && row.command.includes(SHIM_SCRIPT)).map((row) => row.pid));
    const clis = rows.filter((row) => shims.has(row.ppid));
    const unknown = clis.filter((row) => !otherCliCwds.has(keyOf(row)));
    if (unknown.length > 0) {
      const cwds = await findCwds(unknown.map((row) => row.pid)).catch(() => new Map());
      for (const row of unknown) otherCliCwds.set(keyOf(row), cwds.get(row.pid) ?? null);
    }
    return clis.some((row) => {
      const cwd = otherCliCwds.get(keyOf(row));
      // 工作目录太宽的执行（例如在主目录里的对话）自己不按工作目录认进程，不算重叠。
      return typeof cwd === "string" && usableWorkdir(cwd, home) && (inside(cwd, dir) || inside(dir, cwd));
    });
  }

  /** @param {string} started */
  function startedSince(started) {
    const at = Date.parse(started);
    return !Number.isFinite(at) || at >= startedAt - 2_000;
  }

  async function poll() {
    timer = null;
    if (stopped) return;
    const rows = await snapshot();
    if (rows && cpuLimit !== null) {
      const now = Date.now();
      for (const row of rows) {
        if (row.pid === state.rootPid || row.cpuSeconds < cpuLimit) continue;
        const key = keyOf(row);
        const sentAt = limited.get(key);
        if (sentAt === undefined) {
          if (signal(row.pid, "SIGXCPU")) {
            limited.set(key, now);
            record(row, "cpu_limit", "SIGXCPU");
          }
        } else if (now - sentAt >= graceMs) {
          signal(row.pid, "SIGKILL");
        }
      }
    }
    if (stopped) return;
    if (psFailures >= MAX_PS_FAILURES) {
      log("process listing keeps failing; the CPU limit is off for this run");
      return;
    }
    timer = setTimeout(() => void poll(), pollMs);
    timer.unref();
  }

  // CLI 退出以后调用。结束这次执行留下的所有进程：先 SIGTERM，宽限期后 SIGKILL。
  async function reapOnce() {
    stopped = true;
    if (timer) clearTimeout(timer);
    let listed = false;
    for (let round = 0; round < REAP_ROUNDS; round += 1) {
      const rows = await snapshot();
      if (rows === null) break;
      listed = true;
      const targets = rows.filter((row) => row.pid !== state.rootPid);
      if (targets.length === 0) return;
      for (const row of targets) {
        const key = keyOf(row);
        if (signal(row.pid, "SIGTERM") && !limited.has(key) && !reaped.has(key)) {
          reaped.add(key);
          record(row, "run_ended", "SIGTERM");
        }
      }
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && targets.some((row) => alive(row.pid))) await sleep(50);
      for (const row of targets) if (alive(row.pid)) signal(row.pid, "SIGKILL");
    }
    if (!listed) {
      // 没有进程表：只能按 CLI 的进程组收尾，不知道收掉了哪些进程。
      if (signal(-state.rootPid, "SIGTERM")) {
        await sleep(Math.min(graceMs, 500));
        signal(-state.rootPid, "SIGKILL");
      }
    }
  }

  return {
    start() {
      if (timer || stopped) return;
      timer = setTimeout(() => void poll(), Math.min(pollMs, 200));
      timer.unref();
    },
    /** @returns {Promise<void>} */
    reap() {
      reaping ??= reapOnce().catch((error) => log(`reap failed: ${String(error?.stack ?? error)}`));
      return reaping;
    },
    get records() {
      return records;
    },
    get omitted() {
      return omitted;
    },
  };
}
