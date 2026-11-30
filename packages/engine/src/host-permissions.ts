// macOS 的隐私保护拦住后台服务时，查出是哪一项（工单 #541）。
//
// 后台服务（daemon，和它拉起的 bash、执行者、run_on_host 的命令）被这两项保护拦住时，命令只看到看不懂的报错：
//   local_network  「本地网络」：连局域网的地址报 EHOSTUNREACH（No route to host），连公网正常。
//   app_data       「其他 App 的数据」：读别的 App 的数据目录（例如 ~/Library/Application Support/Google/Chrome）报 EPERM
//                  （Operation not permitted），免沙箱也一样。
// Apple 没有查询「本地网络」权限的接口（TN3179：「There’s no general API that returns whether the current process has
// local network access」），所以这里在 daemon 进程里实际试一次：daemon 和它拉起的命令归同一个程序管，结果一样。
//   - 本地网络：连默认网关（优先有线、Wi-Fi 网卡 en* 上的那个）的 53、80 端口。连上了或者被拒绝连接（ECONNREFUSED），
//     说明到得了；马上报 EHOSTUNREACH，说明被拦。超时说不准。
//   - 其他 App 的数据：列 ~/Library/Application Support 下面两层的目录，报 EPERM 的就是被保护拦住的（普通的文件权限
//     不够报的是 EACCES，不算）。
// 只在有人问的时候查（get_runtime_health、设置页），结果缓存 5 分钟：试读别的 App 的目录可能让 macOS 弹窗，不在后台反复试。
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

export type HostPermissionId = "local_network" | "app_data";
export type HostPermissionState = "granted" | "denied" | "unknown";

export interface HostPermissionCheck {
  id: HostPermissionId;
  state: HostPermissionState;
  // 看到了什么，原文：「连 192.168.1.1:53 → EHOSTUNREACH」。没查时写为什么没查。
  evidence: string;
  // app_data：被拦住的目录，相对 ~/Library/Application Support，例如 Google/Chrome。最多 10 个。
  blocked: string[];
}

export interface HostPermissions {
  platform: string;
  checkedAt: string;
  checks: HostPermissionCheck[];
}

export interface HostPermissionProbes {
  platform: string;
  home: string;
  /** 默认网关的 IPv4 地址。没有时为 null。 */
  gateway(): Promise<string | null>;
  /** 连一次 TCP。返回 CONNECTED、TIMEOUT 或者 errno。 */
  connect(host: string, port: number, timeoutMs: number): Promise<string>;
  /** 列目录：返回子目录的名字；出错时返回 errno。 */
  subdirectories(path: string): Promise<string[] | { errno: string }>;
}

// 后台服务在「系统设置 → 隐私与安全性」的列表里叫这个名字：运行包里后台程序的 .app 包的名字
// （packages/supervisor 的 agent-binary.ts，AGENT_LAUNCH_NAME）。
export const HOST_PROGRAM_NAME = "Bytezard Lead";

// 系统设置里对应的位置。x-apple.systempreferences 的地址由桌面 App 打开（desktop/src/main.ts 只认这两个）。
export const HOST_PERMISSION_SETTINGS_URLS: Readonly<Record<HostPermissionId, string>> = {
  local_network: "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork",
  app_data: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
};

const UNREACHABLE = new Set(["EHOSTUNREACH", "ENETUNREACH"]);
const GATEWAY_PORTS = [53, 80] as const;
const CONNECT_TIMEOUT_MS = 1_500;
// 列目录的上限：Application Support 下面一般一两百个目录，两层加起来也就几百次 readdir。
const MAX_LISTED = 600;
const MAX_BLOCKED = 10;
const CACHE_MS = 5 * 60_000;
// Application Support 下面 macOS 自己的目录：通讯录、通话记录、FaceTime 这些另有各自的保护（「通讯录」等），
// 任何没有「完全磁盘访问权限」的程序都读不了，和「其他 App 的数据」无关，不报。2026-11-25 在 macOS 27.2 上，
// 从后台服务列出来的 EPERM 目录除了这些，就是浏览器的资料目录（Google/Chrome、Firefox、Microsoft Edge、
// BraveSoftware/Brave-Browser）。
const APPLE_FOLDERS = new Set([
  "AddressBook", "CallHistoryDB", "CallHistoryTransactions", "CloudDocs", "DifferentialPrivacy", "FaceTime",
  "FileProvider", "Knowledge", "MobileSync",
]);
const isAppleFolder = (name: string): boolean => APPLE_FOLDERS.has(name) || name.startsWith("com.apple.");

