// Linux：bubblewrap 给不存在的禁写路径在主机上建的占位文件（工单 #817）。
//
// 竞争的机制：禁写的路径不存在时（例如 ~/.local/share/keyrings、工作目录里的 .gitconfig），sandbox-runtime 让 bubblewrap
// 在主机上建一个空文件（或空目录）当挂载点，把 /dev/null（或空目录）只读地绑上去，命令结束后删掉
// （node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js 的 cleanupBwrapMountPoints，919–960 行）。
// 删之前它只等本进程里别的沙箱（同一文件 879 行的 activeSandboxCount），看不到别的进程；它只记下包装时还不存在的路径
// （2325–2331 行），别的进程建的占位文件它当成已有的文件去绑，不会去删。Lead（daemon）、pi 执行者、Claude Code 执行者
// （runtime 的 claude.ts 把同一份 denyWrite 交给 Claude Code 自带的 sandbox-runtime）和并发跑的测试文件共用同一个 home，
// 常常还共用工作目录，用的是同一批占位文件。一个进程删掉占位文件时，Linux 会摘掉别的挂载命名空间里挂在它上面的绑定：
//   - 别的进程的 bubblewrap 正在建沙箱：报「Can't find source」「Unable to remount destination ... No such file or
//     directory」「Unable to find ... in mount table」，命令没有运行（2026-12-21 PR #161、#162 的 CI）。
//   - 别的进程的命令已经在跑：绑定没了，这条禁写规则在命令剩下的时间里不再生效，命令能建这个文件，没有任何报错。
// 占位文件的路径就是禁写路径本身，不能按每次调用各建一份：bubblewrap 只能挂在主机上这个名字上。
//
// 这里的做法（2026-12-21 用户定，决定 #82）：plc 不删任何占位文件。禁写路径不存在时，bubblewrap 建的空占位一直留着，
// 命令结束、进程退出都不清理（补丁里的 takeBwrapMountPoints 把它们从 sandbox-runtime 手里拿走，它就不再删）。
// 原因：plc 删掉占位文件，会摘掉 Claude Code 沙箱正绑着的那个文件，Claude Code 执行者的禁写规则就悄悄脱落了；
// plc 管不到 Claude Code 自带的 sandbox-runtime，只能自己不删。占位文件一直在以后，别的 sandbox-runtime 包装时看到的是
// 已有的路径，也就不会建、不会删它。
//
// 还剩的情况：别的程序在 plc 的占位文件出现之前自己建了一个，命令结束时删掉（第一次碰到这个路径时）。那时 plc 的沙箱
// 可能建不起来，bash.ts 的重跑兜底，并在日志里写明是哪个路径；也可能命令已经在跑，绑定脱落，命令结束后的检查
// （watchedPlaceholders、brokenMountPoints）在受保护的路径被写进内容时报错，不悄悄放过。
//
// 工作目录里的占位不进 git（2026-12-21 用户）：sandbox-runtime 在 plc 进程的工作目录（process.cwd()，执行者就是它的
// worktree）里一定挡 .gitconfig、.mcp.json 这类路径，不存在时也建占位。这些空文件一直留着，会出现在 git status 里、
// 混进提交、拦住交付。所以 plc 把工作目录里新建的空占位文件写进那个仓库的 info/exclude（excludeFromGit）。
// 只管工作目录里的：home 下的占位照旧留着，也不写 exclude（home 可能就是用户的 dotfiles 仓库）。
//
// 共享锁：每条 plc 沙箱命令从包装之前到命令结束都拿着（SQLite 的文件锁，内核持有，进程退出时也会放掉，
// 见 supervisor 的 instance-lock.ts）。现在没有谁删占位文件，锁留着给以后要删它们的操作用：删之前先拿独占锁
// （plcSandboxesRunning 拿不到时说明有 plc 沙箱在跑）。锁目录在 core 的 sandboxMountPointDir，沙箱里的命令不能写它。
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const LOCK_FILE = "lock.sqlite";
// plc 建过的占位文件，一个路径一个文件（文件名是路径的哈希，内容是路径）。只是记录，不按它删任何东西。
const REGISTRY_DIR = "placeholders";

