// Linux 上的桌面端连后台服务（工单 #810）。Linux 的后台服务由 install-linux.sh 装好（scripts/linux/install.sh）：
// 运行包在 <数据目录>/runtime/current，supervisor 是 systemd 的用户单元 bytezard-lead.service。App 不带运行包，也不装服务，
// 只做 macOS 上「再次打开」那一段：问 plc.sock 要网关地址；daemon 没在跑时把它拉起来，和 macOS 的 App 打开时一样。
//
//   1. plc.sock 回答 status → 直接打开网关。
//   2. 没有 <数据目录>/runtime/current/bin/lead-agent：服务没装，说明用 install-linux.sh 装，不自己装。
//   3. 拉起：先 systemctl --user start bytezard-lead.service（单元在时 supervisor 归 systemd 管），等 supervisor.sock 能连上；
//      再跑运行包的 ops.mjs start（= plc daemon start）：supervisor 在时让它起 daemon（用户 plc daemon stop 过也起，
//      打开 App 就是要用）；没有 systemd 用户实例（容器）时它自己起一个后台的 supervisor。
//   4. 再问 plc.sock，等到 daemon 回答为止。
//
// 先等 supervisor.sock 再跑 ops start：systemctl start 返回时 supervisor 可能还没 listen，ops start 这时会另起一个
// 不归 systemd 管的 supervisor。
import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { daemonStatusOver, type DaemonStatus } from "./daemon-status.js";
import type { InstallProgress } from "./install.js";
import type { Locale } from "./locale.js";
import { runtimeCommand, type ShellPaths } from "./paths.js";
import { execFile as realExecFile, type ExecFile } from "./process.js";
import { shellMessages } from "./shell.messages.js";

/** install-linux.sh 装的 systemd 用户单元（packages/supervisor/src/deploy/systemd.ts 的 SYSTEMD_UNIT）。 */
export const SYSTEMD_UNIT = "bytezard-lead.service";

export interface LinuxServiceDeps {
  paths: Pick<ShellPaths, "dataDir" | "current" | "daemonSocket">;
  locale: Locale;
  execFile?: ExecFile;
  daemonStatus?: DaemonStatus;
  /** supervisor.sock 能不能连上。缺省连 <数据目录>/supervisor.sock。 */
  supervisorListening?(): Promise<boolean>;
  sleep?(ms: number): Promise<void>;
  /** 拉起以后最多等 daemon 回答多久。缺省 3 分钟：daemon 第一次启动要迁移账本，机器忙时更慢。 */
  startTimeoutMs?: number;
  log?(line: string): void;
}

function socketListening(path: string, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect(path);
    const done = (value: boolean) => {
      clearTimeout(timer);
      sock.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

/** 命令失败时给人看的原因：stderr 的最后几行，没有时用报错信息。 */
function failureReason(error: unknown): string {
  const out = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const text = `${String(out.stderr ?? "")}`.trim() || `${String(out.stdout ?? "")}`.trim() || String(out.message ?? error);
  return text.split("\n").slice(-3).join(" ").trim();
}

export async function connectLinuxService(deps: LinuxServiceDeps, onProgress: (progress: InstallProgress) => void): Promise<InstallProgress> {
  const m = shellMessages(deps.locale);
  const execFile = deps.execFile ?? realExecFile;
  const daemonStatus = deps.daemonStatus ?? daemonStatusOver(deps.paths.daemonSocket);
  const supervisorListening = deps.supervisorListening ?? (() => socketListening(join(deps.paths.dataDir, "supervisor.sock")));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const startTimeoutMs = deps.startTimeoutMs ?? 180_000;
  // 安装页只显示「启动服务」一行：复制程序文件、接手、设置后台服务都由 install-linux.sh 做过了。
  const progress: InstallProgress = {
    stage: "working",
    steps: { unpack: "skipped", takeover: "skipped", service: "skipped", start: "running" },
    detail: null,
    backgroundNotice: false,
    error: null,
    gatewayUrl: null,
    takeoverKind: null,
  };
  const emit = () => onProgress(structuredClone(progress));
  const ready = (gatewayUrl: string) => {
    progress.steps.start = "done";
    progress.stage = "ready";
    progress.gatewayUrl = gatewayUrl;
    emit();
    return progress;
  };
  const fail = (code: string, message: string) => {
    progress.steps.start = "failed";
    progress.stage = "failed";
    progress.error = { code, message };
    emit();
    return progress;
  };

  const running = await daemonStatus(3_000);
  if (running) return ready(running.gatewayUrl);

  const command = runtimeCommand(deps.paths.current);
  if (!existsSync(command.node) || !existsSync(command.ops)) return fail("service_not_installed", m.errors.linuxNotInstalled);

  emit();
  // systemd 的单元不在、或者没有 systemd 用户实例时这一步失败：不算错，下面的 ops start 自己起后台进程。
  let systemd = false;
  try {
    await execFile("systemctl", ["--user", "start", SYSTEMD_UNIT], { timeoutMs: 60_000 });
    systemd = true;
  } catch (error) {
    deps.log?.(`systemctl --user start ${SYSTEMD_UNIT} failed: ${failureReason(error)}`);
  }
  if (systemd) {
    for (let waited = 0; waited < 30_000 && !(await supervisorListening()); waited += 500) await sleep(500);
  }
  let reason = "";
  try {
    await execFile(command.node, [command.ops, "start"], { timeoutMs: 120_000 });
  } catch (error) {
    reason = failureReason(error);
    deps.log?.(`ops start failed: ${reason}`);
  }
  for (let waited = 0; ; waited += 1_000) {
    const status = await daemonStatus(3_000);
    if (status) return ready(status.gatewayUrl);
    if (reason || waited >= startTimeoutMs) break;
    await sleep(1_000);
  }
  return fail("service_not_started", m.errors.linuxNotStarted(reason || m.errors.noReason));
}
