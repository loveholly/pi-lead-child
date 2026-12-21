// 在沙箱里跑 bash（lead-tools-and-routing spec D2）。pi 的 bash 工具换成这里的执行函数：命令经
// @anthropic-ai/sandbox-runtime 包一层（macOS 是 sandbox-exec，Linux 是 bubblewrap，网络走它在本进程里起的代理），
// 写的范围、不能读的路径、先放行的域名和打码的密钥都按 core 的 sandboxPolicy。Lead（daemon 进程里）和 pi 子进程
// （engine 的 extension/sandbox.ts）都用它。
// 网络全开（2026-10-28 用户）：不在先放行清单里的域名，ask 回调一律放行。仍然走沙箱的代理：打码的密钥要在代理里
// 换成真值（sandbox-runtime 的 credentials.envVars），回环和云的元数据地址照旧被代理拦下。
//
// 沙箱起不来时不退回到没有沙箱的 bash：命令直接失败，结果写明原因（spec D11：这是能力缺口，Lead 换一条路）。
// 2026-10-28 在本机核实：按调用传入的 filesystem 覆盖初始化时的写范围；代理的设置写在包装后的命令里，
// 所以环境变量可以自己过滤；子进程必须异步起（同步起会卡住同一个进程里的代理）。
//
// 起不了进程时（工单 #270）：sandbox-runtime 0.0.81 找 shell 时起 `which`，起不来（EAGAIN、EMFILE）或者超时都报成
// 「Shell 'bash' not found in PATH」。现在 shell 显式传 /bin/bash；仓库的 patches/ 让它遇到能执行的绝对路径时不起
// `which`，`which` 起不来时报真实的 errno。这里再兜一层：报错像是找不到 shell、或者带着起进程失败的 errno 时，
// 起一次 /usr/bin/true 探真实原因，写进报错，并记一条故障（health.ts），get_runtime_health 读得到。
//
// Linux 上的占位挂载点（工单 #817）：几个进程同时起沙箱时，一个进程删掉占位文件，会让别的进程的 bubblewrap 建不成沙箱，
// 或者让正在跑的命令的禁写规则悄悄脱落。现在 plc 不删任何占位文件，建了就一直留着，机制见 mount-points.ts。
// 别的程序（Claude Code 执行者自带的 sandbox-runtime 这类）在 plc 的占位出现之前自己建、又自己删时，仍可能撞上，
// 所以 #816 的重跑留着兜底，日志里写明是哪个路径。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import type { BashOperations } from "@earendil-works/pi-coding-agent";
import {
  ensureSandboxDirectories, findOnPath, sandboxDependencyProblem, sandboxEnv, sandboxMountPointDir, sandboxRuntimeConfig,
  type SandboxPolicy,
} from "@pi-lead-child/core";
import { isSpawnFailureErrno, markSandboxSpawnHealthy, recordSandboxSpawnFailure } from "./health.js";
import {
  acquireMountPointLease, brokenMountPoints, placeholderFor, realPathOf, watchedPlaceholders,
} from "./mount-points.js";

type SandboxManagerModule = typeof import("@anthropic-ai/sandbox-runtime");
type LinuxSandboxUtils = typeof import("@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js");
type SandboxUtils = typeof import("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js");

let manager: SandboxManagerModule["SandboxManager"] | null = null;
// Linux：占位挂载点的锁目录，从 sandbox-runtime 接手占位挂载点的函数（补丁加的 takeBwrapMountPoints），
// 和 sandbox-runtime 在工作目录里一定挡的路径（.gitconfig、.bashrc 这类；directories 是其中本来是目录的）。别的系统上为 null。
let mountPoints: {
  dir: string; take: () => string[]; mandatory: (cwd: string) => string[]; directories: (cwd: string) => string[];
} | null = null;
// 一个进程只初始化一次（SandboxManager 是单例，网络代理也只起一次）。结果是 null（可以用）或者不能用的原因。
let ready: Promise<string | null> | null = null;

// 不在先放行清单里的域名：放行（见文件头）。
const allowEveryHost = async (): Promise<boolean> => true;

