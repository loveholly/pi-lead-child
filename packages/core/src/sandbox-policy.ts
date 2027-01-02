// 沙箱的边界（lead-tools-and-routing spec D2、D3、D4）。Lead、执行者、核查员和子 agent 跑命令时用同一套边界。
// 用户 2026-10-28：「放开：Fairy 和执行者的命令能写整个 home、能读各个 CLI 自己的登录文件，只挡绕出沙箱的路径、私钥和
// plc 自己的账本密钥」（Fairy 替用户登录 clime，凭证存不下来；「到处都是卡着，啥啥都干不了」）。
//   - 能写：整个 home、这次运行的目录（home 以外的仓库）、系统的临时目录。挡住写进去就能在沙箱外执行的地方
//     （SANDBOX_DENY_WRITE_HOME、home 下的 PATH 目录），以及 plc 的账本、配置和密钥（dataDirDenyWrite）。
//   - 不能读：私钥（SSH、GPG）、钥匙串的文件、plc 自己的配置和密钥。各个 CLI 自己的登录文件能读，命令像在用户的终端里
//     一样用它们；值不进对话靠 Lead 的输出脱敏（lead 的 credential-guard.ts）。
//   - 网络：全开（2026-10-28 用户：「难道访问 GitHub 都要配置白名单吗」）。allowedDomains 只是先放行的一批：
//     sandbox-runtime 用 ask 回调放行别的域名（engine 的 sandbox/bash.ts），Claude Code 由 auto 模式自己判断
//     （runtime 的 claude.ts）。回环、云的元数据地址照旧连不上（sandbox-runtime 自带的检查）。
//   - 密钥（2026-10-28 用户：「让它读不到真正的内容，但是调用工具要用到环境变量时又可以」）：名字像密钥的环境变量，
//     沙箱里只看到占位值；命令发往这个密钥绑定的主机时，沙箱的代理把占位值换成真值（sandbox-runtime 的
//     credentials.envVars mask）。没绑定主机的密钥沙箱里没有：不知道该发给谁，就不发。
// 这里只有边界，不调沙箱：Claude Code 用它自带的 sandbox 设置（claudeSandboxSettings），pi 和 Lead 用
// @anthropic-ai/sandbox-runtime（engine 的 sandbox/bash.ts）。
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isSecretEnvName, KNOWN_SECRET_ENV_NAMES } from "@pi-lead-child/protocol";
import { installedDataDir } from "./pre-rename.js";
import { runTempRoot } from "./run-temp.js";

// 先放行的域名：代码托管、包仓库。别的域名也能连（见文件头），这份清单让 Claude Code 不必为它们再判断一次。
export const SANDBOX_DEFAULT_DOMAINS: readonly string[] = [
  "github.com", "*.github.com", "*.githubusercontent.com",
  "registry.npmjs.org", "registry.yarnpkg.com",
  "pypi.org", "files.pythonhosted.org",
];

// 用户补的先放行的域名（例如公司内网），逗号分隔。写在 config.json 的 env 段里。
export const SANDBOX_EXTRA_DOMAINS_ENV = "PLC_SANDBOX_EXTRA_DOMAINS";

// 密钥绑定的主机（见文件头）。常见的密钥按名字给出它的服务；别的由用户在 config.json 的 env 段里写
// PLC_SANDBOX_SECRET_HOSTS，格式是「名字=主机,主机;名字=主机」，例如 AM_API_KEY=api.example.com。
// 绑定主机是用户的事（带密钥的设置，AGENTS.md 的 user_direct）：Lead 写不了 config.json。
export const SANDBOX_SECRET_HOSTS_ENV = "PLC_SANDBOX_SECRET_HOSTS";
const GITHUB_HOSTS = ["github.com", "*.github.com", "*.githubusercontent.com"];
export const SANDBOX_SECRET_HOSTS: Readonly<Record<string, readonly string[]>> = {
  GH_TOKEN: GITHUB_HOSTS,
  GITHUB_TOKEN: GITHUB_HOSTS,
  GITHUB_PAT: GITHUB_HOSTS,
  NPM_TOKEN: ["registry.npmjs.org"],
  OPENAI_API_KEY: ["api.openai.com"],
  ANTHROPIC_API_KEY: ["api.anthropic.com"],
  OPENROUTER_API_KEY: ["openrouter.ai"],
  TAVILY_API_KEY: ["api.tavily.com"],
  GITLAB_TOKEN: ["gitlab.com"],
};

// 不能读的（相对 home）：私钥和钥匙串的文件（见文件头）。~/.ssh 只挡私钥：ssh 要读 config 和 known_hosts（执行者经
// ssh-agent 推送）。sandbox-runtime 在 macOS 上把这些写法当通配。
export const SANDBOX_DENY_READ_HOME: readonly string[] = [
  ".ssh/id_*", ".ssh/*.pem", ".ssh/*.key", ".gnupg", "Library/Keychains",
];
// Linux 上另外不能读的：Secret Service 的钥匙串文件（GNOME Keyring、KWallet），等于 macOS 的 Library/Keychains。
export const SANDBOX_DENY_READ_HOME_LINUX: readonly string[] = [".local/share/keyrings", ".local/share/kwalletd"];

/** 这个系统上不能读的（相对 home）。Linux 是 macOS 那份加上 SANDBOX_DENY_READ_HOME_LINUX；macOS 不变。 */
export function sandboxDenyReadHome(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "linux" ? [...SANDBOX_DENY_READ_HOME, ...SANDBOX_DENY_READ_HOME_LINUX] : SANDBOX_DENY_READ_HOME;
}

// 数据目录里不能读的：config.json（env 段里可能有密钥）、plc 的 CLI 凭证、保险库的密钥、Lead 自己的 pi 授权文件、
// 桌面版窗口回环自动配对的口令（读到它就能给自己配一个 binding）。账本（plc.db）能读：Lead 排查问题要用。
export const DATA_DIR_DENY_READ: readonly string[] = ["config.json", "cli-credential.json", "connections.key", "shell-pairing.key", "phone-access", "gateway-providers", "agent/auth.json"];

