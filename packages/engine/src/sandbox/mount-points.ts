// Linux：bubblewrap 给不存在的禁写路径在主机上建的占位文件，什么时候能删（工单 #817）。
//
// 竞争的机制：禁写的路径不存在时（例如 ~/.local/share/keyrings、工作目录里的 .gitconfig），sandbox-runtime 让 bubblewrap
// 在主机上建一个空文件（或空目录）当挂载点，把 /dev/null（或空目录）只读地绑上去，命令结束后由 cleanupAfterCommand 删掉。
// 删之前它只等本进程里别的沙箱（linux-sandbox-utils.js 的 activeSandboxCount），看不到别的进程。Lead（daemon）、
// pi 执行者和并发跑的测试文件共用同一个 home，常常还共用工作目录，用的是同一批占位文件。一个进程删掉占位文件时，
// Linux 会摘掉别的挂载命名空间里挂在它上面的绑定：
//   - 别的进程的 bubblewrap 正在建沙箱：报「Can't find source」「Unable to remount destination ... No such file or
//     directory」「Unable to find ... in mount table」，命令没有运行（#156、#816 认出这几种报错后重跑）。
//   - 别的进程的命令已经在跑：绑定没了，这条禁写规则在命令剩下的时间里不再生效，命令能建这个文件，没有任何报错。
//
// 这里的做法：所有进程共用一把读写锁（SQLite 的文件锁，内核持有，进程退出时也会放掉，见 supervisor 的 instance-lock.ts）。
//   - 每条沙箱命令从包装之前到命令结束都拿着共享锁。
//   - sandbox-runtime 记下的占位文件由我们接手（补丁里的 takeBwrapMountPoints），命令结束后写进待删清单，
//     sandbox-runtime 自己不再删它们（进程退出时也不删）。
//   - 删占位文件要拿独占锁，拿不到（别的进程还有沙箱在跑）就不删，留给最后一个结束的进程删。
// 所以任何进程的沙箱在建立或运行时，没有占位文件会被删掉；包装时看到的占位文件，到命令结束都还在。
//
// 锁目录在 core 的 sandboxMountPointDir，沙箱里的命令不能写它（sandboxPolicy 的 denyWrite）。
// 只协调用这份代码的进程。别的程序自己的 sandbox-runtime（例如 Claude Code 执行者）不拿这把锁；它删掉我们的占位文件时，
// 命令写进了禁写的路径时，命令结束后的检查（brokenMountPoints）会报出来，不会悄悄放过。
import Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOCK_FILE = "lock.sqlite";
const PENDING_DIR = "pending";
// 写了一半的待删清单（进程在写的时候退出）。拿着独占锁时不会有人在写，看到的都是留下来的，可以删。
const PARTIAL_PREFIX = ".partial-";

export interface MountPointLease {
  /**
   * 命令结束后调一次：把这条命令接手的占位挂载点记进待删清单，放掉共享锁，再试着删掉所有待删的占位文件
   * （没有别的沙箱在跑时才删）。
   */
  release(taken: readonly string[]): void;
}

// 持有中的连接。连接对象被回收时会被关掉，锁也就放掉了，所以一直引用它，直到 release。
const held = new Set<Database.Database>();

const isBusy = (error: unknown): boolean => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY");
};

