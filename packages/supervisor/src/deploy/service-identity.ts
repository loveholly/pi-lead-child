// 后台服务的身份自检（工单 #541）：`plc daemon identity`（ops.mjs identity）。
//
// 一眼看出：
//   - 后台服务现在走哪条路：App 用 SMAppService 注册的（label com.bytezard.plc.service，launchd 拉起 App 自己的程序），
//     还是 ~/Library/LaunchAgents 里的旧 plist（label com.bytezard.plc.supervisor，launchd 拉起运行包里的程序）；
//   - 每个 label 有没有加载、pid、launchd 拉起的程序；
//   - App 和运行包里 bin/lead-agent 的签名身份（Authority、TeamIdentifier、签名要求），App 有没有声明本地网络用途；
//   - 上次安装时 launchd 这一步的结果和原因（install-state.json）。
// 只读：只运行 launchctl print、codesign -d、plutil -extract，读文件。用户目录写成 ~。
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_SERVICE_LABEL, LAUNCHD_LABEL } from "./launchd.js";

export type ServicePath = "app_service" | "legacy_plist" | "both" | "none";

export interface LaunchdJob {
  label: string;
  loaded: boolean;
  pid: number | null;
  program: string | null;
}

export interface CodeIdentity {
  path: string;
  /** 文件在不在。 */
  present: boolean;
  identifier: string | null;
  /** 第一行 Authority（签名证书的名字）；ad-hoc 时为 null。 */
  authority: string | null;
  teamIdentifier: string | null;
  /** adhoc、或者证书签名时为 null。 */
  signature: string | null;
  requirement: string | null;
}

export interface ServiceIdentity {
  path: ServicePath;
  jobs: LaunchdJob[];
  legacyPlist: { path: string; present: boolean };
  app: CodeIdentity & { localNetworkUsage: boolean; servicePlist: boolean };
  leadAgent: CodeIdentity;
  lastInstall: { version: string | null; launchd: { state: string; code: string | null; message: string; at: string | null } | null };
}

export interface ServiceIdentityDeps {
  uid: number;
  home?: string;
  dataDir: string;
  appPath: string;
  legacyPlistPath: string;
  launchctl(args: string[]): Promise<{ ok: boolean; out: string }>;
  /** 运行一条命令，返回 stdout 加 stderr；失败时为 null。参数用数组，不经 shell。 */
  run(file: string, args: string[]): Promise<string | null>;
  exists(path: string): boolean;
  readFile(path: string): string | null;
  realpath(path: string): string | null;
}

/** `launchctl print` 的 pid 和 program。 */
export function parseLaunchctlPrint(out: string): { pid: number | null; program: string | null } {
  const pid = /^\s*pid = (\d+)/m.exec(out);
  const program = /^\s*program = (.+)$/m.exec(out);
  return { pid: pid ? Number(pid[1]) : null, program: program ? program[1]!.trim() : null };
}

/** `codesign -dv --verbose=2` 加 `codesign -d -r-` 的输出里要的几项。 */
export function parseCodesign(path: string, out: string | null): CodeIdentity {
  if (out === null) return { path, present: true, identifier: null, authority: null, teamIdentifier: null, signature: "unsigned or unreadable", requirement: null };
  const field = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(out)?.[1]?.trim() ?? null;
  const requirement = /^designated => (.+)$/m.exec(out)?.[1]?.trim() ?? null;
  return {
    path, present: true,
    identifier: field("Identifier"), authority: field("Authority"), teamIdentifier: field("TeamIdentifier"),
    signature: field("Signature"), requirement,
  };
}

function servicePath(app: boolean, legacy: boolean): ServicePath {
  if (app && legacy) return "both";
  if (app) return "app_service";
  if (legacy) return "legacy_plist";
  return "none";
}

async function codeIdentity(deps: ServiceIdentityDeps, path: string): Promise<CodeIdentity> {
  if (!deps.exists(path)) {
    return { path, present: false, identifier: null, authority: null, teamIdentifier: null, signature: null, requirement: null };
  }
  const details = await deps.run("/usr/bin/codesign", ["-dv", "--verbose=2", path]);
  const requirement = await deps.run("/usr/bin/codesign", ["-d", "-r-", path]);
  return parseCodesign(path, details === null ? null : `${details}\n${requirement ?? ""}`);
}

