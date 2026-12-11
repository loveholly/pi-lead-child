// 首次安装和再次打开（docs/desktop/macos-desktop-design.md 第 4.2 节）。壳只做第 1、2 步（移到「应用程序」、解出运行包），
// 其余交给运行包里的 `ops.mjs desktop-install`，按它每行一个 JSON 的进度更新安装页。
//
//   再次打开：运行包不比已装的新，launchd 的 plist 指向这份 App 的 <安装根>/current，并且 plc.sock 回答 status
//            → 直接打开网关，不重新安装。顺手在后台重新读一次登录 shell 的 PATH（设计第 5.1 节：安装时和每次打开 App 时）。
//            plist 指向别处（开发 checkout、接管回滚以后）时走 desktop-install，它会接管（设计第 12.7 节）。
//   首次安装：解包（运行包比已装的新时才解）→ desktop-install → 拿到 gatewayUrl。
//            desktop-install 遇到存量安装时先自动接管（设计第 12 节），进度显示在「接手已有的数据和设置」一行。
//
// 每一步都可以重做：解包从 .partial 从头来，desktop-install 本身是幂等的。所以「重试」就是整个流程再跑一遍。
// 壳自己的步骤失败时也写进 <安装根>/install-state.json（第 4.3 节）；desktop-install 的步骤由它自己写。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { answerAppServiceRequest, type AppService } from "./app-service.js";
import { daemonStatusOver, loopbackGatewayUrl, type DaemonStatus } from "./daemon-status.js";
import type { Locale } from "./locale.js";
import { runtimeCommand, type ShellPaths } from "./paths.js";
import { execFile as realExecFile, spawnLines as realSpawnLines, type ExecFile, type LineProcess, type SpawnLines } from "./process.js";
import {
  installedVersion, needsUnpack, unpackRuntime, UnpackError, type BundledRuntime,
} from "./runtime-bundle.js";
import { shellMessages } from "./shell.messages.js";

export const INSTALL_STEPS = ["unpack", "takeover", "service", "start"] as const;
export type InstallStepId = typeof INSTALL_STEPS[number];
export type InstallStepState = "pending" | "running" | "done" | "skipped" | "failed";

export interface InstallProgress {
  stage: "working" | "failed" | "ready";
  steps: Record<InstallStepId, InstallStepState>;
  /** desktop-install 最近一步的说明（它按 --locale 写好了）。 */
  detail: string | null;
  /** 显示「接下来 macOS 会提示添加了后台项目」：服务还没设置好时。 */
  backgroundNotice: boolean;
  error: { code: string; message: string } | null;
  gatewayUrl: string | null;
  /**
   * 「接手」一行写什么（设计第 7.5.2 节）：takeover 是接管别的安装（第 12 节情况 A、B），upgrade 是换版本时备份、重启
   * （情况 C）。desktop-install 的 detect 一步说了是哪种。不重启的更新跳过这一行，不显示。
   */
  takeoverKind: "takeover" | "upgrade" | null;
}

// desktop-install 的步骤归到安装页的几行里（设计第 4.1、12.7 节的样子）。「接手」一行只在接管时出现。
const OPS_STEP_GROUP: Record<string, InstallStepId> = {
  preflight: "service",
  detect: "service",
  takeover: "takeover",
  login_shell_path: "service",
  launchd: "service",
  supervisor: "start",
  daemon: "start",
  done: "start",
};

export interface InstallDeps {
  paths: ShellPaths;
  /** App 带的运行包；开发时没有打包产物为 null。 */
  bundled: BundledRuntime | null;
  locale: Locale;
  execFile?: ExecFile;
  spawnLines?: SpawnLines;
  daemonStatus?: DaemonStatus;
  /** launchd 的 supervisor plist 指向这份 App 的 <安装根>/current。缺省读 paths.supervisorPlist。 */
  serviceUsesThisRuntime?(): boolean;
  now?(): Date;
  /** 记一行日志：解包用了多久、复用了什么（设计第 7.5.4 节）。 */
  log?(line: string): void;
  /** App 的图标文件：解包时设成 bin/lead-agent 的访达图标（runtime-bundle.ts 的 setAgentIcon）。 */
  icon?: string | null;
  /**
   * 后台服务由 App 用 SMAppService 注册（工单 #541，app-service.ts）。给了时 desktop-install 带 --service app，
   * 注册请求在这里回答。打包好的 App 才有；从仓库运行时为 null，照旧写 ~/Library/LaunchAgents 里的 plist。
   */
  appService?: AppService | null;
}