// 能写整个 home（见文件头），挡住写进去就能在沙箱外执行的地方，等于逃出沙箱：shell 的启动文件、git 的全局配置、
// 编辑器和终端会执行的配置、LaunchAgents、Claude Code / pi / Codex / Gemini 的配置（里面有 hooks 和扩展）、
// 私钥目录。sandbox-runtime 自己也挡 .bashrc、.zshrc、.gitconfig、.git/hooks 这类，但只在命令的工作目录附近（2026-10-28
// 实测：假 home 里的 .zshrc 被写进去了），所以这里全部写明，home 下任何仓库的 .git/hooks 和 .git/config 用通配挡。
export const SANDBOX_DENY_WRITE_HOME: readonly string[] = [
  ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".gitconfig", ".ripgreprc", ".vscode", ".idea",
  "**/.git/hooks", "**/.git/config",
  ".zshenv", ".zlogin", ".zlogout", ".bash_login", ".bash_logout", ".config/fish", ".config/git", ".config/starship.toml",
  ".npmrc", ".ssh", ".gnupg", "Library/LaunchAgents", "Library/Keychains",
  ".claude", ".pi", ".codex", ".gemini", ".cli-proxy-api",
  ".config/nvim", ".vimrc", ".config/karabiner", ".hammerspoon", ".tmux.conf", ".config/tmux",
  "Library/Application Support/Code/User", "Library/Application Support/Cursor/User",
  // 应用的更新包（Squirrel 的 ShipIt）由应用在沙箱外安装；pre-commit 的环境由 git 钩子在沙箱外执行。
  "Library/Caches/*.ShipIt", ".cache/pre-commit",
];

// Linux 上另外挡的（写进去就能在沙箱外执行，等于 macOS 的 LaunchAgents 和登录项）：systemd 的用户单元（PLC 自己的服务也在这里）、
// 桌面登录时自动运行的 .desktop、登录会话读的环境、X 会话脚本、窗口管理器的配置（Hyprland 的 exec-once 这类，Omarchy 用 Hyprland）、
// Linux 上 VS Code、Cursor 的用户设置，以及 Secret Service 的钥匙串文件。
// 只按系统分，不按发行版分：没装的窗口管理器的目录不存在，挡住也不影响什么。
export const SANDBOX_DENY_WRITE_HOME_LINUX: readonly string[] = [
  ".config/systemd/user", ".config/autostart", ".config/environment.d", ".pam_environment",
  ".xprofile", ".xinitrc", ".xsession", ".xsessionrc",
  ".config/hypr", ".config/uwsm", ".config/sway", ".config/i3",
  ".config/Code/User", ".config/Cursor/User",
  ".local/share/keyrings", ".local/share/kwalletd",
];

// SANDBOX_DENY_WRITE_HOME 里只在 macOS 上有意义的条目。Linux 的策略不挡它们：占位一直留着（工单 #817），
// 挡了就会在 Linux 的 home 里留下 ~/Library 这类目录。
export const SANDBOX_DENY_WRITE_HOME_MACOS_ONLY: readonly string[] = [
  "Library/LaunchAgents", "Library/Keychains", ".hammerspoon", ".config/karabiner",
  "Library/Application Support/Code/User", "Library/Application Support/Cursor/User", "Library/Caches/*.ShipIt",
];

// home 里不能写的条目中本来是目录的（Linux 上包装之前先建成空目录，见 SandboxPolicy.denyDirectories）。
// 别的条目是文件：.bashrc、.gitconfig、.npmrc 这类，占位留成空文件。
export const SANDBOX_DENY_WRITE_HOME_DIRECTORIES: readonly string[] = [
  ".vscode", ".idea", ".config/fish", ".config/git", ".ssh", ".gnupg", ".claude", ".pi", ".codex", ".gemini",
  ".cli-proxy-api", ".config/nvim", ".config/tmux", ".cache/pre-commit",
  ".config/systemd/user", ".config/autostart", ".config/environment.d", ".config/hypr", ".config/uwsm", ".config/sway",
  ".config/i3", ".config/Code/User", ".config/Cursor/User", ".local/share/keyrings", ".local/share/kwalletd",
];

// 数据目录里一定挡的条目中本来是目录的：Lead 的 pi 授权（agent/auth.json）和备份。
const DATA_DIR_DENY_WRITE_DIRECTORIES: readonly string[] = ["agent", "backups", "phone-access", "gateway-providers"];

/**
 * Linux：本来是目录的禁写路径，不存在、又在能写的范围里时，建成空目录（0700）。sandbox-runtime 包装时就把它当成
 * 已有的目录只读地绑进沙箱，不给它建空文件当占位。建不了（例如上级是个文件）时跳过：那时照旧由 sandbox-runtime 处理。
 * 返回新建的目录。
 */
export function ensureSandboxDirectories(paths: readonly string[], allowWrite: readonly string[]): string[] {
  const created: string[] = [];
  for (const path of new Set(paths)) {
    if (existsSync(path)) continue;
    if (!allowWrite.some((root) => within(path, resolve(root)))) continue;
    try {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      created.push(path);
    } catch {
      // 建不了：交给 sandbox-runtime。
    }
  }
  return created;
}

/**
 * 这个系统上 home 里不能写的（相对 home）。macOS 是 SANDBOX_DENY_WRITE_HOME；Linux 再加 SANDBOX_DENY_WRITE_HOME_LINUX。
 * Linux 上 macOS 的条目也留着：它们在 Linux 上没有意义，但挡住不会少挡什么。
 */
export function sandboxDenyWriteHome(platform: NodeJS.Platform = process.platform): readonly string[] {
  return platform === "linux" ? [...SANDBOX_DENY_WRITE_HOME, ...SANDBOX_DENY_WRITE_HOME_LINUX] : SANDBOX_DENY_WRITE_HOME;
}

/** sandboxDenyWriteHome 写成给模型看的样子：~/.pi，**\/.git/hooks 写成「任何仓库的 .git/hooks」。 */
export function sandboxDenyWriteHomeLabels(platform: NodeJS.Platform = process.platform): string[] {
  return sandboxDenyWriteHome(platform).map(denyWriteHomeLabel);
}