/** 初始化沙箱。网络、打码的密钥在这里定，每次调用的写范围另传。返回 null 表示可以用，否则是不能用的原因。 */
export function initSandbox(policy: SandboxPolicy): Promise<string | null> {
  if (ready) return ready;
  ready = (async () => {
    try {
      const module = await import("@anthropic-ai/sandbox-runtime") as SandboxManagerModule;
      const candidate = module.SandboxManager;
      if (!candidate.isSupportedPlatform()) return `这个系统（${process.platform}）不支持沙箱`;
      // Linux：先查 bubblewrap、socat、ripgrep，再试 bubblewrap 能不能建隔离（工单 #789）。不能用时写明原因和装法，
      // 不起没有沙箱的命令。sandbox-runtime 自己也查依赖，但它的报错是英文的一串名字，不说怎么装。
      // 只在真的 sandbox-runtime 上查（它有 checkDependencies）：测试里换成假的沙箱时不查。
      if (process.platform === "linux" && typeof candidate.checkDependencies === "function") {
        const missing = sandboxDependencyProblem();
        if (missing) return missing;
        const userns = probeBubblewrap();
        if (userns) return userns;
        // sandbox-runtime 在没有 seccomp 时只警告，Unix socket 就不挡了：沙箱里的命令能连上 daemon 的 plc.sock。
        // macOS 上 Unix socket 只放行清单里的。挡不住就不跑（工单 #789：挡不了的显式报错，不悄悄放开）。
        const blocking = linuxSandboxBlockers(candidate.checkDependencies());
        if (blocking) return blocking;
      }
      if (process.platform === "linux") {
        // 和 SandboxManager 用的是同一个模块实例（同一个文件），记下的占位挂载点是同一份。
        const utils = await import("@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js") as Partial<LinuxSandboxUtils>;
        if (typeof utils.takeBwrapMountPoints !== "function") {
          return "沙箱起不来：sandbox-runtime 没打仓库 patches/ 里的补丁（缺 takeBwrapMountPoints），占位挂载点没法跨进程协调。"
            + "命令不会在沙箱外跑。在仓库根目录运行 npx patch-package 再重启";
        }
        const shared = await import("@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js") as Partial<SandboxUtils>;
        mountPoints = {
          dir: sandboxMountPointDir(), take: utils.takeBwrapMountPoints,
          mandatory: (cwd) => cwdMandatoryDenyPaths(cwd, shared),
          directories: (cwd) => (shared.getDangerousDirectories?.() ?? []).map((name) => resolve(cwd, name)),
        };
      }
      await candidate.initialize(sandboxRuntimeConfig(policy) as Parameters<typeof candidate.initialize>[0], allowEveryHost);
      manager = candidate;
      return null;
    } catch (error) {
      return `沙箱起不来：${error instanceof Error ? error.message : String(error)}`;
    }
  })();
  return ready;
}

/**
 * Linux：bubblewrap 能不能建隔离（用户命名空间）。能时为 null，不能时是写明原因和改法的一句话。
 * Ubuntu 23.10 起 AppArmor 默认限制没有特权的用户命名空间，bwrap 会报「setting up uid map: Permission denied」这类错。
 * 只在初始化时跑一次。macOS 上不跑。
 */
export function probeBubblewrap(
  platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[]) => { status: number | null; stderr: string; error?: Error } = (file, args) => {
    const result = spawnSync(file, args, { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "ignore", "pipe"] });
    return { status: result.status, stderr: result.stderr ?? "", ...(result.error ? { error: result.error } : {}) };
  },
): string | null {
  if (platform !== "linux") return null;
  const bwrap = findOnPath("bwrap") ?? "bwrap";
  const result = run(bwrap, ["--ro-bind", "/", "/", "--dev", "/dev", "--unshare-user", "--unshare-net", "--", "/bin/true"]);
  if (!result.error && result.status === 0) return null;
  const detail = (result.error?.message ?? result.stderr).trim().split(/\r?\n/)[0] ?? "";
  return `沙箱起不来：bubblewrap 建不了隔离（${detail || `退出码 ${result.status}`}）。命令不会在沙箱外跑。`
    + "多半是系统不让普通用户建用户命名空间：Ubuntu 23.10 及以后的 AppArmor 默认这样限制。"
    + "改法（要管理员权限）：sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0，"
    + "长期生效写进 /etc/sysctl.d/；或者给 bwrap 装一份 AppArmor 配置。也可以重新运行安装脚本 install.sh，它会检查并提示";
}

/**
 * sandbox-runtime 的依赖检查里让 Linux 沙箱不能用的项：所有错误，加上 seccomp 不可用的警告（那时 Unix socket 不受限制）。
 * 都没有时为 null。
 */
export function linuxSandboxBlockers(report: { errors: string[]; warnings: string[] }): string | null {
  const blocking = [...report.errors, ...report.warnings.filter((warning) => /seccomp/i.test(warning))];
  if (!blocking.length) return null;
  return `沙箱起不来：${blocking.join("；")}。命令不会在沙箱外跑。`
    + "seccomp 不可用时沙箱挡不住 Unix socket（包括 plc 自己的 plc.sock），所以不跑：运行包只支持 x64 和 arm64";
}

