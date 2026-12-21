// 打包产物的启动冒烟（工单 #810）：设了 BYTEZARD_SHELL_SMOKE=<目录> 时，App 照常打开、连后台服务，然后把结果写进
// <目录>/result.json、把窗口截图存成 <目录>/window.png，再退出。CI 在 xvfb 里用它证明桌面端能启动、能连上 daemon，
// 截图就是交付附的截图（.github/workflows/release-linux.yml）。
//   退出码 0：打开了网关的网页；3：停在安装页（服务没装、没起来）；2：等了 timeoutMs 也没有结果。
// 环境变量只给出写结果的目录，App 的行为不变。
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const SMOKE_ENV = "BYTEZARD_SHELL_SMOKE";
export const SMOKE_EXIT = { gateway: 0, timeout: 2, installPage: 3 } as const;

export interface SmokeResult {
  outcome: "gateway" | "install_page" | "timeout";
  gatewayUrl: string | null;
  /** 截图时窗口里的网址和标题。 */
  url: string | null;
  title: string | null;
  error: { code: string; message: string } | null;
  platform: NodeJS.Platform;
  version: string;
}

/** 冒烟结果写到哪个目录。没设、或者不是绝对路径时不做冒烟。 */
export function smokeDir(env: NodeJS.ProcessEnv): string | null {
  const dir = env[SMOKE_ENV]?.trim();
  return dir && isAbsolute(dir) ? dir : null;
}

export interface SmokeWindow {
  isDestroyed(): boolean;
  getTitle(): string;
  webContents: { getURL(): string; capturePage(): Promise<{ toPNG(): Buffer }> };
}

/** 截图并写下结果。窗口没了时只写结果。 */
export async function writeSmokeResult(dir: string, result: Omit<SmokeResult, "url" | "title">, window: SmokeWindow | null): Promise<void> {
  mkdirSync(dir, { recursive: true });
  let url: string | null = null;
  let title: string | null = null;
  if (window && !window.isDestroyed()) {
    url = window.webContents.getURL();
    title = window.getTitle();
    try {
      writeFileSync(join(dir, "window.png"), (await window.webContents.capturePage()).toPNG());
    } catch (error) {
      writeFileSync(join(dir, "capture-error.txt"), `${error instanceof Error ? error.message : String(error)}\n`);
    }
  }
  writeFileSync(join(dir, "result.json"), `${JSON.stringify({ ...result, url, title }, null, 2)}\n`);
}