function denyWriteHomeLabel(entry: string): string {
  return entry.startsWith("**/") ? `任何仓库的 ${entry.slice(3)}` : `~/${entry}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// 条目后面不能再接文件名的字符：~/.pi 不算 ~/.pip，~/.claude 不算 ~/.claude.json。
const ENTRY_END = "(?![\\w.-])";

function denyWriteHomePattern(entry: string, home: string): RegExp {
  const pieces = (entry.startsWith("**/") ? entry.slice(3) : entry).split("*").map(escapeRegExp);
  const body = pieces.join("[^/\\s'\"]*");
  const prefix = entry.startsWith("**/") ? `${escapeRegExp(home)}(?:/[^/\\n'"]+)*?/` : `${escapeRegExp(home)}/`;
  return new RegExp(`${prefix}${body}${ENTRY_END}`);
}

/**
 * text 里提到的 SANDBOX_DENY_WRITE_HOME 条目（按清单的顺序，写法同 sandboxDenyWriteHomeLabels）。text 是一条路径、
 * 一条命令或它的输出；~/、$HOME、${HOME} 按 home 展开。Lead 用它判断被拒绝的写入是不是这些路径：你和子 agent 的沙箱
 * 都写不了它们，要在沙箱外写。
 */
export function deniedHomeWritesIn(text: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string[] {
  const root = resolve(home);
  const expanded = text
    .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, root)
    .replace(/(^|[\s'"=:(])~(?=\/)/g, `$1${root}`);
  return sandboxDenyWriteHome(platform).filter((entry) => denyWriteHomePattern(entry, root).test(expanded)).map(denyWriteHomeLabel);
}

// 数据目录里命令能写的：Lead 的临时目录和轻子 agent 的目录。别的（账本、配置、密钥、会话、备份）都不能写。
const DATA_DIR_WRITABLE: readonly string[] = ["lead-scratch", "light-tasks"];
export const DATA_DIR_ALWAYS_DENY_WRITE: readonly string[] = [
  "plc.db", "plc.db-wal", "plc.db-shm", "config.json", "cli-credential.json", "connections.key", "shell-pairing.key", "phone-access", "gateway-providers", "agent", "backups",
];

// 数据目录里不能写的：已经有的条目里除了 DATA_DIR_WRITABLE 的都算，再加上一定要挡的（还没建也挡）。
function dataDirDenyWrite(dataDir: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dataDir);
  } catch {
    entries = [];
  }
  const names = new Set([...entries, ...DATA_DIR_ALWAYS_DENY_WRITE].filter((name) => !DATA_DIR_WRITABLE.includes(name)));
  return [...names].map((name) => join(dataDir, name));
}

// 路径的真实位置（macOS 上 /var 是 /private/var 的链接，系统临时目录在它下面）：挡的路径和沙箱看到的路径要一致。
// 不存在时解析它所在的目录，再接上名字；通配的路径原样留着。
function realPath(path: string): string {
  if (path.includes("*")) return path;
  try {
    return realpathSync(path);
  } catch {
    try {
      return join(realpathSync(dirname(path)), basename(path));
    } catch {
      return path;
    }
  }
}

// 测试用：换掉占位挂载点的锁所在的目录（sandboxMountPointDir）。同一次测试里的进程要用同一个值。
export const SANDBOX_MOUNT_POINT_DIR_ENV = "PLC_SANDBOX_MOUNT_POINT_DIR";

/**
 * Linux：占位挂载点的锁和 plc 建过的占位的记录所在的目录（工单 #817，engine 的 sandbox/mount-points.ts）。
 * daemon 里的 Lead、pi 执行者和并发跑的测试文件都要用同一个，所以按账号在系统里登记的 home 定，不跟 HOME 和 TMPDIR 走：
 * 测试会换 HOME，每次执行有自己的 TMPDIR（工单 #809）。
 */
export function sandboxMountPointDir(env: Record<string, string | undefined> = process.env): string {
  const override = env[SANDBOX_MOUNT_POINT_DIR_ENV];
  if (override && isAbsolute(override)) return resolve(override);
  let home = homedir();
  try {
    home = userInfo().homedir || home;
  } catch {
    // 系统里没有这个账号（容器里随便给的 uid）：用 HOME。
  }
  return join(home, ".cache", "plc", "sandbox-mount-points");
}

// Linux：沙箱里的命令不能写占位挂载点的锁目录。能写的话，它可以换掉锁文件，让以后要删占位文件的操作以为没有沙箱在跑；
// 也能删掉占位的记录，让命令结束后的检查少看一个占位目录。先建好目录：不存在时 sandbox-runtime 会在它的位置建占位文件，
// 本进程之后就建不了这个目录。只在真的 Linux 上建（别的系统上测 Linux 的策略时不建）；建不了时照样挡住这个路径。
function sandboxMountPointDenyWrite(): string[] {
  const dir = sandboxMountPointDir();
  if (process.platform === "linux") {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // 建不了（例如上级是只读的）：挡住路径就够了。
    }
  }
  return [dir];
}

// PATH 里在 home 下面的目录：往里放一个同名的程序（例如假的 git），用户下次在沙箱外跑这个命令时它就执行了。
function homePathDirs(env: Record<string, string | undefined>, home: string): string[] {
  return (env.PATH ?? "").split(delimiter)
    .filter((dir) => isAbsolute(dir))
    .map((dir) => resolve(dir))
    .filter((dir) => dir !== home && within(dir, home));
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

// sandbox-runtime 自己挡的（见 SANDBOX_DENY_WRITE_HOME 的注释）：Lead 的 edit、write 不经过沙箱，按同一份挡。
const MANDATORY_DENY_NAMES: readonly string[] = [
  ".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".profile", ".gitconfig", ".gitmodules", ".ripgreprc", ".mcp.json",
];
const MANDATORY_DENY_DIRS: readonly string[] = [".vscode", ".idea", ".git/hooks", ".claude/commands", ".claude/agents"];

/**
 * edit、write 这类不经过沙箱的写入：按同一套边界判断能不能写。能写时为 null，否则是给 agent 看的一句话（不带句号）。
 * path 要是绝对路径。
 */
export function sandboxWriteBlocker(policy: SandboxPolicy, path: string): string | null {
  const target = realPath(resolve(path));
  if (!policy.allowWrite.some((root) => within(target, realPath(resolve(root))))) return `${target} 不在能写的范围里`;
  const denied = policy.denyWrite.find((root) => !root.includes("*") && within(target, resolve(root)));
  if (denied) return `${denied} 不能写：写进去的东西会在沙箱外执行，或者是凭证、plc 的账本和配置`;
  const parts = target.split("/");
  const name = parts.at(-1) ?? "";
  if (MANDATORY_DENY_NAMES.includes(name)) return `${name} 不能写：shell 和 git 的启动配置会在沙箱外执行`;
  if (/\/\.git\/config$/.test(target)) return "仓库的 .git/config 不能写：它能设会执行命令的选项";
  const dir = MANDATORY_DENY_DIRS.find((entry) => target.includes(`/${entry}/`));
  if (dir) return `${dir} 下面不能写：里面的东西会在沙箱外执行`;
  return null;
}

export type SandboxRole = "lead" | "executor" | "reviewer" | "agent_task";

export interface SandboxPolicyInput {
  role: SandboxRole;
  // 这次运行能写的目录（绝对路径）：worktree、检出、Lead 的临时目录。系统临时目录总是能写。
  writable: readonly string[];
  // 数据目录（缺省 ~/Library/Application Support/Bytezard Lead/）。不给时用缺省位置。
  dataDir?: string;
  env?: Record<string, string | undefined>;
  home?: string;
  // 按哪个系统定边界，缺省是这个进程所在的系统。测试用它固定系统。
  platform?: NodeJS.Platform;
}

export interface SandboxSecret {
  name: string;
  injectHosts: string[];
}

export interface SandboxPolicy {
  role: SandboxRole;
  allowWrite: string[];
  // 能写的范围里仍然不能写的（优先于 allowWrite）：git 的钩子和配置。
  denyWrite: string[];
  denyRead: string[];
  // 先放行的域名（见文件头：网络全开）。
  allowedDomains: string[];
  // 能在本机端口上监听、连本机端口：测试要起服务。Lead 不给：网关在本机端口上，本机网页能自动配对，
  // 沙箱里的命令连上去就能拿到用户的权限（gateway 的 isLoopbackPage）。Lead 要跑这类测试时派执行者。
  allowLocalBinding: boolean;
  // 能连的 Unix socket：执行者拿到 ssh-agent（SSH_AUTH_SOCK），能用用户的 SSH 身份推送，读不到私钥。
  allowUnixSockets: string[];
  // 沙箱里只看到占位值、发往绑定主机时换成真值的密钥；没绑定主机、沙箱里不给的密钥（见文件头）。
  maskedSecrets: SandboxSecret[];
  withheldSecrets: string[];
  // Linux：禁写路径里本来是目录的（绝对路径）。不存在时 plc 在包装之前建成空目录（ensureSandboxDirectories），
  // sandbox-runtime 就不会给它建空文件当占位：占位一直留着（工单 #817），留成空文件以后谁也建不了这个目录。
  denyDirectories?: string[];
  // plc 自己的进程在命令运行时也会写的目录（数据目录：config.json、账本）。命令结束后的写穿检查不看这里面的路径。
  hostWrittenDirs?: string[];
}

// 一个目录所在 git 仓库的目录（2026-10-28）：在隔离 worktree 里 git commit 要写 worktree 自己的 gitdir
// （<仓库>/.git/worktrees/<名字>：index、HEAD）和公共的 .git（对象、分支的 ref）。它们在 worktree 外面，不放开就提交不了。
// 但 hooks 和 config 不能写：沙箱里写一个钩子，用户下次在沙箱外跑 git 时它就会执行，等于逃出沙箱；config 能设
// core.hooksPath、core.fsmonitor 这类会执行命令的选项。不是 git 仓库时为 null。结果按目录缓存（git 的目录不会变）。
const gitDirsCache = new Map<string, { gitDir: string; commonDir: string } | null>();
const execFileAsync = promisify(execFile);
const GIT_DIRS_ARGS = ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"];

function parseGitDirs(stdout: string): { gitDir: string; commonDir: string } | null {
  const [gitDir, commonDir] = stdout.trim().split("\n");
  return gitDir && commonDir && isAbsolute(gitDir) && isAbsolute(commonDir) ? { gitDir, commonDir } : null;
}

/**
 * gitDirsOf 的异步版：在子进程里查好，写进同一份缓存。构建沙箱策略之前用（sandboxPolicyAsync），
 * 策略里的 gitDirsOf 就只读缓存，不在 daemon 的主线程上同步跑 git（2026-11-03）。
 */
export async function warmGitDirs(dirs: readonly string[]): Promise<void> {
  await Promise.all(dirs.filter((dir) => isAbsolute(dir)).map(async (dir) => {
    const key = resolve(dir);
    if (gitDirsCache.has(key)) return;
    let found: { gitDir: string; commonDir: string } | null = null;
    try {
      found = parseGitDirs((await execFileAsync("git", ["-C", key, ...GIT_DIRS_ARGS], { encoding: "utf8", timeout: 5_000 })).stdout);
    } catch {
      found = null;
    }
    if (!gitDirsCache.has(key)) gitDirsCache.set(key, found);
  }));
}

export function gitDirsOf(dir: string): { gitDir: string; commonDir: string } | null {
  const key = resolve(dir);
  if (gitDirsCache.has(key)) return gitDirsCache.get(key)!;
  let found: { gitDir: string; commonDir: string } | null = null;
  try {
    found = parseGitDirs(execFileSync("git", ["-C", key, ...GIT_DIRS_ARGS], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5_000,
    }));
  } catch {
    found = null;
  }
  gitDirsCache.set(key, found);
  return found;
}

function gitWriteRules(writable: readonly string[]): { allow: string[]; deny: string[] } {
  const allow = new Set<string>();
  const deny = new Set<string>();
  for (const dir of writable) {
    const dirs = gitDirsOf(dir);
    if (!dirs) continue;
    allow.add(dirs.gitDir);
    allow.add(dirs.commonDir);
    deny.add(join(dirs.commonDir, "hooks"));
    deny.add(join(dirs.commonDir, "config"));
    deny.add(join(dirs.gitDir, "config.worktree"));
  }
  return { allow: [...allow], deny: [...deny] };
}

// Linux 上 home 里各个仓库的 .git/hooks 和 .git/config（2026-12-18，工单 #789）。
// macOS 的沙箱（sandbox-exec）认 **\/.git/hooks 这样的通配，home 下任何仓库都挡住。Linux 的沙箱是 bubblewrap，只认具体路径：
// sandbox-runtime 在 Linux 上直接丢掉写路径里的通配（它的 stripWriteGlobs），自己只在命令的工作目录往下 3 层里找。
// 不补的话，沙箱里的命令能往 home 下别的仓库写钩子，用户下次在沙箱外跑 git 时它就执行了，等于逃出沙箱。
// 所以 Linux 上先找出 home 下的仓库（有 .git 目录的目录），每个仓库的 .git/hooks 和 .git/config 写成具体路径。
// 找的范围有上限（LINUX_REPO_SCAN_*）：更深的、扫描以后才建的仓库挡不住，这一点写进了 README 的 Linux 一节。
// 结果按 home 缓存 LINUX_REPO_SCAN_TTL_MS，过期以后 sandboxPolicyAsync 在后台重扫。
export const LINUX_REPO_SCAN_MAX_DEPTH = 6;
export const LINUX_REPO_SCAN_MAX_DIRS = 50_000;
export const LINUX_REPO_SCAN_TTL_MS = 5 * 60_000;
// 不往里找的目录：包管理器的缓存和依赖目录，里面没有用户会在沙箱外跑 git 的仓库，而且很大。
const REPO_SCAN_SKIP: ReadonlySet<string> = new Set([
  "node_modules", ".cache", ".npm", ".pnpm-store", ".yarn", ".cargo", ".rustup", ".gradle", ".m2", ".nvm", ".pyenv",
  ".venv", "venv", "__pycache__", ".tox", ".mypy_cache", "go", ".local/share/Trash", ".local/share/containers",
  ".local/share/flatpak", ".var", "snap", ".steam",
]);
const repoScanCache = new Map<string, { repos: string[]; scannedAt: number }>();

function skipRepoScan(home: string, dir: string, name: string): boolean {
  if (name === ".git") return true;
  if (REPO_SCAN_SKIP.has(name)) return true;
  const rel = relative(home, join(dir, name));
  return REPO_SCAN_SKIP.has(rel);
}

/** home 下有 .git 目录的目录（同步，有上限）。不跟软链接。 */
export function scanHomeGitRepos(home: string): string[] {
  const root = resolve(home);
  const repos: string[] = [];
  let visited = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length && visited < LINUX_REPO_SCAN_MAX_DIRS) {
    const { dir, depth } = queue.shift()!;
    visited += 1;
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git") repos.push(dir);
      else if (depth < LINUX_REPO_SCAN_MAX_DEPTH && !skipRepoScan(root, dir, entry.name)) queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
    }
  }
  return repos.sort();
}