/**
 * sandbox-runtime 在进程的工作目录里一定挡的路径（照它的 linuxGetCwdMandatoryDenyPaths，它用 process.cwd()）：
 * DANGEROUS_FILES、危险目录，和 .git 的 hooks、config（.git 是文件时挡它本身）。
 */
function cwdMandatoryDenyPaths(cwd: string, shared: Partial<SandboxUtils>): string[] {
  const names = [...(shared.DANGEROUS_FILES ?? []), ...(shared.getDangerousDirectories?.() ?? [])];
  const paths = names.map((name) => resolve(cwd, name));
  const dotGit = join(cwd, ".git");
  try {
    if (lstatSync(dotGit).isDirectory()) paths.push(join(dotGit, "hooks"), join(dotGit, "config"));
    else paths.push(dotGit);
  } catch {
    // 不是 git 仓库。
  }
  return paths;
}

/** 测试用：关掉沙箱（代理、临时 CA），下一条命令按新的 policy 重新初始化。 */
export async function resetSandboxForTests(): Promise<void> {
  const current = manager;
  ready = null;
  manager = null;
  mountPoints = null;
  await current?.reset();
}

// 沙箱里跑命令用的 shell。绝对路径：不靠 PATH，也不用起 `which` 去找。
export const SANDBOX_SHELL = "/bin/bash";

function errnoOf(error: unknown): string | null {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" ? code : null;
}

/** 起一次 /usr/bin/true，看这台机器此刻能不能起进程。能起时返回 null，否则返回 errno（超时是 ETIMEDOUT）。 */
export function probeSpawn(): string | null {
  const result = spawnSync("/usr/bin/true", [], { stdio: "ignore", timeout: 1_000 });
  if (result.error) return errnoOf(result.error) ?? "UNKNOWN";
  return null;
}

// sandbox-runtime 找 shell 失败的报错：没打补丁时是「not found in PATH」，打了补丁、`which` 起不来时是「Could not look up shell」。
const SHELL_LOOKUP_FAILURE = /not found in PATH|Could not look up shell/;

/**
 * 包装命令或者起进程失败时，判断是不是这台机器起不了进程。是的话记一条故障，返回写明真实原因的报错；
 * 不是的话返回 null，调用方照原样抛出原来的报错。
 */
export function explainSpawnFailure(error: unknown, probe: () => string | null = probeSpawn): Error | null {
  const message = error instanceof Error ? error.message : String(error);
  const reported = errnoOf(error);
  const looksLikeLookup = SHELL_LOOKUP_FAILURE.test(message);
  if (!looksLikeLookup && !isSpawnFailureErrno(reported)) return null;
  // 先看此刻的探测：它最能说明机器的状态。探测能起进程时，再看报错自己带的 errno（例如 `which` 超时）。
  const probed = probe();
  const errno = isSpawnFailureErrno(probed) ? probed : isSpawnFailureErrno(reported) ? reported : probed;
  if (!errno) return null;
  const fault = recordSandboxSpawnFailure({ errno, evidence: message });
  return Object.assign(new Error(
    `沙箱起不来：${fault.reason}。命令没有运行。原始报错：${message}。`
    + "这是机器的问题，不是命令的问题，也不是找不到 bash。过一会儿再试；一直这样时告诉用户："
    + "检查进程数和打开的文件数（ulimit -u、ulimit -n）或者重启 daemon。",
  ), { code: errno });
}

function kill(pid: number | undefined, child: { kill: (signal: NodeJS.Signals) => boolean }): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * pi bash 工具的执行函数：每条命令按 policy() 当时给出的范围包进沙箱。policy 每次调用重新取：Lead 能写的 worktree
 * 会变。沙箱不能用时命令失败，错误里写明原因。
 */
