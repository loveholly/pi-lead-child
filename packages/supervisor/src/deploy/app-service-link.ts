// desktop-install 经 App 注册后台服务（工单 #541）。SMAppService 只有 App 自己能调；desktop-install 是 App 拉起的
// 子进程（ops.mjs desktop-install --service app），两边用按行的 JSON 说话：
//   desktop-install → App（stdout，和进度行混在一起，进度行有 step，请求行没有）：
//     {"request":"app_service","id":1,"action":"status"|"register"|"unregister"}
//   App → desktop-install（stdin）：
//     {"reply":"app_service","id":1,"ok":true,"status":"enabled"}
//     {"reply":"app_service","id":1,"ok":false,"error":"…"}
// status 是 Electron getLoginItemSettings 的 status，App 把连字符换成下划线（requires-approval → requires_approval）。
import { execFile } from "node:child_process";
import type { AppServiceStatus, DesktopAppService } from "./desktop-install.js";

export const APP_SERVICE_REQUEST = "app_service";
export type AppServiceAction = "status" | "register" | "unregister";
const STATUSES: readonly AppServiceStatus[] = ["enabled", "requires_approval", "not_registered", "not_found"];
/** App 没回答时等多久。注册时 macOS 可能要几秒。 */
export const APP_SERVICE_REPLY_TIMEOUT_MS = 60_000;

export interface AppServiceLinkOptions {
  /** 写一行到 App（stdout）。 */
  write(line: string): void;
  /** App 写来的行（stdin）。 */
  onLine(listener: (line: string) => void): void;
  timeoutMs?: number;
}

/** 经 App 调 SMAppService。App 回答出错、回答认不出、超时都抛错。 */
export function appServiceLink(o: AppServiceLinkOptions): DesktopAppService {
  let next = 1;
  const pending = new Map<number, { resolve(status: AppServiceStatus): void; reject(error: Error): void; timer: NodeJS.Timeout }>();
  o.onLine((line) => {
    let reply: Record<string, unknown>;
    try {
      reply = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (reply.reply !== APP_SERVICE_REQUEST || typeof reply.id !== "number") return;
    const waiting = pending.get(reply.id);
    if (!waiting) return;
    pending.delete(reply.id);
    clearTimeout(waiting.timer);
    if (reply.ok === true && typeof reply.status === "string" && (STATUSES as readonly string[]).includes(reply.status)) {
      waiting.resolve(reply.status as AppServiceStatus);
    } else {
      waiting.reject(new Error(typeof reply.error === "string" && reply.error ? reply.error : "the App did not register the background service"));
    }
  });
  const ask = (action: AppServiceAction) => new Promise<AppServiceStatus>((resolve, reject) => {
    const id = next++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`the App did not answer the ${action} request`));
    }, o.timeoutMs ?? APP_SERVICE_REPLY_TIMEOUT_MS);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    o.write(`${JSON.stringify({ request: APP_SERVICE_REQUEST, id, action })}\n`);
  });
  return { status: () => ask("status"), register: () => ask("register"), unregister: () => ask("unregister") };
}

/**
 * 以前的后台服务和 #541 实验留下的签名标识。切到 App 注册以后，它们在「隐私与安全性」里的授权没用了。
 * tccutil 只能按 bundle id 重置（tccutil(1)）；按路径记的条目（每个版本目录的 lead-agent）它清不掉，要用户手动删。
 */
export const LEGACY_TCC_IDENTIFIERS = ["com.bytezard.plc.agent", "com.bytezard.plc.probe", "com.bytezard.plc.probe.bare"] as const;

export type ExecFileFn = (file: string, args: string[]) => Promise<void>;

const defaultExecFile: ExecFileFn = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 10_000 }, (error) => (error ? reject(error) : resolve()));
});

/** tccutil reset All <标识>，每个都试，失败的跳过（没有这个条目时 tccutil 也报错）。参数用数组传，不经 shell。 */
export async function resetLegacyPrivacy(run: ExecFileFn = defaultExecFile): Promise<string[]> {
  const reset: string[] = [];
  for (const id of LEGACY_TCC_IDENTIFIERS) {
    try {
      await run("/usr/bin/tccutil", ["reset", "All", id]);
      reset.push(id);
    } catch {
      // 见上。
    }
  }
  return reset;
}