// 用 find 扫的时限：超时就用已经找到的（和目录数的上限一样，扫不全的部分挡不住，见上）。
export const LINUX_REPO_SCAN_TIMEOUT_MS = 20_000;
const REPO_SCAN_SKIP_PATHS = [...REPO_SCAN_SKIP].filter((entry) => entry.includes("/"));
const REPO_SCAN_SKIP_NAMES = [...REPO_SCAN_SKIP].filter((entry) => !entry.includes("/"));

/**
 * find 的参数：和 scanHomeGitRepos 找同样的仓库。不跟软链接，跳过 REPO_SCAN_SKIP，找到 .git 目录就打印、不往里走。
 * 仓库最深在 LINUX_REPO_SCAN_MAX_DEPTH 层，它的 .git 在下一层。
 */
export function homeGitRepoFindArgs(root: string): string[] {
  const skipNames = REPO_SCAN_SKIP_NAMES.flatMap((name, index) => [...(index ? ["-o"] : []), "-name", name]);
  const skipPaths = REPO_SCAN_SKIP_PATHS.flatMap((path) => ["-o", "-path", join(root, path)]);
  return [
    root, "-mindepth", "1", "-maxdepth", String(LINUX_REPO_SCAN_MAX_DEPTH + 1),
    "-type", "d", "-name", ".git", "-print", "-prune",
    "-o", "-type", "d", "(", ...skipNames, ...skipPaths, ")", "-prune",
  ];
}