export async function checkLocalNetwork(probes: HostPermissionProbes): Promise<HostPermissionCheck> {
  const base = { id: "local_network" as const, blocked: [] };
  if (probes.platform !== "darwin") return { ...base, state: "unknown", evidence: "not macOS" };
  const gateway = await probes.gateway().catch(() => null);
  if (!gateway) return { ...base, state: "unknown", evidence: "no default gateway" };
  const seen: string[] = [];
  for (const port of GATEWAY_PORTS) {
    const code = await probes.connect(gateway, port, CONNECT_TIMEOUT_MS).catch((error: unknown) => errnoOf(error));
    seen.push(`${gateway}:${port} → ${code}`);
    if (UNREACHABLE.has(code)) return { ...base, state: "denied", evidence: `connect ${seen.join(", ")}` };
    if (code !== "TIMEOUT") return { ...base, state: "granted", evidence: `connect ${seen.join(", ")}` };
  }
  return { ...base, state: "unknown", evidence: `connect ${seen.join(", ")}` };
}

export async function checkAppData(probes: HostPermissionProbes): Promise<HostPermissionCheck> {
  const base = { id: "app_data" as const };
  if (probes.platform !== "darwin") return { ...base, state: "unknown", evidence: "not macOS", blocked: [] };
  const root = join(probes.home, "Library", "Application Support");
  const top = await probes.subdirectories(root);
  if (!Array.isArray(top)) return { ...base, state: "unknown", evidence: `list Application Support → ${top.errno}`, blocked: [] };
  const blocked: string[] = [];
  let listed = 1;
  for (const name of top) {
    if (isAppleFolder(name)) continue;
    if (listed >= MAX_LISTED || blocked.length >= MAX_BLOCKED) break;
    listed += 1;
    const children = await probes.subdirectories(join(root, name));
    if (!Array.isArray(children)) {
      if (children.errno === "EPERM") blocked.push(name);
      continue;
    }
    for (const child of children) {
      if (listed >= MAX_LISTED || blocked.length >= MAX_BLOCKED) break;
      listed += 1;
      const inner = await probes.subdirectories(join(root, name, child));
      if (!Array.isArray(inner) && inner.errno === "EPERM") blocked.push(`${name}/${child}`);
    }
  }
  return blocked.length > 0
    ? { ...base, state: "denied", evidence: `EPERM on ${blocked.length} folder(s) in ~/Library/Application Support`, blocked }
    : { ...base, state: "granted", evidence: `listed ${listed} folder(s) in ~/Library/Application Support`, blocked };
}

export async function checkHostPermissions(probes: HostPermissionProbes, now: Date = new Date()): Promise<HostPermissions> {
  const [localNetwork, appData] = await Promise.all([checkLocalNetwork(probes), checkAppData(probes)]);
  return { platform: probes.platform, checkedAt: now.toISOString(), checks: [localNetwork, appData] };
}

let cached: { at: number; value: Promise<HostPermissions> } | null = null;

/** daemon 进程里查一次（结果缓存 5 分钟）。refresh 为 true 时重查。 */
export function hostPermissions(o: { refresh?: boolean; probes?: HostPermissionProbes; now?: () => number } = {}): Promise<HostPermissions> {
  const now = o.now?.() ?? Date.now();
  if (!o.refresh && cached && now - cached.at < CACHE_MS) return cached.value;
  const value = checkHostPermissions(o.probes ?? systemProbes(), new Date(now));
  cached = { at: now, value };
  value.catch(() => { if (cached?.value === value) cached = null; });
  return value;
}

