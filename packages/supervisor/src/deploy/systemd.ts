// Linux 上常驻的 supervisor：systemd 的用户单元（工单 #789），等于 macOS 的 LaunchAgent（launchd.ts）。
//
//   ~/.config/systemd/user/bytezard-lead.service（$XDG_CONFIG_HOME 设了时在它下面）
//
// 单元里只有路径，没有密钥（凭证走 config.json 或 Secret Service）。和 plist 的对应关系：
//   RunAtLoad + KeepAlive     → WantedBy=default.target + Restart=always
//   ThrottleInterval 30       → RestartSec=30
//   StandardOut/ErrorPath     → StandardOutput/StandardError=append:<日志目录>/supervisor.{out,err}.log
// KillMode=process：停服务时 systemd 只给 supervisor 发 SIGTERM，supervisor 自己排空、停 daemon（main.ts 的 stop）。
// 执行者经启动垫片起在自己的进程组里，和 macOS 上一样不跟着停，下一个 daemon 接管它们（server.ts 的说明）。
// 缺省的 control-group 会把它们一起杀掉。TimeoutStopSec 比 supervisor 等 daemon 停机的上限（3 分钟）多留一些。
// 用户退出登录以后服务也要在：安装脚本请 loginctl enable-linger 打开 linger（scripts/linux/install.sh）。
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const SYSTEMD_UNIT = "bytezard-lead.service";

export interface SystemdUnitOptions {
  nodeBin: string;
  entry: string;
  cwd: string;
  logDir: string;
}

/** systemd 的用户单元目录：$XDG_CONFIG_HOME/systemd/user，缺省 ~/.config/systemd/user。 */
export function systemdUserDir(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  const config = env.XDG_CONFIG_HOME?.trim();
  return join(config && isAbsolute(config) ? config : join(home, ".config"), "systemd", "user");
}

export function systemdUnitPath(env: Record<string, string | undefined> = process.env, home: string = homedir()): string {
  return join(systemdUserDir(env, home), SYSTEMD_UNIT);
}

// systemd 单元文件里的值：% 是说明符，$ 是变量，要写两遍；换行不能出现在路径里。
function unitValue(value: string): string {
  if (/[\n\r]/.test(value)) throw new Error("systemd unit values cannot contain line breaks");
  return value.replace(/%/g, "%%");
}

// ExecStart 的一个参数：用双引号包起来，里面的 \ 和 " 转义，$ 写成 $$（systemd.service 的 Command lines 一节）。
function execArg(value: string): string {
  return `"${unitValue(value).replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\$/g, "$$$$")}"`;
}

export function systemdUnitContent(o: SystemdUnitOptions): string {
  return `[Unit]
Description=Bytezard Lead supervisor (pi-lead-child)

[Service]
Type=simple
ExecStart=${execArg(o.nodeBin)} ${execArg(o.entry)}
WorkingDirectory=${unitValue(o.cwd)}
Restart=always
RestartSec=30
KillMode=process
TimeoutStopSec=300
StandardOutput=append:${unitValue(join(o.logDir, "supervisor.out.log"))}
StandardError=append:${unitValue(join(o.logDir, "supervisor.err.log"))}

[Install]
WantedBy=default.target
`;
}

export type SystemctlRunner = (args: string[]) => Promise<{ ok: boolean; out: string }>;

/** systemctl --user <args>。失败不抛错，返回 ok=false 和输出原文。 */
export const systemctlUser: SystemctlRunner = (args) => new Promise((resolve) => {
  execFile("systemctl", ["--user", ...args], { timeout: 60_000 }, (error, stdout, stderr) =>
    resolve({ ok: !error, out: `${stdout}${stderr}`.trim() }));
});

/**
 * 有没有能用的 systemd 用户实例：容器、WSL 没开 systemd、没有登录会话的 ssh 里常常没有。
 * 没有时 plc daemon install 退回到 plc daemon start（不会开机自启），并写明原因。
 */
export async function systemdUserAvailable(run: SystemctlRunner = systemctlUser): Promise<{ ok: boolean; reason: string }> {
  const result = await run(["show-environment"]);
  return result.ok ? { ok: true, reason: "" } : { ok: false, reason: result.out || "systemctl --user is not available" };
}

/** 写单元文件，daemon-reload，enable，再 restart（单元改了时让新的生效）。失败时抛错，message 带 systemctl 的原文。 */
export async function installSystemdUnit(path: string, content: string, run: SystemctlRunner = systemctlUser): Promise<string> {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  for (const args of [["daemon-reload"], ["enable", SYSTEMD_UNIT], ["restart", SYSTEMD_UNIT]]) {
    const result = await run(args);
    if (!result.ok) throw new Error(`systemctl --user ${args.join(" ")} 失败: ${result.out}`);
  }
  return path;
}

/** 停掉并删掉单元。本来就没装时不报错；别的失败打到 stderr，不抛（卸载要能把文件清掉）。 */
export async function uninstallSystemdUnit(path: string, run: SystemctlRunner = systemctlUser): Promise<void> {
  const result = await run(["disable", "--now", SYSTEMD_UNIT]);
  if (!result.ok && !/not loaded|does not exist|No such file|not found/i.test(result.out)) {
    console.error(`[systemd] disable 警告: ${result.out}`);
  }
  rmSync(path, { force: true });
  await run(["daemon-reload"]);
}

/** 单元在不在跑：active、activating、reloading 时返回 systemctl 的状态，否则为 null。 */
export async function systemdUnitStatus(run: SystemctlRunner = systemctlUser): Promise<string | null> {
  const result = await run(["is-active", SYSTEMD_UNIT]);
  const state = result.out.split("\n")[0]?.trim() ?? "";
  return ["active", "activating", "reloading"].includes(state) ? state : null;
}