export async function serviceIdentity(deps: ServiceIdentityDeps): Promise<ServiceIdentity> {
  const jobs: LaunchdJob[] = [];
  for (const label of [APP_SERVICE_LABEL, LAUNCHD_LABEL]) {
    const printed = await deps.launchctl(["print", `gui/${deps.uid}/${label}`]);
    jobs.push({ label, loaded: printed.ok, ...(printed.ok ? parseLaunchctlPrint(printed.out) : { pid: null, program: null }) });
  }
  const app = await codeIdentity(deps, deps.appPath);
  const usage = deps.exists(deps.appPath)
    ? await deps.run("/usr/bin/plutil", ["-extract", "NSLocalNetworkUsageDescription", "raw", join(deps.appPath, "Contents", "Info.plist")])
    : null;
  const agentLink = join(deps.dataDir, "runtime", "current", "bin", "lead-agent");
  const leadAgent = await codeIdentity(deps, deps.realpath(agentLink) ?? agentLink);
  let lastInstall: ServiceIdentity["lastInstall"] = { version: null, launchd: null };
  const state = deps.readFile(join(deps.dataDir, "runtime", "install-state.json"));
  if (state) {
    try {
      const parsed = JSON.parse(state) as { installedVersion?: unknown; steps?: Record<string, { state?: unknown; code?: unknown; message?: unknown; at?: unknown }> };
      const step = parsed.steps?.launchd;
      lastInstall = {
        version: typeof parsed.installedVersion === "string" ? parsed.installedVersion : null,
        launchd: step ? {
          state: String(step.state ?? ""), code: typeof step.code === "string" ? step.code : null,
          message: String(step.message ?? ""), at: typeof step.at === "string" ? step.at : null,
        } : null,
      };
    } catch {
      // 读不了就当没有。
    }
  }
  return {
    path: servicePath(jobs[0]!.loaded, jobs[1]!.loaded),
    jobs,
    legacyPlist: { path: deps.legacyPlistPath, present: deps.exists(deps.legacyPlistPath) },
    app: {
      ...app,
      localNetworkUsage: usage !== null && usage.trim().length > 0,
      servicePlist: deps.exists(join(deps.appPath, "Contents", "Library", "LaunchAgents", `${APP_SERVICE_LABEL}.plist`)),
    },
    leadAgent,
    lastInstall,
  };
}

const PATH_TEXT: Record<ServicePath, string> = {
  app_service: "App service: launchd starts the Bytezard Lead app itself (SMAppService). Privacy permissions belong to Bytezard Lead.",
  legacy_plist: "Old plist: launchd starts the runtime's lead-agent from ~/Library/LaunchAgents. Privacy permissions belong to lead-agent.",
  both: "Both are loaded: the App service and the old plist. Only one should run; run the App again to finish the switch.",
  none: "No background service is loaded.",
};

/** 给人看的几行。用户目录写成 ~。 */
export function formatServiceIdentity(id: ServiceIdentity, home: string = homedir()): string {
  const tilde = (text: string) => (home ? text.split(home).join("~") : text);
  const code = (name: string, c: CodeIdentity) => c.present
    ? [
      `${name}: ${tilde(c.path)}`,
      `  identifier ${c.identifier ?? "-"}, ${c.authority ? `authority "${c.authority}"` : `signature ${c.signature ?? "-"}`}, team ${c.teamIdentifier ?? "-"}`,
      `  requirement ${c.requirement ?? "-"}`,
    ]
    : [`${name}: ${tilde(c.path)} is missing`];
  const lines = [
    `path: ${id.path} — ${PATH_TEXT[id.path]}`,
    ...id.jobs.map((job) => `launchd ${job.label}: ${job.loaded ? `loaded, pid ${job.pid ?? "-"}, program ${tilde(job.program ?? "-")}` : "not loaded"}`),
    `old plist ${tilde(id.legacyPlist.path)}: ${id.legacyPlist.present ? "present" : "absent"}`,
    ...code("app", id.app),
    `  local network purpose (NSLocalNetworkUsageDescription): ${id.app.localNetworkUsage ? "yes" : "no"}; service plist in the app: ${id.app.servicePlist ? "yes" : "no"}`,
    ...code("lead-agent", id.leadAgent),
    id.lastInstall.launchd
      ? `last install (${id.lastInstall.version ?? "?"}, ${id.lastInstall.launchd.at ?? "?"}): launchd ${id.lastInstall.launchd.state}`
        + `${id.lastInstall.launchd.code ? ` [${id.lastInstall.launchd.code}]` : ""} — ${tilde(id.lastInstall.launchd.message)}`
      : "last install: no record",
  ];
  return `${lines.join("\n")}\n`;
}
