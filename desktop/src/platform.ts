// 壳的平台层（工单 #810）：macOS 和 Linux 用同一套主进程、安装页和窗口策略，系统之间的差别都写在这里，main.ts 只问这里。
//
//                    macOS                                   Linux
//   后台服务         App 带运行包，解包后跑 desktop-install   install-linux.sh 装好的 systemd 用户服务，App 只连它、
//                    （install.ts）                           没在跑时拉起（linux-service.ts）
//   打开前           打包好的 App 要先移到「应用程序」        不用：install-linux.sh 放好位置，应用菜单里有入口
//   更新             App 自己换 .app（updater.ts）            install-linux.sh 一起更新服务和 App
//   通知             先请用户确认能显示（notification-check） 不用确认：Electron 走 libnotify，没有 macOS 的授权问题
//   菜单             macOS 的 App 菜单（角色、服务、隐藏）    窗口里的菜单栏：文件、编辑、显示、帮助
//   窗口图标         .app 的图标                              resources/icon.png（任务栏和 Alt-Tab 用）
import { existsSync } from "node:fs";
import { join } from "node:path";
import type * as ElectronModule from "electron";
import type { ShellPlatformId } from "./platform-id.js";

export { shellPlatformId, type ShellPlatformId } from "./platform-id.js";

type MenuTemplate = ElectronModule.MenuItemConstructorOptions[];

export interface MenuLabels {
  appName: string;
  checkForUpdates: string;
}

export interface ShellPlatform {
  id: ShellPlatformId;
  /** bundled：App 带运行包，自己装后台服务；installed：服务由安装脚本装好，App 只连它、拉起它。 */
  service: "bundled" | "installed";
  /** 打包好的 App 不在「应用程序」里时先请用户移过去。 */
  requiresApplicationsFolder: boolean;
  /** App 自己下载新版、换掉自己。 */
  selfUpdate: boolean;
  /** 订阅 daemon 的通知以前，先请用户确认测试通知能显示。 */
  confirmNotifications: boolean;
  menu(labels: MenuLabels, checkForUpdates: () => void): MenuTemplate;
  /** BrowserWindow 的 icon。resourcesDir 是打包后的 resources/。null 时用系统的缺省。 */
  windowIcon(resourcesDir: string, packaged: boolean): string | null;
}

const darwin: ShellPlatform = {
  id: "darwin",
  service: "bundled",
  requiresApplicationsFolder: true,
  selfUpdate: true,
  confirmNotifications: true,
  // 只用系统的菜单角色：菜单里的 App 名来自 Info.plist（Bytezard Lead），没有 Electron 缺省菜单里的帮助链接。
  // App 菜单照 appMenu 角色的顺序写出来，在「关于」下面加「检查更新…」（用户 2026-11-05）。
  menu: (labels, checkForUpdates) => [
    {
      label: labels.appName,
      submenu: [
        { role: "about" },
        { label: labels.checkForUpdates, click: checkForUpdates },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ],
  windowIcon: () => null,
};

const linux: ShellPlatform = {
  id: "linux",
  service: "installed",
  requiresApplicationsFolder: false,
  selfUpdate: false,
  confirmNotifications: false,
  // Linux 没有 App 菜单：退出放在「文件」里，关于和检查更新放在「帮助」里（GNOME、KDE 的习惯）。
  menu: (labels, checkForUpdates) => [
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    {
      role: "help",
      submenu: [
        { label: labels.checkForUpdates, click: checkForUpdates },
        { type: "separator" },
        { role: "about" },
      ],
    },
  ],
  // desktop-builder.yml 的 linux.extraResources 把图标放在 resources/icon.png。
  windowIcon: (resourcesDir, packaged) => {
    if (!packaged) return null;
    const icon = join(resourcesDir, "icon.png");
    return existsSync(icon) ? icon : null;
  },
};

export function shellPlatform(id: ShellPlatformId): ShellPlatform {
  return id === "linux" ? linux : darwin;
}
