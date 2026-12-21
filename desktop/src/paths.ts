// 壳用到的路径（docs/desktop/macos-desktop-design.md 第 1.1 节）。
// 壳不 import 后端的包，数据目录的规则在这里照 packages/core/src/config.ts 的 dataDir()、installRoot() 写一份：
// PLC_DATA_DIR 优先，缺省 macOS 是 ~/Library/Application Support/Bytezard Lead/，Linux 是 $XDG_DATA_HOME/bytezard-lead
// （缺省 ~/.local/share/bytezard-lead，packages/core 的 defaultDataDir）。desktop/test/paths.test.ts 拿这里的结果和
// core 的比，改了一处没改另一处会失败。core 在还没迁移的开发机上照旧用改名以前的目录；壳不跟：App 装在新目录里，
// desktop-install 自动把旧目录的数据搬过来（设计第 12 节）。
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ShellPlatformId } from "./platform-id.js";

/** supervisor 的 launchd label（packages/supervisor 的 LAUNCHD_LABEL；desktop/test/paths.test.ts 核对两处一致）。 */
export const SUPERVISOR_LABEL = "com.bytezard.plc.supervisor";
/**
 * App 用 SMAppService 注册的后台服务的 label（packages/supervisor 的 APP_SERVICE_LABEL；desktop/test/app-service.test.ts 核对）。
 * 不能和 SUPERVISOR_LABEL 一样：系统按 label 认后台项目，同一个 label 时 v1.16.3 注册失败、退回旧 plist（工单 #541）。
 */
export const APP_SERVICE_LABEL = "com.bytezard.plc.service";

export interface ShellPaths {
  /** 数据目录：plc.db、config.json、socket、logs。 */
  dataDir: string;
  /** 安装根：<数据目录>/runtime。 */
  installRoot: string;
  versionsDir: string;
  /** <安装根>/current：plist 和 desktop-install 都用这个路径，不用解开软链接以后的版本目录。 */
  current: string;
  /** Electron 的 userData：缓存和窗口状态放这里，不混进数据目录的根（设计第 1.1 节）。 */
  shellUserData: string;
  /** 上次记下的 Lead 名字，安装页的窗口标题用它。 */
  leadNameFile: string;
  /** 用户确认过能显示桌面通知的那一份 App（notification-check.ts）。 */
  notificationCheckFile: string;
  logsDir: string;
  daemonSocket: string;
  installStateFile: string;
  /** daemon 在发布模式写的回环自动配对口令（shell-pairing.ts）。 */
  shellPairingKeyFile: string;
  /** launchd 的 supervisor plist（packages/supervisor 的 plistPath()）。「再次打开」看它指不指向这份 App。 */
  supervisorPlist: string;
}

/** 没设 PLC_DATA_DIR 时的数据目录。和 packages/core 的 defaultDataDir 一样只按系统分，不按发行版分。 */
export function defaultShellDataDir(platform: ShellPlatformId, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === "linux") {
    const xdg = env.XDG_DATA_HOME?.trim();
    return join(xdg && isAbsolute(xdg) ? xdg : join(home, ".local", "share"), "bytezard-lead");
  }
  return join(home, "Library", "Application Support", "Bytezard Lead");
}

export function shellPaths(
  env: NodeJS.ProcessEnv = process.env, home: string = homedir(), platform: ShellPlatformId = "darwin",
): ShellPaths {
  const dataDir = env.PLC_DATA_DIR ?? defaultShellDataDir(platform, env, home);
  const installRoot = join(dataDir, "runtime");
  const shellUserData = join(dataDir, "shell");
  return {
    dataDir,
    installRoot,
    versionsDir: join(installRoot, "versions"),
    current: join(installRoot, "current"),
    shellUserData,
    leadNameFile: join(shellUserData, "lead-name.json"),
    notificationCheckFile: join(shellUserData, "notification-check.json"),
    logsDir: join(dataDir, "logs"),
    daemonSocket: join(dataDir, "plc.sock"),
    installStateFile: join(installRoot, "install-state.json"),
    shellPairingKeyFile: join(dataDir, "shell-pairing.key"),
    supervisorPlist: join(home, "Library", "LaunchAgents", `${SUPERVISOR_LABEL}.plist`),
  };
}

/** 运行包里的 Node（改名为 lead-agent）和 ops 入口。 */
export function runtimeCommand(root: string): { node: string; ops: string } {
  return { node: join(root, "bin", "lead-agent"), ops: join(root, "apps", "daemon", "dist", "ops.mjs") };
}
