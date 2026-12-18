// 按系统分的小差异（工单 #789，Linux 支持）。只按 macOS / Linux 分，不按发行版分：发行版的差异只在安装依赖和打包里。
// macOS 上每个函数都返回改动以前写死的值，macOS 的行为不变。
import { accessSync, constants } from "node:fs";
import { isAbsolute } from "node:path";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 沙箱外执行命令用的 shell（run_on_host、免沙箱的 bash、watch 命令），以 -lc 运行，和用户终端里一样读登录配置。
 * macOS 是 /bin/zsh（系统缺省的登录 shell）。Linux 上 zsh 不一定装了：用 $SHELL（绝对路径、能执行），否则 /bin/bash。
 */
export function hostShell(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
  canRun: (path: string) => boolean = executable,
): string {
  if (platform === "darwin") return "/bin/zsh";
  const shell = env.SHELL?.trim();
  if (shell && isAbsolute(shell) && canRun(shell)) return shell;
  return "/bin/bash";
}

/** 登录 shell 的缺省值（$SHELL 没设时）：macOS 是 /bin/zsh，Linux 是 /bin/bash。 */
export function defaultLoginShell(platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

/**
 * 列出全部进程的 ps 参数，columns 是 -o 后面的列（例如 "pid=,command="）。wide 时命令行不截断。
 * macOS 的 ps 用 BSD 写法 -ax；Linux 的 procps-ng 用 -e（-ax 在那里不是有效的 UNIX 写法）。
 */
export function psAllProcessesArgs(columns: string, options: { wide?: boolean } = {}, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") return options.wide ? ["-axww", "-o", columns] : ["-axo", columns];
  return options.wide ? ["-eww", "-o", columns] : ["-eo", columns];
}

/** Claude Code 沙箱里的 $TMPDIR：macOS 是 /private/tmp/claude-<uid>，Linux 是 /tmp/claude-<uid>。 */
export function claudeSandboxTmpDir(uid: number, platform: NodeJS.Platform = process.platform): string {
  return platform === "darwin" ? `/private/tmp/claude-${uid}` : `/tmp/claude-${uid}`;
}
