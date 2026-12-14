// 测试用：会阻塞等待外部信号的假命令（假 ssh、假 bun、假 git 这类）的退出条件。
// 起因（2026-12-14）：机器上有 5 个残留的 `sh <临时目录>/fake-ssh.sh`，父进程是 git fetch，最久的跑了 31 天。
// 脚本写的是 `while [ ! -f gate ]; do sleep 0.05; done`，靠测试收尾时写 gate 文件放开它。测试被中断、超时，
// 或者临时目录先被删掉时，gate 永远不会出现，脚本每秒起 20 个 sleep，永远不退出。
//
// 规则：测试里每个等待外部信号的脚本都用这里的写法，不手写 while 循环。
// - 等待有最长时间（缺省 60 秒）。到时间还没等到，脚本以 124 退出（或者按 onTimeout 继续往下执行）。
// - 等待的文件所在的目录（通常是测试的临时目录）不在了，脚本立刻以 124 退出：测试已经走了，没有谁会再放开它。
// shWaitForFile 给 shell 脚本用，exitWhenAbandoned 给 node 写的假 CLI 用。假 CLI 另外整个进程最多活 FAKE_CLI_MAX_LIFE_MS。
import { existsSync } from "node:fs";
import { dirname } from "node:path";

export const ABANDONED_EXIT_CODE = 124;
export const DEFAULT_WAIT_SECONDS = 60;

export interface WaitForFileOptions {
  // 最多等多少秒，整数，1 到 3600。缺省 60。
  timeoutSeconds?: number;
  // 这个目录不在了就立刻退出。缺省是等待的文件所在的目录。
  watchDir?: string;
  // 到时间还没等到时：exit（缺省）以 124 退出；continue 跳出等待，接着执行脚本后面的命令。
  // 目录不在了时总是退出。
  onTimeout?: "exit" | "continue";
}

// 把一个值写成 sh 的单引号字符串。路径来自测试自己的临时目录，这里照样转义，不让路径里的字符变成命令。
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function checkSeconds(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3_600) {
    throw new Error(`timeoutSeconds must be a whole number of seconds from 1 to 3600, got ${seconds}`);
  }
  return seconds;
}

// 一段 sh 代码：等到 file 出现。用法：把它放进假命令的脚本里，替换手写的 while 循环。
// 每 50 毫秒看一次文件和目录；看时间要多起一个 date 进程，所以每 20 次（约 1 秒）才看一次。
// 变量名带 plc_wait_ 前缀，不和脚本自己的变量冲突。
export function shWaitForFile(file: string, options: WaitForFileOptions = {}): string {
  const seconds = checkSeconds(options.timeoutSeconds ?? DEFAULT_WAIT_SECONDS);
  const watched = shQuote(options.watchDir ?? dirname(file));
  const giveUp = options.onTimeout === "continue" ? "break" : `exit ${ABANDONED_EXIT_CODE}`;
  return [
    `plc_wait_deadline=$(($(date +%s) + ${seconds})); plc_wait_n=0`,
    `while [ ! -e ${shQuote(file)} ]; do`,
    `  if [ ! -d ${watched} ]; then exit ${ABANDONED_EXIT_CODE}; fi`,
    "  plc_wait_n=$((plc_wait_n + 1))",
    `  if [ $((plc_wait_n % 20)) -eq 0 ] && [ "$(date +%s)" -ge "$plc_wait_deadline" ]; then ${giveUp}; fi`,
    "  sleep 0.05",
    "done",
  ].join("\n");
}

// 假 CLI（fake-codex、fake-claude、fake-pi）整个进程最多活多久。比最长的测试文件还长得多，只为测试被中断以后它们不留在机器上。
export const FAKE_CLI_MAX_LIFE_MS = 10 * 60_000;

// 给 node 写的假 CLI：活过 timeoutMs（缺省 60 秒），或者 watchDir 不在了，进程以 124 退出。不给 watchDir 时只看时间。
// 定时器 unref：进程别的事都做完了，不因为这个定时器多活。
export function exitWhenAbandoned(options: { watchDir?: string; timeoutMs?: number; intervalMs?: number } = {}): void {
  const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_SECONDS * 1_000;
  const { watchDir } = options;
  if (watchDir === undefined) {
    setTimeout(() => process.exit(ABANDONED_EXIT_CODE), timeoutMs).unref();
    return;
  }
  const deadline = Date.now() + timeoutMs;
  const timer = setInterval(() => {
    if (!existsSync(watchDir) || Date.now() >= deadline) process.exit(ABANDONED_EXIT_CODE);
  }, options.intervalMs ?? 250);
  timer.unref();
}