export interface MountPointLease {
  /**
   * 命令结束后调一次：把这条命令的 bubblewrap 建的占位文件记下来，工作目录里的空占位文件写进仓库的 info/exclude，
   * 放掉共享锁。占位文件留着，不删。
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
  mkdirSync(join(dir, REGISTRY_DIR), { recursive: true, mode: 0o700 });
  for (const path of [dir, join(dir, REGISTRY_DIR)]) {
    if (!lstatSync(path).isDirectory()) throw new Error(`${path} 不是目录`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 拿共享锁。别的操作拿着独占锁时等一会儿；等了 waitMs 还拿不到就报错，命令不跑。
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
          + "命令没有运行。多半是别的操作拿着独占锁卡住了；一直这样时重启 daemon",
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
        registerPlaceholders(dir, taken);
      } catch {
        // 记不下只会让以后的检查少看一个占位目录；不影响这条命令的结果。
      }
      try {
        excludeFromGit(taken);
      } catch {
        // 写不进 exclude 时，占位文件会出现在 git status 里；不影响这条命令的结果。
      } finally {
        held.delete(db);
        db.close();
      }
    },
  };
}

/** 有没有 plc 的沙箱命令正在跑（拿着共享锁）。只短暂试一下独占锁，不等。 */
export function plcSandboxesRunning(dir: string): boolean {
  ensureDir(dir);
  const db = new Database(join(dir, LOCK_FILE), { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
    db.exec("ROLLBACK");
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  } finally {
    db.close();
  }
}

function registryEntry(dir: string, path: string): string {
  return join(dir, REGISTRY_DIR, `${createHash("sha256").update(path).digest("hex").slice(0, 32)}.txt`);
}

function registerPlaceholders(dir: string, paths: readonly string[]): void {
  for (const path of new Set(paths)) {
    try {
      writeFileSync(registryEntry(dir, path), path, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** plc 建过、现在还在的占位文件。路径已经不在的记录顺手去掉（只去掉记录）。 */
export function registeredPlaceholders(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(join(dir, REGISTRY_DIR));
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const entry of entries) {
    const file = join(dir, REGISTRY_DIR, entry);
    let path: string;
    try {
      path = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    try {
      lstatSync(path);
      found.push(path);
    } catch {
      try {
        unlinkSync(file);
      } catch {
        // 已经没了。
      }
    }
  }
  return found;
}

/**
 * 路径的真实位置：所在目录解开符号链接，再接上名字（名字本身是链接时不解开）。策略里的禁写路径和 process.cwd() 都是真实路径
 * （macOS 上 /tmp 是 /private/tmp 的链接），sandbox-runtime 记下的占位不一定是，比较之前先换成同一种写法。
 */
export function realPathOf(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path;
  }
}

// 写进 info/exclude 的那一段的开头。
const EXCLUDE_HEADER = "# plc: empty placeholders that bubblewrap made for absent deny paths (ticket #817)";

/** path 所在的 git 工作树的根和它的 info/exclude（链接的 worktree 用主仓库的，git 只读那一份）。不在仓库里时为 null。 */
export function gitExcludeFor(path: string): { root: string; exclude: string } | null {
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      const stat = lstatSync(dotGit);
      if (stat.isDirectory()) return { root: dir, exclude: join(dotGit, "info", "exclude") };
      if (!stat.isFile()) return null;
      // 链接的 worktree：.git 是一个写着「gitdir: <路径>」的文件，那个目录里的 commondir 指向主仓库的 .git。
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
      if (!match) return null;
      const gitDir = isAbsolute(match[1]!) ? match[1]! : resolve(dir, match[1]!);
      const commonFile = join(gitDir, "commondir");
      const common = existsSync(commonFile) ? resolve(gitDir, readFileSync(commonFile, "utf8").trim()) : gitDir;
      return { root: dir, exclude: join(common, "info", "exclude") };
    }
    if (dirname(dir) === dir) return null;
  }
}

// gitignore 的一行里有特殊含义的字符前面加反斜杠。
function excludeLine(relativePath: string): string {
  return `/${relativePath.split(sep).join("/").replace(/[\\*?[\]!#]/g, (char) => `\\${char}`)}`;
}

/**
 * 工作目录（缺省是 process.cwd()）里的空占位文件写进它所在仓库的 info/exclude，git status 和 git add -A 就不会看到它们。
 * 只写文件：git 不显示空目录。.git 里面的占位（例如 .git/hooks）不用写。已经写过的不重复写。
 */
export function excludeFromGit(paths: readonly string[], workdir: string = process.cwd()): void {
  const byExclude = new Map<string, Set<string>>();
  let base = workdir;
  try {
    base = realpathSync(workdir);
  } catch {
    // 工作目录不在了：照原样比较。
  }
  for (const path of new Set(paths.map(realPathOf))) {
    const inside = relative(base, path);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) continue;
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size !== 0) continue;
    const repo = gitExcludeFor(path);
    if (!repo) continue;
    const rel = relative(repo.root, path);
    if (rel === ".git" || rel.startsWith(`.git${sep}`)) continue;
    const lines = byExclude.get(repo.exclude) ?? new Set<string>();
    lines.add(excludeLine(rel));
    byExclude.set(repo.exclude, lines);
  }
  for (const [exclude, lines] of byExclude) {
    let current = "";
    try {
      current = readFileSync(exclude, "utf8");
    } catch {
      mkdirSync(dirname(exclude), { recursive: true });
    }
    const present = new Set(current.split("\n"));
    const missing = [...lines].filter((line) => !present.has(line));
    if (!missing.length) continue;
    const header = present.has(EXCLUDE_HEADER) ? [] : [EXCLUDE_HEADER];
    const lead = current && !current.endsWith("\n") ? "\n" : "";
    // 追加写（O_APPEND）：几个进程同时写时最多重复一行，不会丢掉别人的。
    appendFileSync(exclude, `${lead}${[...header, ...missing].join("\n")}\n`);
  }
}

function isEmptyPlaceholder(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isFile()) return stat.size === 0;
    if (stat.isDirectory()) return readdirSync(path).length === 0;
    return false;
  } catch {
    return false;
  }
}