function ensureDir(dir: string): void {
  mkdirSync(join(dir, PENDING_DIR), { recursive: true, mode: 0o700 });
  for (const path of [dir, join(dir, PENDING_DIR)]) {
    const stat = lstatSync(path);
    if (!stat.isDirectory()) throw new Error(`${path} 不是目录`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 拿共享锁。别的进程正在删占位文件（拿着独占锁，只要几毫秒）时等一会儿；等了 waitMs 还拿不到就报错，命令不跑。
 */
export async function acquireMountPointLease(
  dir: string,
  { waitMs = 60_000, pollMs = 10 }: { waitMs?: number; pollMs?: number } = {},
): Promise<MountPointLease> {
  ensureDir(dir);
  const db = new Database(join(dir, LOCK_FILE), { timeout: 0 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      db.exec("BEGIN");
      // 读一次库，SQLite 才真的拿共享锁；事务不提交，锁一直拿着。
      db.prepare("SELECT count(*) FROM sqlite_master").get();
      break;
    } catch (error) {
      if (db.inTransaction) db.exec("ROLLBACK");
      if (!isBusy(error)) {
        db.close();
        throw error;
      }
      if (Date.now() >= deadline) {
        db.close();
        throw new Error(
          `沙箱起不来：等了 ${Math.round(waitMs / 1000)} 秒，还拿不到占位挂载点的锁（${join(dir, LOCK_FILE)}）。`
          + "命令没有运行。多半是别的进程删占位文件时卡住了；一直这样时重启 daemon",
        );
      }
      await sleep(pollMs);
    }
  }
  held.add(db);
  let released = false;
  return {
    release(taken) {
      if (released) return;
      released = true;
      try {
        // 拿着共享锁时写：删的一方要独占锁，这时不会在读清单。
        if (taken.length) recordPending(dir, taken);
      } finally {
        held.delete(db);
        db.close();
      }
      try {
        sweepMountPoints(dir);
      } catch {
        // 删不了只会留下空的占位文件，下一个结束的命令再删；不影响这条命令的结果。
      }
    },
  };
}

function recordPending(dir: string, paths: readonly string[]): void {
  const name = `${process.pid}-${randomUUID()}.json`;
  const partial = join(dir, PENDING_DIR, `${PARTIAL_PREFIX}${name}`);
  writeFileSync(partial, JSON.stringify(paths), { mode: 0o600 });
  renameSync(partial, join(dir, PENDING_DIR, name));
}

/**
 * 没有任何进程的沙箱在跑时（拿得到独占锁），删掉待删清单里的占位文件。删了返回 true，别的进程还有沙箱在跑时返回 false。
 * 只删还是空文件、空目录的：命令或者别的程序往里写过东西的不删。
 */
export function sweepMountPoints(dir: string): boolean {
  const db = new Database(join(dir, LOCK_FILE), { timeout: 0 });
  try {
    try {
      db.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    }
    const pendingDir = join(dir, PENDING_DIR);
    const entries = readdirSync(pendingDir);
    const paths = new Set<string>();
    for (const entry of entries) {
      if (entry.startsWith(PARTIAL_PREFIX)) continue;
      try {
        const listed: unknown = JSON.parse(readFileSync(join(pendingDir, entry), "utf8"));
        if (Array.isArray(listed)) for (const path of listed) if (typeof path === "string") paths.add(path);
      } catch {
        // 读不了的清单：里面的占位文件留着，清单删掉。
      }
    }
    // 最深的先删：目录型的占位里面可能还有别的占位，目录空了才删得掉。
    for (const path of [...paths].sort((a, b) => b.length - a.length)) removePlaceholder(path);
    for (const entry of entries) {
      try {
        unlinkSync(join(pendingDir, entry));
      } catch {
        // 已经没了。
      }
    }
    db.exec("COMMIT");
    return true;
  } finally {
    db.close();
  }
}

function removePlaceholder(path: string): void {
  try {
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size === 0) unlinkSync(path);
    else if (stat.isDirectory() && readdirSync(path).length === 0) rmdirSync(path);
  } catch {
    // 已经没了，或者删不了：留着。
  }
}

/**
 * 命令结束后，这条命令接手的占位挂载点里不对的：不再是空文件、空目录（有东西写进了禁写的路径，例如占位文件被别的程序删掉、
 * 绑定脱落以后命令建了这个文件）。都对时为空数组。
 * 不见了的不算：sandbox-runtime 记下了、但没有绑的占位（被禁读的 tmpfs 盖住时它不绑，bubblewrap 没建成沙箱时也还没建）
 * 本来就不会出现在主机上；路径空着，也就没有东西写进去。
 */
export function brokenMountPoints(taken: readonly string[]): string[] {
  const broken: string[] = [];
  for (const path of taken) {
    let problem: string | null = null;
    try {
      const stat = lstatSync(path);
      if (stat.isFile()) problem = stat.size === 0 ? null : "被写进了内容";
      else if (stat.isDirectory()) problem = readdirSync(path).length === 0 ? null : "里面多了文件";
      else problem = "被换成了别的东西";
    } catch {
      problem = null;
    }
    if (problem) broken.push(`${path}（${problem}）`);
  }
  return broken;
}