/** find 打印的 .git 目录换成仓库目录，排好序。 */
export function reposFromFindOutput(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.endsWith("/.git")).map((line) => dirname(line)).sort();
}

/**
 * scanHomeGitRepos 的异步版：daemon 构建沙箱策略以前扫好。扫描在子进程里跑（find），不占 daemon 的主线程和 libuv 线程池。
 * 没有 find 时退回到进程内的异步遍历。
 */
export async function warmHomeGitRepos(home: string, now: number = Date.now()): Promise<void> {
  const root = resolve(home);
  const cached = repoScanCache.get(root);
  if (cached && now - cached.scannedAt < LINUX_REPO_SCAN_TTL_MS) return;
  const found = await findHomeGitRepos(root);
  repoScanCache.set(root, { repos: found ?? await walkHomeGitRepos(root), scannedAt: now });
}

/** 用 find 找 home 下的仓库。find 起不来时返回 null；没扫完（超时、有读不了的目录）时返回已经找到的。 */
async function findHomeGitRepos(root: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync("find", homeGitRepoFindArgs(root), {
      timeout: LINUX_REPO_SCAN_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8",
    });
    return reposFromFindOutput(stdout);
  } catch (error) {
    const failed = error as NodeJS.ErrnoException & { stdout?: string };
    if (failed.code === "ENOENT") return null;
    // find 遇到读不了的目录时退出码是 1，超时时被杀掉：两种情况都用它已经打印的。
    return reposFromFindOutput(failed.stdout ?? "");
  }
}

/** 进程内的异步遍历（没有 find 时）。和 scanHomeGitRepos 一样的范围和上限。 */
async function walkHomeGitRepos(root: string): Promise<string[]> {
  const { readdir } = await import("node:fs/promises");
  const repos: string[] = [];
  let visited = 0;
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (queue.length && visited < LINUX_REPO_SCAN_MAX_DIRS) {
    const { dir, depth } = queue.shift()!;
    visited += 1;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git") repos.push(dir);
      else if (depth < LINUX_REPO_SCAN_MAX_DEPTH && !skipRepoScan(root, dir, entry.name)) queue.push({ dir: join(dir, entry.name), depth: depth + 1 });
    }
  }
  return repos.sort();
}

/** 缓存里 home 下的仓库；没扫过时同步扫一次。 */
function homeGitRepos(home: string): string[] {
  const root = resolve(home);
  const cached = repoScanCache.get(root);
  if (cached) return cached.repos;
  const repos = scanHomeGitRepos(root);
  repoScanCache.set(root, { repos, scannedAt: Date.now() });
  return repos;
}

/** 测试用：清掉仓库扫描的缓存。 */
export function resetHomeGitRepoCacheForTests(): void {
  repoScanCache.clear();
}

/** Linux 上挡写的具体路径：home 下每个仓库的 .git/hooks 和 .git/config（见上）。 */
export function linuxRepoDenyWrite(home: string): string[] {
  return homeGitRepos(home).flatMap((repo) => [join(repo, ".git", "hooks"), join(repo, ".git", "config")]);
}

/** 先放行的域名：缺省的，加上用户在 PLC_SANDBOX_EXTRA_DOMAINS 里补的。 */
export function sandboxAllowedDomains(env: Record<string, string | undefined> = process.env): string[] {
  const extra = (env[SANDBOX_EXTRA_DOMAINS_ENV] ?? "").split(",").map((domain) => domain.trim()).filter(Boolean);
  return [...new Set([...SANDBOX_DEFAULT_DOMAINS, ...extra])];
}

