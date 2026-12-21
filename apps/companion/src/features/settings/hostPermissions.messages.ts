// Text for the "Permissions on this computer" card (Settings → Sandbox bypass, ticket #541, theme 11.28).
// 两项 macOS 隐私保护被拦时写清楚：拦住了什么、去系统设置的哪里打开哪一项。
// 标题和 notMac 在每个系统上都显示，不写 Mac（工单 #815）；intro、fix、footnote 只在后台服务跑在 macOS 上时显示。
import type { HostPermissionIdDto } from '@pi-lead-child/protocol';

import { defineMessages } from '@/i18n';

type States = { granted: string; denied: string; unknown: string };

export const hostPermissionsMessages = defineMessages({
  en: {
    title: 'Permissions on this computer',
    intro: (leadName: string) => `${leadName} and its agents run commands on this computer. Two macOS privacy settings can stop these commands. `
      + 'Then a command shows "No route to host" or "Operation not permitted".',
    names: { local_network: 'Local Network', app_data: 'Data from other apps' } satisfies Record<HostPermissionIdDto, string>,
    states: { granted: 'Allowed', denied: 'Blocked', unknown: 'Not known' } satisfies States,
    effect: {
      local_network: 'Commands cannot reach devices on your local network, for example ssh to a computer in the office. The internet still works.',
      app_data: (folders: string) => `Commands cannot read the data folders of other apps: ${folders}.`,
    },
    fix: {
      local_network: (program: string, leadName: string) => `On this Mac, open System Settings → Privacy & Security → Local Network and turn on "${program}". `
        + `Then restart the Mac, or ask ${leadName} to restart the background service: the running service keeps the old answer. `
        + 'Entries named "lead-agent" in that list come from earlier versions. Select one and click − to remove it.',
      app_data: (program: string) => `On this Mac, open System Settings → Privacy & Security → Full Disk Access and turn on "${program}". `
        + 'If it is not in the list, click + and add Bytezard Lead from Applications. macOS does not ask about this one by itself.',
    },
    unknown: (evidence: string) => `The check could not tell (${evidence}).`,
    openSettings: 'Open System Settings',
    recheck: 'Check again',
    checking: 'Checking…',
    footnote: (time: string) => `Checked at ${time}. After you change System Settings, click "Check again".`,
    footnoteNotMac: (time: string) => `Checked at ${time}.`,
    loading: 'Checking…',
    loadFailed: (reason: string) => `Cannot check the permissions: ${reason}`,
    unsupported: 'The background service on this computer is too old for this check. Update Bytezard Lead.',
    notMac: 'These checks are for two macOS privacy settings. The background service on this computer does not run on macOS, so there is nothing to check.',
  },
  zh: {
    title: '这台电脑的权限',
    intro: (leadName) => `${leadName} 和执行者在这台电脑上跑命令。macOS 的两项隐私保护可能拦住这些命令，`
      + '这时命令只报 No route to host 或 Operation not permitted。',
    names: { local_network: '本地网络', app_data: '其他 App 的数据' },
    states: { granted: '允许', denied: '被拦', unknown: '说不准' },
    effect: {
      local_network: '命令连不上局域网里的设备，例如 ssh 到办公室的电脑。公网照常能用。',
      app_data: (folders) => `命令读不了别的 App 的数据目录：${folders}。`,
    },
    fix: {
      local_network: (program, leadName) => `在这台 Mac 上打开「系统设置 → 隐私与安全性 → 本地网络」，打开「${program}」。`
        + `然后重启这台 Mac，或者让 ${leadName} 重启后台服务：已经在跑的后台服务还拿着以前的结果。`
        + '列表里叫「lead-agent」的条目是以前的版本留下的，选中以后点「−」删掉。',
      app_data: (program) => `在这台 Mac 上打开「系统设置 → 隐私与安全性 → 完全磁盘访问权限」，打开「${program}」。`
        + '列表里没有它时，点「+」，从「应用程序」里选 Bytezard Lead。这一项 macOS 不会自己弹窗问。',
    },
    unknown: (evidence) => `这次没查出来（${evidence}）。`,
    openSettings: '打开系统设置',
    recheck: '重新检查',
    checking: '正在检查…',
    footnote: (time) => `${time} 检查的。改了系统设置以后，点「重新检查」。`,
    footnoteNotMac: (time) => `${time} 检查的。`,
    loading: '正在检查…',
    loadFailed: (reason) => `查不了权限：${reason}`,
    unsupported: '这台电脑上的后台服务太旧，查不了这一项。请更新 Bytezard Lead。',
    notMac: '这里查的是 macOS 的两项隐私保护。这台电脑上的后台服务不在 macOS 上运行，没有要查的。',
  },
});
