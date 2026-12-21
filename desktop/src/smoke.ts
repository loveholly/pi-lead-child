// 打包产物的启动冒烟（工单 #810）：设了 BYTEZARD_SHELL_SMOKE=<目录> 时，App 照常打开、连后台服务，然后把结果写进
// <目录>/result.json、把窗口截图存成 <目录>/window.png，再退出。CI 在 xvfb 里用它证明桌面端能启动、能连上 daemon，
// 截图就是交付附的截图（.github/workflows/release-linux.yml）。
//   退出码 0：打开了网关的网页；3：停在安装页（服务没装、没起来）；2：等了 timeoutMs 也没有结果。
//   退出码只说 App 停在哪一页，判不判通过由冒烟脚本按期望的 outcome 定（scripts/linux/e2e/desktop-smoke.sh）。
// 写完结果以后 App 再停留 SMOKE_HOLD_MS 才退出：冒烟脚本这时从窗口外面再截一张整屏（App 自己截不到时也有图）。
// 环境变量只给出写结果的目录，App 的行为不变。
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const SMOKE_ENV = "BYTEZARD_SHELL_SMOKE";
export const SMOKE_EXIT = { gateway: 0, timeout: 2, installPage: 3 } as const;
export const SMOKE_HOLD_MS = 8_000;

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
  isVisible?(): boolean;
  show?(): void;
  getTitle(): string;
  webContents: { getURL(): string; capturePage(): Promise<{ toPNG(): Buffer; isEmpty?(): boolean }> };
}

/**
 * 截到一张有内容的图。窗口在 ready-to-show 以前是隐藏的，服务没装时 App 几秒就有结果，那时窗口可能还没画出来：
 * 截出来是空图，或者 capturePage 直接报错（例如「Current display surface not available for capture」）。
 * 所以先让窗口显示出来；空图和报错都隔一会儿再截，最多 tries 次。一直不行时返回最后一个原因。
 */
export async function captureWindow(window: SmokeWindow, tries = 20, waitMs = 500): Promise<{ png: Buffer | null; error: string | null }> {
  if (window.isVisible && !window.isVisible()) window.show?.();
  let error: string | null = null;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    if (window.isDestroyed()) return { png: null, error: "the window was closed" };
    try {
      const image = await window.webContents.capturePage();
      const png = image.toPNG();
      if (!image.isEmpty?.() && png.length > 0) return { png, error: null };
      error = "the window stayed empty";
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    }
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
  return { png: null, error };
}

/** 截图并写下结果。窗口没了、或者一直截不到图时只写结果，原因写进 capture-error.txt。 */
export async function writeSmokeResult(
  dir: string, result: Omit<SmokeResult, "url" | "title">, window: SmokeWindow | null, capture: typeof captureWindow = captureWindow,
): Promise<void> {
  mkdirSync(dir, { recursive: true });
  let url: string | null = null;
  let title: string | null = null;
  if (window && !window.isDestroyed()) {
    url = window.webContents.getURL();
    title = window.getTitle();
    const shot = await capture(window);
    if (shot.png) writeFileSync(join(dir, "window.png"), shot.png);
    else writeFileSync(join(dir, "capture-error.txt"), `${shot.error ?? "no image"}\n`);
  } else {
    writeFileSync(join(dir, "capture-error.txt"), "there was no window\n");
  }
  writeFileSync(join(dir, "result.json"), `${JSON.stringify({ ...result, url, title }, null, 2)}\n`);
}