// 主机的写法：域名，或者 *. 开头、后面至少两段的通配（不收 * 和 *.com：那等于发给谁都行）。
const HOST_PATTERN = /^(\*\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function validHost(host: string): boolean {
  if (!HOST_PATTERN.test(host)) return false;
  return !host.startsWith("*.") || host.slice(2).includes(".");
}

/** 用户在 PLC_SANDBOX_SECRET_HOSTS 里写的绑定。写错的主机丢掉（不猜）；一个名字写了几次，用最后一次。 */
export function parseSecretHosts(value: string | undefined): Map<string, string[]> {
  const bound = new Map<string, string[]>();
  for (const entry of (value ?? "").split(";")) {
    const at = entry.indexOf("=");
    if (at <= 0) continue;
    const name = entry.slice(0, at).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
    const hosts = entry.slice(at + 1).split(",").map((host) => host.trim().toLowerCase()).filter(validHost);
    if (hosts.length) bound.set(name, [...new Set(hosts)]);
  }
  return bound;
}

// 名字像密钥、其实不是的变量（protocol 的 isSecretEnvName 按名字判断，宁可多认）：当前目录，和 ssh-agent 这类 socket 的路径。
// 去掉 SSH_AUTH_SOCK 就用不了 ssh-agent（2026-10-28 用 Claude Code 实测发现它们进了 deny）。
function notActuallySecret(name: string): boolean {
  return name === "PWD" || name === "OLDPWD" || /_SOCK(ET)?$/.test(name);
}

/** 这个环境变量是不是要按密钥处理（打码或者不给）。 */
export function isSandboxSecretName(name: string): boolean {
  if (name === SANDBOX_SECRET_HOSTS_ENV || notActuallySecret(name)) return false;
  return KNOWN_SECRET_ENV_NAMES.includes(name) || isSecretEnvName(name);
}

/**
 * 环境里的密钥怎样进沙箱：名字像密钥的变量（protocol 的 isSecretEnvName）和已知的密钥变量，有绑定主机的打码
 * （masked），没有的不给（withheld）。只看名字，不看值。
 */
export function sandboxSecrets(env: Record<string, string | undefined>): { masked: SandboxSecret[]; withheld: string[] } {
  const bound = parseSecretHosts(env[SANDBOX_SECRET_HOSTS_ENV]);
  const masked: SandboxSecret[] = [];
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    // 绑定本身是配置，不是密钥（名字里有 SECRET），见 isSandboxSecretName。
    if (!value || !isSandboxSecretName(name)) continue;
    const hosts = bound.get(name) ?? SANDBOX_SECRET_HOSTS[name];
    if (hosts?.length) masked.push({ name, injectHosts: [...hosts] });
    else withheld.push(name);
  }
  return {
    masked: masked.sort((a, b) => a.name.localeCompare(b.name)),
    withheld: withheld.sort(),
  };
}

/** 系统的临时目录：测试和构建都往这里写。macOS 上 /tmp 是 /private/tmp 的链接，两个都给。 */
export function sandboxTempDirs(): string[] {
  return [...new Set([tmpdir(), "/tmp", "/private/tmp"])];
}

export function sandboxPolicy(input: SandboxPolicyInput): SandboxPolicy {
  const home = input.home ?? homedir();
  const platform = input.platform ?? process.platform;
  const linux = platform === "linux";
  const dataDir = input.dataDir ?? installedDataDir(home);
  const env = input.env ?? process.env;
  // 能写整个 home（见文件头），加上 home 以外的这次运行的目录（例如别的盘上的仓库）。
  const writable = input.writable.filter((path) => isAbsolute(path)).map((path) => resolve(path));
  const git = gitWriteRules(writable);
  // 只读的子 agent（agent_task，Slack 来的活）不拿密钥：它读的是外部的话（spec D8）。
  const found = sandboxSecrets(env);
  const secrets = input.role === "agent_task"
    ? { masked: [], withheld: [...found.masked.map((secret) => secret.name), ...found.withheld].sort() }
    : found;
  const sshAgent = env.SSH_AUTH_SOCK;
  return {
    role: input.role,
    // 每次执行自己的临时目录（run-temp.ts，工单 #809）在 /tmp 下，sandboxTempDirs 已经放行；这里写明它的上级，
    // 测试或别的系统换了位置时也能写。
    allowWrite: [...new Set([resolve(home), ...writable, ...git.allow, ...sandboxTempDirs(), runTempRoot(dataDir, env)])],
    // Linux 的沙箱不认写路径的通配（见 linuxRepoDenyWrite）：通配的条目去掉，换成 home 下各个仓库的具体路径。
    denyWrite: [...new Set([
      ...git.deny,
      ...sandboxDenyWriteHome(platform)
        .filter((path) => !linux || (!path.includes("*") && !SANDBOX_DENY_WRITE_HOME_MACOS_ONLY.includes(path)))
        .map((path) => join(home, path)),
      ...(linux ? linuxRepoDenyWrite(home) : []),
      ...dataDirDenyWrite(dataDir),
      ...homePathDirs(env, resolve(home)),
      ...(linux ? sandboxMountPointDenyWrite() : []),
    ].map(realPath))],
    denyRead: [
      ...sandboxDenyReadHome(platform).map((path) => join(home, path)),
      ...DATA_DIR_DENY_READ.map((path) => join(dataDir, path)),
    ].map(realPath),
    allowedDomains: sandboxAllowedDomains(env),
    allowLocalBinding: input.role !== "lead",
    allowUnixSockets: input.role === "executor" && sshAgent && isAbsolute(sshAgent) ? [sshAgent] : [],
    maskedSecrets: secrets.masked,
    withheldSecrets: secrets.withheld,
    ...(linux ? {
      denyDirectories: [
        ...SANDBOX_DENY_WRITE_HOME_DIRECTORIES.map((path) => join(home, path)),
        ...DATA_DIR_DENY_WRITE_DIRECTORIES.map((name) => join(dataDir, name)),
      ].map(realPath),
      hostWrittenDirs: [realPath(dataDir)],
    } : {}),
  };
}

/**
 * 沙箱里命令的环境变量：去掉名字像密钥的变量（*_TOKEN、*_KEY、*SECRET* 这类，见 protocol 的 isSecretEnvName）和
 * 已知的密钥变量。只按名字去掉，不看值：宁可多去一个，也不让密钥进命令的输出。打码的密钥由 sandbox-runtime 在
 * 包装后的命令里设成占位值（它的 credentials.envVars），所以这里去掉真值不影响它们能用。
 * 包管理器的缓存指到临时目录：home 下面的缓存目录不在能写的范围里。
 */
export function sandboxEnv(env: Record<string, string | undefined>): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (isSandboxSecretName(name)) continue;
    kept[name] = value;
  }
  return { ...kept, ...sandboxCacheEnv(), ...sandboxTrustEnv(kept) };
}

/**
 * 包管理器和构建工具的缓存。2026-10-28 起沙箱能写整个 home，缓存回到用户终端里的位置（~/.npm、~/Library/Caches 这类），
 * 不再改指到临时目录；会在沙箱外执行的缓存（ShipIt 更新包、pre-commit 的环境）由 SANDBOX_DENY_WRITE_HOME 挡。
 * 函数留着：runtime 的 claude.ts 把它加进 Claude Code 的环境，以后要改指某个缓存时只改这里。
 */
export function sandboxCacheEnv(): Record<string, string> {
  return {};
}