export function resetHostPermissionsForTests(): void {
  cached = null;
}

/** 给 Lead 看的一句话：哪一项被拦、去哪里打开。都没被拦时为 null。 */
export function hostPermissionAdvice(check: HostPermissionCheck, program: string): string | null {
  if (check.state !== "denied") return null;
  if (check.id === "local_network") {
    return `macOS 的「本地网络」保护拦住了 ${program} 拉起的命令：连局域网的地址会报 No route to host（EHOSTUNREACH），公网正常。`
      + `请用户在这台 Mac 上打开「系统设置 → 隐私与安全性 → 本地网络」，打开「${program}」的开关（设置页「免沙箱」里有「打开系统设置」）。`
      + `打开以后要重启后台服务才生效：已经在跑的后台服务还拿着被拒时的结果（工单 #541 实测）。重启的命令是 ${RESTART_SERVICE_COMMAND}，`
      + "它会中断你这一轮，先告诉用户再用 run_on_host 跑。列表里以前版本留下的「lead-agent」条目没有用了，用户可以选中后点「−」删掉（macOS 27.2 起）。";
  }
  return `macOS 的「其他 App 的数据」保护拦住了 ${program} 拉起的命令：读 ${check.blocked.join("、")} 报 Operation not permitted（EPERM），`
    + "免沙箱也一样。这项保护不给自签名的程序弹窗（工单 #541 实测）。可以请用户在这台 Mac 上打开「系统设置 → 隐私与安全性 → "
    + `完全磁盘访问权限」，打开「${program}」（列表里没有时点「+」添加 /Applications/Bytezard Lead.app），再重启后台服务；`
    + "或者换一种不读这个目录的做法，例如 chrome-devtools-mcp 用 --browserUrl 或 --wsEndpoint 直接连 Chrome，不读 DevToolsActivePort。";
}

/**
 * 重启整个后台服务（launchd 的任务）。本地网络的授权要重启以后才对它生效。
 * 先试 App 注册的服务（com.bytezard.plc.service），没有时是 ~/Library/LaunchAgents 里旧 plist 的任务（工单 #541）。
 */
export const RESTART_SERVICE_COMMAND =
  "launchctl kickstart -k gui/$(id -u)/com.bytezard.plc.service 2>/dev/null || launchctl kickstart -k gui/$(id -u)/com.bytezard.plc.supervisor";

function errnoOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : String(error);
}

// netstat -rn -f inet 的默认路由：「default  192.168.1.1  UGScg  en0」。优先 en* 网卡（有线、Wi-Fi）上的：
// 连着 VPN 时第一条默认路由可能走 utun，那是 VPN 的网关，不是局域网。
export function parseDefaultGateway(netstat: string): string | null {
  const routes: Array<{ gateway: string; netif: string }> = [];
  for (const line of netstat.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "default" || cols.length < 4) continue;
    const gateway = cols[1]!;
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(gateway)) continue;
    routes.push({ gateway, netif: cols[3]! });
  }
  return (routes.find((route) => /^en\d+$/.test(route.netif)) ?? routes[0])?.gateway ?? null;
}

export function systemProbes(): HostPermissionProbes {
  return {
    platform: process.platform,
    home: homedir(),
    gateway: () => new Promise((resolve) => {
      execFile("/usr/sbin/netstat", ["-rn", "-f", "inet"], { timeout: 3_000 }, (error, stdout) =>
        resolve(error ? null : parseDefaultGateway(stdout)));
    }),
    connect: (host, port, timeoutMs) => new Promise((resolve) => {
      const socket = connect({ host, port });
      const done = (code: string) => { socket.destroy(); resolve(code); };
      socket.setTimeout(timeoutMs, () => done("TIMEOUT"));
      socket.once("connect", () => done("CONNECTED"));
      socket.once("error", (error) => done(errnoOf(error)));
    }),
    subdirectories: async (path) => {
      try {
        const entries = await readdir(path, { withFileTypes: true });
        return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch (error) {
        return { errno: errnoOf(error) };
      }
    },
  };
}