// policy 可以是异步的：要用的 git 目录和根证书先在子进程里查好（core 的 sandboxPolicyAsync）。
export function sandboxedBashOperations(policy: () => SandboxPolicy | Promise<SandboxPolicy>): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      if (!existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);
      const current = await policy();
      const problem = await initSandbox(current);
      if (problem || !manager) {
        throw new Error(`${problem ?? "沙箱不能用"}。命令没有运行（没有沙箱时不跑命令）。换一条路：派子 agent，或者告诉用户。`);
      }
      const config = sandboxRuntimeConfig(current);
      const linux = process.platform === "linux";
      const sandbox = manager;
      const points = mountPoints;
      // Linux：从包装之前到命令结束都拿着占位挂载点的共享锁，这段时间里没有进程会删占位文件（见 mount-points.ts）。
      const lease = points ? await acquireMountPointLease(points.dir) : null;
      let taken: string[] = [];
      // 本来是目录的禁写路径先建成空目录：占位一直留着，留成空文件以后谁也建不了这个目录（见 mount-points.ts 的文件头）。
      if (points) {
        ensureSandboxDirectories([...(current.denyDirectories ?? []), ...points.directories(process.cwd())], current.allowWrite);
      }
      // 这条命令的禁写路径，和包装之前就在的空占位（留下来的，或者别的程序建的）：命令结束后看它们有没有被写进东西。
      // sandbox-runtime 在 Linux 上按本进程的 process.cwd() 算工作目录里一定挡的路径（linuxGetMandatoryDenyPaths），不按命令的 cwd。
      // plc 自己的进程在命令运行时也会写数据目录（config.json、账本），那里面的路径不看。
      const hostWritten = current.hostWrittenDirs ?? [];
      const checked = (path: string) => !hostWritten.some((dir) => path === dir || path.startsWith(dir + "/"));
      const denied = points ? [...config.filesystem.denyWrite, ...points.mandatory(process.cwd())].filter(checked) : [];
      const watched = points ? watchedPlaceholders(denied) : [];
      try {
        for (let attempt = 1; ; attempt += 1) {
          let wrapped: Awaited<ReturnType<typeof sandbox.wrapWithSandboxArgv>>;
          try {
            wrapped = await sandbox.wrapWithSandboxArgv(
              command, SANDBOX_SHELL, { filesystem: config.filesystem } as never, signal, cwd,
            );
          } catch (error) {
            throw explainSpawnFailure(error) ?? error;
          } finally {
            // 接手 sandbox-runtime 记下的占位挂载点（包装失败时也接手）：它就不会在命令结束或进程退出时删掉它们。
            // plc 也不删，占位文件一直留着（见 mount-points.ts 的文件头）。本进程同时包装几条命令时可能接手别的命令的，
            // 检查时只看这条命令自己的禁写路径。
            // 换成真实路径：和策略里的禁写路径、process.cwd() 比较时用同一种写法。
            if (points) taken = [...taken, ...points.take().map(realPathOf)];
          }
          // Linux 上先扣住以「bwrap: 」开头的输出：可能是下面说的启动竞争，那时命令没有运行，不该把报错交给调用方。
          const gate = linux ? new BwrapSetupGate(onData) : null;
          let result: { exitCode: number | null } | null = null;
          let failure: unknown = null;
          try {
            result = await runWrapped(wrapped.argv, cwd, { onData: gate ? (data) => gate.push(data) : onData, signal, timeout, env });
          } catch (error) {
            failure = error;
          } finally {
            // Linux：sandbox-runtime 按它数的本进程沙箱数配对清理，还要关掉 --args 用的文件。接手了的占位文件它不再删。
            // macOS 上不调。
            if (linux) sandbox.cleanupAfterCommand?.();
          }
          // plc 不删占位文件。别的程序（Claude Code 执行者自带的 sandbox-runtime、用户自己开的 Claude Code）在 plc 的
          // 占位出现之前自己建了一个、命令结束时删掉，仍可能撞上：那时沙箱没建成，命令没有运行，重新包一次再跑
          // （最多 BWRAP_SETUP_ATTEMPTS 次，#816）。别的失败照原样交出去。
          if (failure === null && gate && result!.exitCode !== 0 && gate.isSetupRace() && attempt < BWRAP_SETUP_ATTEMPTS) {
            recordBwrapSetupRetry();
            console.warn(
              `[sandbox] 占位挂载点 ${gate.racedPath() ?? "（报错里没有路径）"} 被别的进程删掉了，bubblewrap 没建成沙箱，`
              + `命令没有运行。重新包装再跑（第 ${attempt + 1}/${BWRAP_SETUP_ATTEMPTS} 次）。`,
            );
            await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
            continue;
          }
          gate?.flush();
          const broken = brokenMountPoints([...watched, ...taken.filter((path) => placeholderFor(path, denied))]);
          if (broken.length) {
            // 禁写规则没守住：不把命令的结果当成正常的交出去（工单 #817）。
            const cause = failure instanceof Error ? `命令本身也失败了：${failure.message}。` : "";
            throw new Error(
              `禁写规则在命令运行期间没守住：${broken.join("；")}。这些路径不该被沙箱里的命令改动，上面的输出不能当成正常结果。`
              + `${cause}多半是别的程序（不是 plc）在命令运行时删掉了 bubblewrap 的占位文件，绑定跟着脱落。检查一下这些路径，再重新运行`,
            );
          }
          if (failure !== null) throw failure;
          return result!;
        }
      } finally {
        lease?.release(taken);
      }
    },
  };
}