// 打码要 TLS 终止（代理在 TLS 里换值），而 sandbox-runtime 一开就终止所有主机。macOS 上 Go 写的工具（gh、terraform）
// 不信任沙箱的临时 CA，被终止的主机都连不上（2026-10-28 实测：x509: certificate signed by unknown authority）。
// 所以这些主机不终止，除非某个密钥绑定了它（那时 gh 这类工具用不了那个密钥，见 sandboxToolNote）。
const TLS_PASSTHROUGH_DOMAINS: readonly string[] = [
  ...GITHUB_HOSTS, "proxy.golang.org", "sum.golang.org", "registry.terraform.io", "releases.hashicorp.com",
];

// 两个主机写法有没有交集：相同，或者一个是另一个的通配。
function hostsOverlap(a: string, b: string): boolean {
  const covers = (pattern: string, host: string) => pattern.startsWith("*.")
    && (host.endsWith(pattern.slice(1)) || host === pattern.slice(2));
  return a === b || covers(a, b) || covers(b, a);
}

function tlsTerminateConfig(policy: SandboxPolicy): { excludeDomains: string[] } | null {
  if (!policy.maskedSecrets.length) return null;
  const injected = policy.maskedSecrets.flatMap((secret) => secret.injectHosts);
  return { excludeDomains: TLS_PASSTHROUGH_DOMAINS.filter((domain) => !injected.some((host) => hostsOverlap(domain, host))) };
}

// 沙箱里的根证书（2026-10-28）。macOS 自带的 curl 先用 /etc/ssl/cert.pem 验证，验不过时再去系统钥匙串里找根证书；
// 沙箱挡住了后面这一步，所以 example.com 这类证书链在 cert.pem 里不全的站点，沙箱里的 curl 报 60（证书校验失败），
// 沙箱外同一条命令是通的（2026-10-28 实测）。从系统钥匙串导出一份完整的根证书（系统自带的根，加上装进 System
// 钥匙串的，例如公司的根），用环境变量指给 curl、Python、git、Node。每个进程导出一次，放在系统临时目录。
const TRUST_KEYCHAINS = ["/System/Library/Keychains/SystemRootCertificates.keychain", "/Library/Keychains/System.keychain"];
let trustBundle: string | null | undefined;

/**
 * sandboxTrustBundle 的异步版：daemon 启动后在后台导出一次，之后 sandboxTrustBundle 只读结果（2026-11-03 以前
 * 第一次用到时在 daemon 的主线程上同步跑 security，最多 10 秒）。
 */
export async function warmSandboxTrustBundle(): Promise<void> {
  if (trustBundle !== undefined) return;
  if (process.platform !== "darwin") {
    trustBundle = null;
    return;
  }
  let path: string | null = null;
  try {
    const { stdout: pem } = await execFileAsync("security", ["find-certificate", "-a", "-p", ...TRUST_KEYCHAINS.filter((file) => existsSync(file))], {
      encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
    });
    if (pem.includes("BEGIN CERTIFICATE")) {
      const target = join(tmpdir(), "plc-sandbox-ca.pem");
      const current = await readFile(target, "utf8").catch(() => null);
      if (current !== pem) await writeFile(target, pem, { mode: 0o644 });
      path = target;
    }
  } catch {
    path = null;
  }
  // 同步的那条路可能已经先导出了：用它的结果。
  if (trustBundle === undefined) trustBundle = path;
}

/** 构建沙箱策略之前先异步备好它要的 git 目录和根证书，再构建（sandboxPolicy 读的都是缓存）。 */
export async function sandboxPolicyAsync(input: SandboxPolicyInput): Promise<SandboxPolicy> {
  const linux = (input.platform ?? process.platform) === "linux";
  await Promise.all([
    warmGitDirs(input.writable), warmSandboxTrustBundle(), ...(linux ? [warmHomeGitRepos(input.home ?? homedir())] : []),
  ]);
  return sandboxPolicy(input);
}

/** 系统根证书的 PEM 文件。不是 macOS、或者导不出来时为 null。 */
export function sandboxTrustBundle(): string | null {
  if (trustBundle !== undefined) return trustBundle;
  trustBundle = null;
  if (process.platform !== "darwin") return trustBundle;
  try {
    const pem = execFileSync("security", ["find-certificate", "-a", "-p", ...TRUST_KEYCHAINS.filter((path) => existsSync(path))], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
    });
    if (!pem.includes("BEGIN CERTIFICATE")) return trustBundle;
    const path = join(tmpdir(), "plc-sandbox-ca.pem");
    const current = existsSync(path) ? readFileSync(path, "utf8") : null;
    if (current !== pem) writeFileSync(path, pem, { mode: 0o644 });
    trustBundle = path;
  } catch {
    trustBundle = null;
  }
  return trustBundle;
}

/**
 * 指向系统根证书的环境变量。env 里已经设了的不改（用户自己指定的证书优先）。
 * 打开 TLS 终止时，sandbox-runtime 在包装后的命令里设它自己的（含代理的证书），会盖过这里的。
 */
export function sandboxTrustEnv(env: Record<string, string | undefined>): Record<string, string> {
  const bundle = sandboxTrustBundle();
  if (!bundle) return {};
  const trust: Record<string, string> = {};
  for (const name of ["SSL_CERT_FILE", "CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "GIT_SSL_CAINFO", "NODE_EXTRA_CA_CERTS"]) {
    if (!env[name]) trust[name] = bundle;
  }
  return trust;
}

/** sandbox-runtime 和 Claude Code 共用的 credentials.envVars：打码的写主机，不给的写 deny。 */
function credentialEnvVars(policy: SandboxPolicy): Array<Record<string, unknown>> {
  return [
    ...policy.maskedSecrets.map((secret) => ({ name: secret.name, mode: "mask", injectHosts: secret.injectHosts })),
    ...policy.withheldSecrets.map((name) => ({ name, mode: "deny" })),
  ];
}

/**
 * Claude Code 的设置（--settings）：开它自带的沙箱，沙箱里的 Bash 不用审批（autoAllowBashIfSandboxed），不许绕开沙箱
 * （allowUnsandboxedCommands=false）。键名按 Claude Code 2.1.311 核实（2026-10-28 在本机用 -p 试过）：
 *   - 写范围外的路径被拦。
 *   - 不在 allowedDomains 里的域名，auto 模式由 Claude Code 自己判断放行，不用人批。
 *   - credentials.envVars 打码的变量，沙箱里 echo 出来是占位值，发往 injectHosts 的请求里是真值。打码要
 *     network.tlsTerminate（代理在 TLS 里换值），所以只在有打码的密钥时打开，并且不终止 Go 工具常连的主机
 *     （tlsTerminateConfig）。
 *   - enableWeakerNetworkIsolation：gh 这类 Go 写的工具在 macOS 上要用 trustd 验证证书。它多出来的外传通道
 *     在网络全开时没有意义。
 */
export function claudeSandboxSettings(policy: SandboxPolicy): Record<string, unknown> {
  const envVars = credentialEnvVars(policy);
  const tls = tlsTerminateConfig(policy);
  return {
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      enableWeakerNetworkIsolation: true,
      network: {
        allowedDomains: policy.allowedDomains,
        allowLocalBinding: policy.allowLocalBinding,
        ...(policy.allowUnixSockets.length ? { allowUnixSockets: policy.allowUnixSockets } : {}),
        ...(tls ? { tlsTerminate: tls } : {}),
      },
      filesystem: { allowWrite: policy.allowWrite, denyWrite: policy.denyWrite, denyRead: policy.denyRead },
      ...(envVars.length ? { credentials: { envVars } } : {}),
    },
  };
}

