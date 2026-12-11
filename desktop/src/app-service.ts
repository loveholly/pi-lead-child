// App 用 SMAppService 注册后台服务（工单 #541）。Electron 的 app.setLoginItemSettings({ type: "agentService" }) 调的就是
// SMAppService.agent(plistName:)：plist 要在 App 的 Contents/Library/LaunchAgents/ 下面（Apple 的 SMAppService 文档）。
// 后台服务这样注册以后，launchd 拉起的是 App 自己的程序，daemon 和它拉起的命令在「本地网络」等隐私设置、
// 「登录项」和通知里都只显示「Bytezard Lead」（docs/desktop/privacy-permissions.md）。
//
// desktop-install（运行包里的 ops.mjs，App 的子进程）不能自己调 SMAppService：它按行把请求写到 stdout，
// App 在这里执行，把结果写回它的 stdin（packages/supervisor 的 app-service-link.ts 是另一头）。
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type * as ElectronModule from "electron";
import { APP_SERVICE_LABEL } from "./paths.js";

/** App 包里 plist 的文件名（Contents/Library/LaunchAgents/ 下）。 */
export const APP_SERVICE_PLIST = `${APP_SERVICE_LABEL}.plist`;

/** 和 packages/supervisor 的 AppServiceStatus 一样：Electron 的 status，连字符换成下划线。 */
export type AppServiceStatus = "enabled" | "requires_approval" | "not_registered" | "not_found";

export interface AppService {
  status(): AppServiceStatus;
  register(): AppServiceStatus;
  unregister(): AppServiceStatus;
  /** 后台服务的指纹（serviceFingerprint）。算不出时为 null。 */
  fingerprint?(): string | null;
}

/**
 * 后台服务的启动器：plist 的 BundleProgram，App 包里的 Contents/MacOS/service-launcher（desktop/native/service-launcher.c）。
 * 它只 exec App 自己的程序。macOS 按 BundleProgram 的 cdhash 认后台服务（App 没有 Team ID）；启动器的字节不随 App 的
 * 版本变，App 更新以后 launchd 照样能拉起服务（docs/desktop/privacy-permissions.md，2026-12-11 实测）。
 */
export const SERVICE_LAUNCHER = "service-launcher";

/** 后台服务指纹的样子，和 packages/supervisor 的 isAppServiceFingerprint 一样（壳不 import 后端的包）。 */
const FINGERPRINT = /^[0-9a-f]{40,64}:[0-9a-f]{64}$/;

export type RunCaptured = (file: string, args: string[]) => string;