export interface InstallOptions {
  /** 上一次 desktop-install 说运行包坏了（release_invalid）：这次重新解包，不管版本。 */
  forceUnpack?: boolean;
}

function initialProgress(): InstallProgress {
  return {
    stage: "working",
    steps: { unpack: "pending", takeover: "pending", service: "pending", start: "pending" },
    detail: null,
    backgroundNotice: false,
    error: null,
    gatewayUrl: null,
    takeoverKind: null,
  };
}

/** 壳自己的一步失败：记进 install-state.json，和 desktop-install 写的形状一样，App 下次打开和诊断信息都能看到。 */
export function recordShellFailure(paths: Pick<ShellPaths, "installRoot" | "installStateFile">, step: string, code: string, message: string, at: Date): void {
  const time = at.toISOString();
  const state = {
    version: 1,
    root: null,
    startedAt: time,
    updatedAt: time,
    outcome: "failed",
    steps: { [step]: { state: "failed", at: time, message, code } },
    lastError: { step, at: time, code, message },
  };
  try {
    mkdirSync(paths.installRoot, { recursive: true });
    const temp = `${paths.installStateFile}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(temp, paths.installStateFile);
  } catch {
    // 写不下（例如磁盘满了）不影响安装页显示错误。
  }
}

/** plist 的 WorkingDirectory 是这份 App 的 current（packages/supervisor 的 plistWorkingDirectory 写的那一行）。 */
export function plistUsesRuntime(paths: Pick<ShellPaths, "supervisorPlist" | "current">): boolean {
  let xml: string;
  try {
    xml = readFileSync(paths.supervisorPlist, "utf8");
  } catch {
    return false;
  }
  const match = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(xml);
  if (!match) return false;
  const cwd = match[1]!.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return resolve(cwd) === resolve(paths.current);
}

interface OpsEvent {
  step: string;
  state: string;
  message: string;
  code?: string;
  gatewayUrl?: string;
  takeover?: string;
}

function parseOpsEvent(line: string): OpsEvent | null {
  try {
    const value = JSON.parse(line) as Record<string, unknown>;
    if (typeof value.step !== "string" || typeof value.state !== "string" || typeof value.message !== "string") return null;
    return {
      step: value.step,
      state: value.state,
      message: value.message,
      ...(typeof value.code === "string" ? { code: value.code } : {}),
      ...(typeof value.gatewayUrl === "string" ? { gatewayUrl: value.gatewayUrl } : {}),
      ...(typeof value.takeover === "string" ? { takeover: value.takeover } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * desktop-install 的参数（docs/desktop/runtime-bundle.md「desktop-install 的进度输出」）。--root 正好是 <安装根>/current。
 * fingerprint 是 App 算的后台服务指纹（app-service.ts 的 serviceFingerprint），只和 --service app 一起传。
 */
export function desktopInstallArgs(
  paths: Pick<ShellPaths, "current">, locale: Locale, appService = false, fingerprint: string | null = null,
): { file: string; args: string[] } {
  const command = runtimeCommand(paths.current);
  const service = appService ? ["--service", "app", ...(fingerprint ? ["--app-service-fingerprint", fingerprint] : [])] : [];
  return {
    file: command.node,
    args: [command.ops, "desktop-install", "--root", paths.current, "--locale", locale, "--progress-json", ...service],
  };
}

/** desktop-install 上次注册后台服务时记下的指纹（install-state.json 的 appServiceFingerprint）。没有时为 null。 */
export function registeredFingerprint(paths: Pick<ShellPaths, "installStateFile">): string | null {
  try {
    const value = (JSON.parse(readFileSync(paths.installStateFile, "utf8")) as { appServiceFingerprint?: unknown }).appServiceFingerprint;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

/**
 * 后台服务已经跑在这份 App 的运行包上：App 注册的服务开着、没有旧 plist（工单 #541），或者旧 plist 指向这份 App 的
 * <安装根>/current（App 注册失败、退回旧方式时也是这样）。
 * fingerprint 是这份 App 的后台服务指纹：和上次注册时记下的不同（App 换了启动器或者 plist）时为 false，App 要跑一次
 * desktop-install 重新注册。服务这时还在跑，但下次 launchd 拉起它（例如重启 Mac）时 macOS 会拒绝新程序。
 */
export function serviceUsesRuntime(
  paths: Pick<ShellPaths, "supervisorPlist" | "current" | "installStateFile">, appService: AppService | null, fingerprint: string | null = null,
): boolean {
  if (appService && !existsSync(paths.supervisorPlist)) {
    if (fingerprint !== null && registeredFingerprint(paths) !== fingerprint) return false;
    try {
      return appService.status() === "enabled";
    } catch {
      return false;
    }
  }
  return plistUsesRuntime(paths);
}

export async function runInstall(deps: InstallDeps, onProgress: (progress: InstallProgress) => void, options: InstallOptions = {}): Promise<InstallProgress> {
  const m = shellMessages(deps.locale);
  const execFile = deps.execFile ?? realExecFile;
  const spawnLines = deps.spawnLines ?? realSpawnLines;
  const daemonStatus = deps.daemonStatus ?? daemonStatusOver(deps.paths.daemonSocket);
  const appService = deps.appService ?? null;
  // 这份 App 的后台服务指纹，算一次（codesign 要几十毫秒）。
  const fingerprint = appService?.fingerprint?.() ?? null;
  const serviceUsesThisRuntime = deps.serviceUsesThisRuntime ?? (() => serviceUsesRuntime(deps.paths, appService, fingerprint));
  const now = () => deps.now?.() ?? new Date();
  const progress = initialProgress();
  const emit = () => onProgress(structuredClone(progress));
  const fail = (step: InstallStepId, code: string, message: string): InstallProgress => {
    progress.steps[step] = "failed";
    progress.stage = "failed";
    progress.backgroundNotice = false;
    progress.error = { code, message };
    emit();
    return progress;
  };

  const installed = installedVersion(deps.paths);
  const unpack = options.forceUnpack ? deps.bundled !== null : needsUnpack(deps.bundled, installed);

  // ── 再次打开 ──
  if (!unpack) {
    const status = serviceUsesThisRuntime() ? await daemonStatus(3_000) : null;
    if (status) {
      if (installed !== null) {
        const command = runtimeCommand(deps.paths.current);
        void execFile(command.node, [command.ops, "login-shell-path"], { timeoutMs: 30_000 }).catch(() => {});
      }
      for (const step of INSTALL_STEPS) progress.steps[step] = step === "takeover" ? "skipped" : "done";
      progress.stage = "ready";
      progress.gatewayUrl = status.gatewayUrl;
      emit();
      return progress;
    }
    if (installed === null) {
      recordShellFailure(deps.paths, "unpack", "runtime_missing", m.errors.runtimeMissing, now());
      return fail("unpack", "runtime_missing", m.errors.runtimeMissing);
    }
  }

  // ── 解包 ──
  if (unpack && deps.bundled) {
    progress.steps.unpack = "running";
    emit();
    const started = Date.now();
    try {
      const result = await unpackRuntime({ bundled: deps.bundled, paths: deps.paths, execFile, icon: deps.icon ?? null });
      deps.log?.(`unpacked ${deps.bundled.version} in ${Date.now() - started} ms: ${JSON.stringify(result)}`);
    } catch (error) {
      const code = error instanceof UnpackError ? error.code : "unpack_failed";
      const reason = error instanceof Error ? error.message : String(error);
      const message = code === "disk_full" ? m.errors.diskFull
        : code === "runtime_invalid" ? m.errors.runtimeInvalid(reason)
        : m.errors.unpackFailed(reason);
      recordShellFailure(deps.paths, "unpack", code, message, now());
      return fail("unpack", code, message);
    }
  }
  progress.steps.unpack = "done";

  // ── desktop-install ──
  progress.steps.service = "running";
  progress.backgroundNotice = true;
  emit();
  let failed: OpsEvent | null = null;
  let gatewayUrl: string | null = null;
  let devInstall = false;
  let stderr = "";
  const { file, args } = desktopInstallArgs(deps.paths, deps.locale, appService !== null, fingerprint);
  // 回答在进程对象拿到以前就可能要写（假的进程同步地交出行）：先排着，拿到以后再写。
  let child: LineProcess | null = null;
  const queued: string[] = [];
  const answerBack = (text: string) => (child ? child.write(text) : queued.push(text));
  child = spawnLines(file, args, (line) => {
    // desktop-install 要 App 注册后台服务（--service app）：回答它，不当成进度。
    const answer = appService ? answerAppServiceRequest(line, appService) : null;
    if (answer) {
      answerBack(answer);
      return;
    }
    const event = parseOpsEvent(line);
    if (!event) return;
    const group = OPS_STEP_GROUP[event.step];
    if (!group) return;
    progress.detail = event.message;
    if (event.code === "dev_install_detected") devInstall = true;
    if (event.step === "detect" && event.takeover) progress.takeoverKind = event.takeover === "upgrade" ? "upgrade" : "takeover";
    if (event.state === "failed") {
      failed = event;
      return;
    }
    // 接管：「接手」一行在做时，「设置后台服务」一行等着；接管完了再接着做。
    if (group === "takeover") {
      progress.steps.takeover = event.state === "running" ? "running" : event.state === "done" ? "done" : "skipped";
      progress.steps.service = event.state === "running" ? "pending" : "running";
    }
    if (group === "start") {
      progress.steps.service = "done";
      progress.backgroundNotice = false;
      if (progress.steps.start === "pending") progress.steps.start = "running";
    }
    if (event.step === "launchd" && event.state === "done") progress.backgroundNotice = false;
    if (event.step === "done") gatewayUrl = loopbackGatewayUrl(event.gatewayUrl);
    emit();
  }, (text) => {
    stderr = `${stderr}${text}`.slice(-4_000);
  });
  for (const text of queued.splice(0)) child.write(text);
  const exitCode = await child.exitCode;

  const failure = failed as OpsEvent | null;
  if (failure) return fail(OPS_STEP_GROUP[failure.step] ?? "service", failure.code ?? "unexpected", failure.message);
  if (exitCode === 0 && gatewayUrl) {
    if (progress.steps.takeover === "pending") progress.steps.takeover = "skipped";
    progress.steps.service = "done";
    progress.steps.start = "done";
    progress.stage = "ready";
    progress.backgroundNotice = false;
    progress.gatewayUrl = gatewayUrl;
    emit();
    return progress;
  }
  if (exitCode === 0 && devInstall) return fail("start", "dev_not_running", m.errors.devNotRunning);
  const reason = stderr.trim().split("\n").slice(-3).join(" ").trim() || (exitCode === null ? "" : `exit code ${exitCode}`);
  return fail(progress.steps.start === "pending" ? "service" : "start", "unexpected", m.errors.installStopped(reason || m.errors.noReason));
}

/** 「复制诊断信息」：运行包里的 ops.mjs doctor（不输出密钥），再附上 install-state.json。 */
export async function collectDiagnostics(paths: ShellPaths, read: (path: string) => string | null, execFile: ExecFile = realExecFile): Promise<string> {
  const parts: string[] = [];
  const command = runtimeCommand(paths.current);
  try {
    const result = await execFile(command.node, [command.ops, "doctor"], { timeoutMs: 30_000 });
    parts.push(`$ ops.mjs doctor\n${result.stdout}${result.stderr}`.trim());
  } catch (error) {
    const out = error as { stdout?: unknown; stderr?: unknown; message?: unknown };
    // doctor 有检查不通过时退出码是 1，输出照样有用。
    parts.push(`$ ops.mjs doctor\n${String(out.stdout ?? "")}${String(out.stderr ?? "")}${out.stdout || out.stderr ? "" : String(out.message ?? "")}`.trim());
  }
  parts.push(`$ cat install-state.json\n${read(paths.installStateFile) ?? "(none)"}`);
  return `${parts.join("\n\n")}\n`;
}
