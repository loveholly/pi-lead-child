// App 用 SMAppService 注册后台服务（工单 #541）。Electron 的 app.setLoginItemSettings({ type: "agentService" }) 调的就是
// SMAppService.agent(plistName:)：plist 要在 App 的 Contents/Library/LaunchAgents/ 下面（Apple 的 SMAppService 文档）。
// 后台服务这样注册以后，launchd 拉起的是 App 自己的程序，daemon 和它拉起的命令在「本地网络」等隐私设置、
// 「登录项」和通知里都只显示「Bytezard Lead」（docs/desktop/privacy-permissions.md）。
//
// desktop-install（运行包里的 ops.mjs，App 的子进程）不能自己调 SMAppService：它按行把请求写到 stdout，
// App 在这里执行，把结果写回它的 stdin（packages/supervisor 的 app-service-link.ts 是另一头）。
import type * as ElectronModule from "electron";
import { SUPERVISOR_LABEL } from "./paths.js";

/** App 包里 plist 的文件名（Contents/Library/LaunchAgents/ 下）。 */
export const APP_SERVICE_PLIST = `${SUPERVISOR_LABEL}.plist`;

/** 和 packages/supervisor 的 AppServiceStatus 一样：Electron 的 status，连字符换成下划线。 */
export type AppServiceStatus = "enabled" | "requires_approval" | "not_registered" | "not_found";

export interface AppService {
  status(): AppServiceStatus;
  register(): AppServiceStatus;
  unregister(): AppServiceStatus;
}

type LoginItemApp = Pick<typeof ElectronModule.app, "getLoginItemSettings" | "setLoginItemSettings">;

const STATUSES: readonly AppServiceStatus[] = ["enabled", "requires_approval", "not_registered", "not_found"];

export function normalizeStatus(value: unknown): AppServiceStatus {
  const status = typeof value === "string" ? value.replace(/-/g, "_") : "";
  return (STATUSES as readonly string[]).includes(status) ? status as AppServiceStatus : "not_found";
}

/**
 * 打包好的 App 才有 Contents/Library/LaunchAgents/ 里的 plist；从仓库运行（开发）时为 null，desktop-install 照旧写
 * ~/Library/LaunchAgents 里的 plist。
 */
export function electronAppService(app: LoginItemApp, packaged: boolean, platform: NodeJS.Platform = process.platform): AppService | null {
  if (!packaged || platform !== "darwin") return null;
  const options = { type: "agentService", serviceName: APP_SERVICE_PLIST } as const;
  const status = () => normalizeStatus((app.getLoginItemSettings(options) as { status?: unknown }).status);
  return {
    status,
    register: () => {
      app.setLoginItemSettings({ ...options, openAtLogin: true });
      return status();
    },
    unregister: () => {
      app.setLoginItemSettings({ ...options, openAtLogin: false });
      return status();
    },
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