/** 运行一个命令，返回 stdout 和 stderr 合在一起（codesign -d 写在 stderr）。最多 8 秒。 */
function runCaptured(file: string, args: string[]): string {
  const result = spawnSync(file, args, { encoding: "utf8", timeout: 8_000, maxBuffer: 1024 * 1024 });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

/**
 * 后台服务的指纹：plist 的 BundleProgram 的 cdhash，冒号，plist 的 SHA-256。contents 是 App 包的 Contents 目录。
 * desktop-install 记下注册时的指纹；指纹变了（换了启动器、改了 plist），服务在跑也要重新注册，否则下一次 launchd 拉起
 * 服务（例如重启 Mac）时 macOS 拒绝新程序。plist 读不了、BundleProgram 不在 Contents/MacOS/ 里、codesign 读不出 cdhash
 * 时为 null。
 */
export function serviceFingerprint(
  contents: string, read: (path: string) => Buffer = readFileSync, run: RunCaptured = runCaptured,
): string | null {
  try {
    const plist = read(join(contents, "Library", "LaunchAgents", APP_SERVICE_PLIST));
    const program = /<key>BundleProgram<\/key>\s*<string>([^<]+)<\/string>/.exec(plist.toString("utf8"))?.[1];
    const name = program?.startsWith("Contents/MacOS/") ? program.slice("Contents/MacOS/".length) : "";
    if (!/^[A-Za-z0-9 ._-]+$/.test(name) || name === "." || name === "..") return null;
    const cdhash = /^CDHash=([0-9a-f]+)$/m.exec(run("/usr/bin/codesign", ["-d", "--verbose=3", join(contents, "MacOS", name)]))?.[1];
    const fingerprint = `${cdhash ?? ""}:${createHash("sha256").update(plist).digest("hex")}`;
    return FINGERPRINT.test(fingerprint) ? fingerprint : null;
  } catch {
    return null;
  }
}

type LoginItemApp = Pick<typeof ElectronModule.app, "getLoginItemSettings" | "setLoginItemSettings">;

const STATUSES: readonly AppServiceStatus[] = ["enabled", "requires_approval", "not_registered", "not_found"];

export function normalizeStatus(value: unknown): AppServiceStatus {
  const status = typeof value === "string" ? value.replace(/-/g, "_") : "";
  return (STATUSES as readonly string[]).includes(status) ? status as AppServiceStatus : "not_found";
}

/**
 * 注册没成功时，系统日志里 smd、backgroundtaskmanagementd 说了什么（只取提到 bytezard 的最后几行）。
 * Electron 的 setLoginItemSettings 注册失败时不返回错误，只在 App 自己的日志里记一行；v1.16.3（2026-11-30）只拿到
 * 「not_registered」，原因要另外去翻系统日志。这里在 App 进程里读（不在沙箱里），最多 8 秒。读不到时为空。
 */
export function smAppServiceLogReason(run: (file: string, args: string[]) => string = defaultRun): string {
  try {
    const out = run("/usr/bin/log", [
      "show", "--last", "30s", "--style", "compact",
      "--predicate", 'process == "smd" OR process == "backgroundtaskmanagementd" OR subsystem == "com.apple.xpc.launchd"',
    ]);
    return out.split("\n").filter((line) => /bytezard/i.test(line)).slice(-6).map((line) => line.trim().slice(0, 300)).join("\n");
  } catch {
    return "";
  }
}

function defaultRun(file: string, args: string[]): string {
  return execFileSync(file, args, { encoding: "utf8", timeout: 8_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * 打包好的 App 才有 Contents/Library/LaunchAgents/ 里的 plist；从仓库运行（开发）时为 null，desktop-install 照旧写
 * ~/Library/LaunchAgents 里的 plist。
 * register 没注册上（状态既不是 enabled 也不是 requires_approval）时抛错，错误里带系统日志给的原因。
 */
export function electronAppService(
  app: LoginItemApp, packaged: boolean, platform: NodeJS.Platform = process.platform, diagnose: () => string = smAppServiceLogReason,
  fingerprint: () => string | null = () => serviceFingerprint(dirname(dirname(process.execPath))),
): AppService | null {
  if (!packaged || platform !== "darwin") return null;
  const options = { type: "agentService", serviceName: APP_SERVICE_PLIST } as const;
  const status = () => normalizeStatus((app.getLoginItemSettings(options) as { status?: unknown }).status);
  return {
    status,
    register: () => {
      app.setLoginItemSettings({ ...options, openAtLogin: true });
      const after = status();
      if (after === "enabled" || after === "requires_approval") return after;
      const reason = diagnose();
      throw new Error(`SMAppService did not register ${APP_SERVICE_PLIST} (status: ${after})${reason ? `:\n${reason}` : ""}`);
    },
    unregister: () => {
      app.setLoginItemSettings({ ...options, openAtLogin: false });
      return status();
    },
    fingerprint,
  };
}

/**
 * 回答 desktop-install 写来的一行请求。不是请求时返回 null（进度行照旧交给安装页）。
 * 回答一定带同一个 id；出错时 ok=false，error 是原因。
 */
export function answerAppServiceRequest(line: string, service: AppService | null): string | null {
  let request: Record<string, unknown>;
  try {
    request = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (request.request !== "app_service" || typeof request.id !== "number") return null;
  const reply = (body: Record<string, unknown>) => `${JSON.stringify({ reply: "app_service", id: request.id, ...body })}\n`;
  if (!service) return reply({ ok: false, error: "this copy of Bytezard Lead cannot register a background service" });
  try {
    const action = request.action;
    const status = action === "status" ? service.status()
      : action === "register" ? service.register()
      : action === "unregister" ? service.unregister()
      : null;
    return status === null ? reply({ ok: false, error: `unknown action: ${String(action)}` }) : reply({ ok: true, status });
  } catch (error) {
    return reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
}