/**
 * 包装之前记下要盯的占位文件：这条命令的禁写路径里现在是空文件、空目录的（留着的占位，也可能是别的程序刚建的），
 * 加上 plc 建过的、是某条禁写路径本身或它上级目录的空占位（禁写路径的上级不存在时，占位建在上级）。
 * 命令结束后用 brokenMountPoints 看它们有没有被写进东西。
 */
export function watchedPlaceholders(denied: readonly string[], registered: readonly string[]): string[] {
  const watched = new Set<string>();
  for (const path of denied) if (isEmptyPlaceholder(path)) watched.add(path);
  for (const path of registered) {
    if (watched.has(path)) continue;
    if (!placeholderFor(path, denied)) continue;
    if (isEmptyPlaceholder(path)) watched.add(path);
  }
  return [...watched];
}

/** 这个路径是不是某条禁写路径本身或它的上级目录（占位文件就建在这些地方）。 */
export function placeholderFor(path: string, denied: readonly string[]): boolean {
  return denied.some((target) => target === path || target.startsWith(path + sep));
}

/**
 * 命令结束后，盯着的占位文件里不对的：不再是空文件、空目录（有东西写进了禁写的路径，例如占位文件被别的程序删掉、
 * 绑定脱落以后命令建了这个文件）。都对时为空数组。
 * 不见了的不算：sandbox-runtime 记下了、但没有绑的占位（被禁读的 tmpfs 盖住时它不绑，bubblewrap 没建成沙箱时也还没建）
 * 本来就不会出现在主机上；路径空着，也就没有东西写进去。
 */
export function brokenMountPoints(paths: readonly string[]): string[] {
  const broken: string[] = [];
  for (const path of new Set(paths)) {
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
