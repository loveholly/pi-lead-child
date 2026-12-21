// 每次执行自己的临时目录（工单 #809）。执行者和核查员的 CLI 拿到的 $TMPDIR 指到这里。
//
// 起因：以前 PLC 启动 CLI 时不设 TMPDIR。Claude Code 命令里的 $TMPDIR 是它的默认值 /tmp/claude-<uid>，只和 uid 有关，
// 所以所有工单的执行共用同一个临时目录。2026-12-21，#807 的核查把基线代码解压进 /tmp/claude-501/base，覆盖了另一张工单
// 留下的同名文件。
//
// 位置：/tmp/plc-run-<uid>/<数据目录的短哈希>/<工单号>-<执行号>。
//   · 不放在数据目录里：macOS 上数据目录是 ~/Library/Application Support/Bytezard Lead，路径长，还带空格。
//     Claude Code 的沙箱在这个目录里开 unix socket（srt-mux-<pid>-<n>.sock），测试也常在 $TMPDIR 下面建 socket，
//     而 macOS 的 socket 路径最多 103 字节（做法同 core/testing/temp-dirs.ts 的 shortTempDir）。带空格的 $TMPDIR
//     还会弄坏不加引号的脚本。
//   · 按数据目录分开：开发用的 daemon 和装好的 App 各有自己的账本，清理时只删自己账本里已经结束的执行的目录。
//   · /tmp 是所有用户共用的：上级目录只给本用户（0700），不是自己的、或者是符号链接时不用（返回 null，执行照常启动，
//     用 CLI 自己的临时目录）。
// 清理：engine 的 sweepRunTempDirs，跟着工作区的清理扫描一起跑。
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** 换掉临时目录上级的环境变量。测试（vitest.setup.ts）把它指到每个测试文件自己的临时目录。 */
export const RUN_TEMP_ROOT_ENV = "PLC_RUN_TEMP_ROOT";

/** 一次执行的临时目录的名字：<工单号>-<执行号>。清理扫描按它找回执行。 */
export const RUN_TEMP_NAME = /^(\d+)-(\d+)$/;

function uidLabel(): string {
  return typeof process.getuid === "function" ? String(process.getuid()) : "user";
}

/** 这个数据目录的执行临时目录的上级（不建目录）。 */
export function runTempRoot(dataDir: string, env: Record<string, string | undefined> = process.env): string {
  const override = env[RUN_TEMP_ROOT_ENV];
  if (override) return resolve(override);
  const base = existsSync("/tmp") ? "/tmp" : tmpdir();
  const scope = createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 8);
  return join(base, `plc-run-${uidLabel()}`, scope);
}

/** 一次执行的临时目录（不建目录）。 */
export function runTempDir(input: { itemId: number; runId: number }, root: string): string {
  return join(root, `${input.itemId}-${input.runId}`);
}

// 目录是本用户自己的、不是符号链接：是时收紧成 0700 并返回 true。不存在时建。
function ownedPrivateDir(path: string): boolean {
  try {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * 建好一次执行的临时目录，返回它的真实路径（macOS 上 /tmp 是 /private/tmp 的链接；Claude Code 给出的后台输出路径
 * 也是真实路径）。上级或目录本身不安全、建不了时返回 null：执行照常启动，用 CLI 自己的临时目录。
 */
export function ensureRunTempDir(input: { itemId: number; runId: number }, root: string): string | null {
  // 上级（数据目录的哈希）和它上面的 /tmp/plc-run-<uid> 都要是自己的。测试换了上级时，只查换上的那一个。
  const userDir = dirname(root);
  const parents = basename(userDir).startsWith("plc-run-") ? [userDir, root] : [root];
  for (const dir of parents) if (!ownedPrivateDir(dir)) return null;
  const dir = runTempDir(input, root);
  if (!ownedPrivateDir(dir)) return null;
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}