// 测试和诊断用：这个进程里因为启动竞争重跑过几次（工单 #817 的并发测试要求 plc 自己的进程之间一次也不重跑）。
let bwrapSetupRetries = 0;
function recordBwrapSetupRetry(): void {
  bwrapSetupRetries += 1;
}
export function bwrapSetupRetryCount(): number {
  return bwrapSetupRetries;
}

// 别的进程删掉占位文件时 bubblewrap 的报错。只有这几种启动失败会重试：
// - 找不到要挂载的源：这里把别的进程建的占位文件当成已有的文件去挂载，挂载前它被删掉了。
// - 绑定之后，重新挂载（加只读）时找不到目标、或者挂载表里没有它（工单 #816）：bubblewrap 已经把 /dev/null 绑到占位
//   文件上，主机上的文件这时被删掉。Linux 删掉别的挂载命名空间里的挂载点时，会摘掉那里的挂载。
//   重新挂载因别的原因失败（例如 Operation not permitted）不算。
const BWRAP_SETUP_RACE = new RegExp(
  "^bwrap: (?:Can't (?:get type of|find) source [^\\n]*No such file or directory"
  + "|Can't bind mount [^\\n]* on [^\\n]*: (?:Unable to remount destination [^\\n]* with correct flags: No such file or directory"
  + "|Unable to find [^\\n]* in mount table))\\s*$",
);
export const BWRAP_SETUP_ATTEMPTS = 3;

/**
 * bubblewrap 启动竞争报错里的占位文件路径（主机上的路径）。找不到源时报的是主机路径；绑定以后的报错写的是沙箱里的
 * 路径，前面带 /newroot，去掉它就是主机上的路径。
 */
export function bwrapRacedPath(text: string): string | null {
  const source = /^bwrap: Can't (?:get type of|find) source (.+?): No such file or directory/m.exec(text);
  if (source) return source[1]!;
  const bound = /^bwrap: Can't bind mount \S+ on (\/newroot)?(.+?): /m.exec(text);
  if (bound) return bound[2]!;
  return null;
}

/**
 * Linux：命令的输出先经过这里。第一段输出以「bwrap: 」开头时扣住全部输出，等命令结束再决定：是启动竞争就丢掉、重跑；
 * 不是就原样交出去。别的输出直接交出去。
 */
export class BwrapSetupGate {
  private held: Buffer[] | null = [];
  constructor(private readonly forward: (data: Buffer) => void) {}

  push(data: Buffer): void {
    if (this.held && (this.held.length > 0 || data.toString("utf8").startsWith("bwrap: "))) {
      this.held.push(data);
      return;
    }
    this.held = null;
    this.forward(data);
  }

  isSetupRace(): boolean {
    return this.held !== null && this.held.length > 0 && BWRAP_SETUP_RACE.test(Buffer.concat(this.held).toString("utf8"));
  }

  /** 启动竞争里被别的进程删掉的占位文件在主机上的路径。认不出时为 null。 */
  racedPath(): string | null {
    return this.held?.length ? bwrapRacedPath(Buffer.concat(this.held).toString("utf8")) : null;
  }

  flush(): void {
    const held = this.held ?? [];
    this.held = null;
    for (const data of held) this.forward(data);
  }
}

/** 跑包好的命令，等它结束。超时和中止时整组杀掉。 */
function runWrapped(
  argv: string[], cwd: string,
  { onData, signal, timeout, env }: Pick<Parameters<BashOperations["exec"]>[2], "onData" | "signal" | "timeout" | "env">,
): Promise<{ exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd, detached: true, stdio: ["ignore", "pipe", "pipe"], env: sandboxEnv({ ...process.env, ...env }),
    });
    let timedOut = false;
    const timer = timeout && timeout > 0
      ? setTimeout(() => {
        timedOut = true;
        kill(child.pid, child);
      }, timeout * 1000)
      : undefined;
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    const onAbort = () => kill(child.pid, child);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("spawn", () => markSandboxSpawnHealthy());
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(explainSpawnFailure(error) ?? error);
    });
    child.on("close", (code, killedBy) => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) reject(new Error("aborted"));
      else if (timedOut) reject(new Error(`timeout:${timeout}`));
      else resolve({ exitCode: code ?? (killedBy ? 128 : null) });
    });
  });
}