/** @anthropic-ai/sandbox-runtime 的配置（SandboxRuntimeConfig 的形状，这里不依赖那个包）。 */
export function sandboxRuntimeConfig(policy: SandboxPolicy): {
  network: {
    allowedDomains: string[];
    deniedDomains: string[];
    allowLocalBinding: boolean;
    allowUnixSockets?: string[];
    tlsTerminate?: { excludeDomains: string[] };
  };
  filesystem: { denyRead: string[]; allowWrite: string[]; denyWrite: string[] };
  credentials?: { envVars: Array<Record<string, unknown>> };
  enableWeakerNetworkIsolation: boolean;
} {
  const envVars = credentialEnvVars(policy);
  const tls = tlsTerminateConfig(policy);
  return {
    network: {
      allowedDomains: policy.allowedDomains,
      deniedDomains: [],
      allowLocalBinding: policy.allowLocalBinding,
      ...(policy.allowUnixSockets.length ? { allowUnixSockets: policy.allowUnixSockets } : {}),
      ...(tls ? { tlsTerminate: tls } : {}),
    },
    filesystem: { denyRead: policy.denyRead, allowWrite: policy.allowWrite, denyWrite: policy.denyWrite },
    ...(envVars.length ? { credentials: { envVars } } : {}),
    enableWeakerNetworkIsolation: true,
  };
}

/**
 * 给 agent 看的沙箱说明（bash 工具的描述、Lead 的环境说明）：能做什么，密钥怎么用。只写名字和主机，不写值。
 * writableNote 是能写的地方的一句话（例如「工作目录（/x）」）。
 */
export function sandboxToolNote(policy: SandboxPolicy, writableNote: string): string {
  const lines = [
    `命令在沙箱里跑，像在用户的终端里：能写${writableNote}和系统临时目录。各个 CLI 自己的登录、配置能读能写，`
      + "所以能替用户登录 CLI（设备码登录时盯着进程的输出，用户授权完就继续，不用等他回话）。读不到私钥和 plc 自己的密钥；"
      + "登录文件里的值不要贴进对话。网络全开，任何域名都能连"
      + (policy.allowLocalBinding ? "，也能起本机服务、连本机端口。" : "；连不了本机端口（要起本机服务跑测试，派执行者）。"),
  ];
  if (policy.maskedSecrets.length) {
    lines.push("环境变量里的密钥是占位值：命令发往它绑定的主机时，沙箱的代理换成真值。所以直接用 $名字 调工具就行，"
      + "echo 出来只是占位值。绑定："
      + policy.maskedSecrets.map((secret) => `${secret.name} → ${secret.injectHosts.join("、")}`).join("；") + "。"
      + "gh 这类 Go 写的工具在 macOS 上不认沙箱代理的证书，用不了打码的密钥（连那些主机会报证书错误）：换 curl、"
      + "Python、Node，或者用连接工具。");
  }
  if (policy.withheldSecrets.length) {
    lines.push(`没绑定主机、沙箱里没有的密钥：${policy.withheldSecrets.join("、")}。要用时请用户在 config.json 的 env 段里`
      + `写 ${SANDBOX_SECRET_HOSTS_ENV}（例如 名字=api.example.com），这是用户的设置。`);
  }
  if (policy.allowUnixSockets.length) lines.push("能用用户的 ssh-agent：git 经 SSH 推送自己的分支不用审批（读不到私钥）。");
  return lines.join("\n");
}

// Linux 上沙箱要的命令（2026-12-18，工单 #789）。sandbox-runtime 和 Claude Code 在 Linux 上都用 bubblewrap 隔离、socat 把
// 代理接进隔离的网络、ripgrep 找要挡的路径。少一个就没有沙箱：命令不跑，原因写明（不退回没有沙箱的执行）。
// which：sandbox-runtime 用系统的 which 命令找 bwrap、socat 和 rg（它的 utils/which.js）。没有 which 时它把三个都当成没装，
// 沙箱不跑。archlinux 的基础镜像和精简安装没有 which（2026-12-21 CI）；Debian、Ubuntu 的 debianutils 是必装包，总有。
// aptPackage：apt 上包名不同时写它。
export const LINUX_SANDBOX_COMMANDS: ReadonlyArray<{ command: string; packageName: string; aptPackage?: string }> = [
  { command: "bwrap", packageName: "bubblewrap" },
  { command: "socat", packageName: "socat" },
  { command: "rg", packageName: "ripgrep" },
  { command: "which", packageName: "which", aptPackage: "debianutils" },
];

/** PATH 里能执行的 command 的路径，找不到时为 null。不起进程。 */
export function findOnPath(command: string, env: Record<string, string | undefined> = process.env): string | null {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, command);
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch {
      // 看下一个目录。
    }
  }
  return null;
}

/**
 * 这台机器上沙箱缺的东西。能用时为 null；不能用时是一句给人和 agent 看的话，写明缺什么、怎么装。
 * macOS 用系统自带的 sandbox-exec，这里不查。只按系统判断，装法里列出常见的两种包管理器。
 */
export function sandboxDependencyProblem(
  platform: NodeJS.Platform = process.platform,
  find: (command: string) => string | null = (command) => findOnPath(command),
): string | null {
  if (platform !== "linux") return null;
  const missing = LINUX_SANDBOX_COMMANDS.filter((entry) => find(entry.command) === null);
  if (!missing.length) return null;
  const packages = missing.map((entry) => entry.packageName).join(" ");
  const aptPackages = missing.map((entry) => entry.aptPackage ?? entry.packageName).join(" ");
  return `Linux 上的沙箱缺 ${missing.map((entry) => `${entry.command}（${entry.packageName}）`).join("、")}，命令不会在沙箱外跑。`
    + `装上它们再重试：Debian、Ubuntu 用 sudo apt-get install -y ${aptPackages}；Arch 系用 sudo pacman -S --needed ${packages}；`
    + "或者重新运行安装脚本 install.sh";
}
