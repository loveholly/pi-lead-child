// 后台服务的启动器（工单 #541）。App 用 SMAppService 注册 Contents/Library/LaunchAgents/com.bytezard.plc.service.plist，
// launchd 按它拉起 App 自己的程序 Contents/MacOS/Bytezard Lead（ELECTRON_RUN_AS_NODE=1，当 Node 用），运行这个文件
// （打包后是 Contents/Resources/agent-boot.cjs）。它再拉起运行包里的 supervisor：
//
//   launchd ─ Bytezard Lead（这个文件）─ runtime/current/bin/lead-agent supervisor.mjs ─ daemon ─ bash、执行者……
//
// 为什么这样：macOS 的「本地网络」等隐私保护按 launchd 拉起的那个程序认人，它拉起的进程都算在它名下（TN3179 的
// responsible code）。以前 launchd 拉起的是 runtime/versions/<版本>/bin/lead-agent：不在 .app 里，没有用途说明，
// 系统没法弹窗只能静默拒绝，并且每个版本目录在「隐私与安全性」里多一条 lead-agent。现在 launchd 拉起的是 App 本身，
// 路径固定在 /Applications，只有「Bytezard Lead」一个名字；运行包照旧单独更新，supervisor 仍用运行包自带的 Node
// （better-sqlite3 等原生模块按它编译）。
//
// 这个进程只转发：supervisor 的输出写进 <数据目录>/logs/supervisor.{out,err}.log（以前由 plist 的 StandardOutPath 写），
// 收到的 SIGTERM、SIGINT、SIGHUP 转给 supervisor，supervisor 退出时用同样的退出码退出，launchd 按 KeepAlive 再拉起。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, openSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface AgentBootPlan {
  dataDir: string;
  root: string;
  node: string;
  entry: string;
  outLog: string;
  errLog: string;
  env: NodeJS.ProcessEnv;
}

/** 数据目录的规则和 desktop/src/paths.ts 一样：PLC_DATA_DIR 优先，缺省是 ~/Library/Application Support/Bytezard Lead。 */
export function agentBootPlan(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): AgentBootPlan {
  const dataDir = env.PLC_DATA_DIR || join(home, "Library", "Application Support", "Bytezard Lead");
  const root = join(dataDir, "runtime", "current");
  const logs = join(dataDir, "logs");
  // supervisor 是真的 Node，不能带着 ELECTRON_RUN_AS_NODE 往下传（它拉起的 Electron 程序会变成 Node）。
  const { ELECTRON_RUN_AS_NODE: _ignored, ...rest } = env;
  return {
    dataDir,
    root,
    node: join(root, "bin", "lead-agent"),
    entry: join(root, "apps", "daemon", "dist", "supervisor.mjs"),
    outLog: join(logs, "supervisor.out.log"),
    errLog: join(logs, "supervisor.err.log"),
    env: rest,
  };
}

/** supervisor 退出以后启动器的退出码：照搬；被信号杀掉时为 1，launchd 按 KeepAlive 再拉起。 */
export function exitCodeFor(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  return signal ? 1 : 0;
}

export interface AgentBootDeps {
  plan?: AgentBootPlan;
  spawn?: typeof spawn;
  exit?: (code: number) => void;
  on?: (signal: NodeJS.Signals, listener: () => void) => void;
}

export const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGINT", "SIGHUP"];
// EX_CONFIG：运行包还没装好。launchd 30 秒以后再拉起（plist 的 ThrottleInterval）。
export const EXIT_RUNTIME_MISSING = 78;

/** 拉起 supervisor 并转发信号。返回子进程；运行包不在时写一行错误、退出，返回 null。 */
export function runAgentBoot(deps: AgentBootDeps = {}): ChildProcess | null {
  const plan = deps.plan ?? agentBootPlan();
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const on = deps.on ?? ((signal: NodeJS.Signals, listener: () => void) => { process.on(signal, listener); });
  mkdirSync(join(plan.dataDir, "logs"), { recursive: true });
  const out = openSync(plan.outLog, "a");
  const err = openSync(plan.errLog, "a");
  if (!existsSync(plan.node) || !existsSync(plan.entry)) {
    writeSync(err, `[agent-boot] ${new Date().toISOString()} the runtime is not installed: ${plan.node}\n`);
    exit(EXIT_RUNTIME_MISSING);
    return null;
  }
  // 一眼看出这次是 App 注册的服务拉起的（工单 #541）：supervisor 接着会打它自己的那一行。
  writeSync(out, `[agent-boot] ${new Date().toISOString()} started by launchd job ${process.env.XPC_SERVICE_NAME || "(unknown)"}`
    + ` as part of the App (${process.execPath}); starting ${plan.node}\n`);
  const child = (deps.spawn ?? spawn)(plan.node, [plan.entry], { cwd: plan.root, env: plan.env, stdio: ["ignore", out, err] });
  for (const signal of FORWARDED_SIGNALS) on(signal, () => { child.kill(signal); });
  child.once("error", (error) => {
    writeSync(err, `[agent-boot] ${new Date().toISOString()} could not start the supervisor: ${error.message}\n`);
    exit(1);
  });
  child.once("exit", (code, signal) => exit(exitCodeFor(code, signal)));
  return child;
}

/**
 * plist 的 ProgramArguments 用的 -e 脚本：从 App 程序的位置找到 Contents/Resources/agent-boot.cjs，运行 runAgentBoot。
 * plist 是打包时写进 App 的，不能写用户目录下的路径，所以用 process.execPath 推出位置。
 */
export const AGENT_BOOT_EVAL =
  "require(require('path').join(process.execPath,'..','..','Resources','agent-boot.cjs')).runAgentBoot()";
