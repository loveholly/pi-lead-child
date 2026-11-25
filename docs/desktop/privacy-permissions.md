# 后台服务被 macOS 隐私保护拦住（#541）

本文记下 2026-11-25 在 macOS 27.2.1（26B131）上的实测、根因和修复方案。实验脚本是 `scripts/desktop/probe-privacy.sh`。

## 结论

| 现象 | 根因 | 证据 |
|---|---|---|
| 连局域网报 `No route to host` | 本地网络保护按 Node 程序认人（Mach-O UUID 加签名标识 `com.bytezard.plc.agent`），不按路径。设置里「lead-agent」的开关现在是开着的，新起的进程都能连；但 13:48 起来的后台服务（responsible 进程）还拿着当初被拒的结果，系统设置里改开关管不到它。后台服务是裸程序，没有 Info.plist 和 NSLocalNetworkUsageDescription，系统没法对它弹窗，只能静默拒绝。 | 下面第 1 节 |
| 读 Chrome 资料目录报 EPERM | 是 macOS 的「其他 App 的数据」保护（`kTCCServiceSystemPolicyAppDataDetailed`）。Chrome 目录带 `com.apple.macl`。tccd 对没有 entitlement 的程序不弹窗，直接拒绝。裸程序和 ad-hoc 签名的 .app 都一样。 | 下面第 2 节 |

## 1. 本地网络

### 实测（目标是局域网里的一台主机的 22 端口）

| 方式 | 程序 | 结果 |
|---|---|---|
| here | 现在后台服务链：launchd → `runtime/current/bin/Bytezard Lead`（supervisor）→ lead-agent（daemon）→ zsh → lead-agent | `EHOSTUNREACH`，试了 19 次 |
| bare | 同一个 Node 的副本，裸程序，ad-hoc 重签，单独的 LaunchAgent | `CONNECTED`，第 2 次就通 |
| app | 同一个 Node 放进 .app 包（`com.bytezard.plc.probe`，带 NSLocalNetworkUsageDescription） | `EHOSTUNREACH`，试了 17 次 |
| app-rebuilt | 同样字节重建（cdhash 不变） | `CONNECTED` |
| app-moved | 同一个 .app 换到别的目录 | `CONNECTED` |
| app-changed | 改了 Info.plist 的版本号重签（cdhash 变了） | `CONNECTED` |

nehelper 的日志，在 app 那一段每 6 秒一条：

```
nehelper [com.apple.networkextension:] Local network allowed by preference for lead-agent (com.bytezard.plc.agent), but received prompt. Clearing cached UUIDs and restarting session.
```

运行包 1.12.2 和 1.13.0 里的 `bin/lead-agent` 是同一个文件：

```
$ dwarfdump --uuid runtime/versions/*/bin/lead-agent; codesign -dvvv …
1.12.2: UUID 0270D613-9418-3AE9-A1B1-634739E39157  node v24.22.2  cdhash 210c8c46…
1.13.0: UUID 0270D613-9418-3AE9-A1B1-634739E39157  node v24.22.2  cdhash 210c8c46…
```

supervisor 的日志：现在这个后台服务是 2026-11-25T05:48:24Z（升级到 1.13.0 时）起来的。

### 怎么读这些结果

1. 系统按程序本身认人，不按路径。probe 的 .app 换了 bundle id、换了目录、换了签名，nehelper 照样把它认成「lead-agent (com.bytezard.plc.agent)」：所有副本都是同一个 Node，Mach-O UUID 一样。Apple 的 TN3179 写了本地网络保护用主程序的 UUID 认人。
2. 「lead-agent」在设置里的开关是开着的（「allowed by preference」），所以新起的进程都能连（bare、app-rebuilt、app-moved、app-changed）。
3. app 第一次不通：包里有 NSLocalNetworkUsageDescription，系统想弹窗，但设置里已经允许，两边对不上。nehelper 清掉缓存、重启会话以后才放行。之后的几种方式都通了。
4. 现在的后台服务不通：它的进程链从 13:48 一直在跑，拿着当初被拒的结果。用户后来在设置里打开开关，管不到已经在跑的进程。here 方式虽然是新起的 node，但它的 responsible 进程还是那个 supervisor（tccd 日志里 `responsible={identifier=com.bytezard.plc.agent, pid=59132}`）。
5. 当初为什么被拒、没有弹窗：后台服务是 launchd 拉起的裸程序。TN3179：launchd agent 不自动放行；没有 bundle 和用途说明时系统没有办法问用户。plist 里的 AssociatedBundleIdentifiers 指向 Electron App（`com.bytezard.plc`），那个 App 也没有声明 NSLocalNetworkUsageDescription。11-12 能连、今天不能，最可能是这期间换过 Node 版本（旧日志里有 `Node.js v24.21.0`），UUID 变了，系统当成新程序，又不能弹窗，就拒绝了。这一点没有直接证据。

### 还没验证的

- 重启后台服务以后，here 方式能不能连上。按上面的推断应该能。这是马上能做、也最便宜的一步。
- 换一个 UUID 不同的 Node（例如 v24.22.1）放进 .app，第一次跑时系统会不会弹窗。这次实验里所有副本都是同一个 UUID，系统已经认识它，所以没测出来。

## 2. 其他 App 的数据（Chrome 资料目录）

- 所有方式读 `~/Library/Application Support/Google/Chrome` 和 `DevToolsActivePort` 都是 EPERM。
- 后台服务的链里还读不了 Firefox、Microsoft Edge、BraveSoftware/Brave-Browser 的资料目录；Slack 等其他 App 的目录能读。
- tccd 日志：

```
AUTHREQ_CTX: service=kTCCServiceSystemPolicyAppDataDetailed …
AUTHREQ_ATTRIBUTION: accessing={identifier=com.bytezard.plc.probe.bare …}, requesting={identifier=com.apple.sandboxd …}
Service kTCCServiceSystemPolicyAppDataDetailed does not allow prompting for unentitled binaries; returning denied.
…
AUTHREQ_ATTRIBUTION: accessing={identifier=com.bytezard.plc.probe …}
Service kTCCServiceSystemPolicyAppDataDetailed does not allow prompting for unentitled binaries; returning denied.
Failed to match existing code requirement for subject com.bytezard.plc.probe and service kTCCServiceSystemPolicyAppDataDetailed
Service kTCCServiceSystemPolicyAppDataDetailed does not allow prompting; recording denied.
```

结论：这是 macOS 保护别的 App 数据的一项（Chrome 目录上的 `com.apple.macl` 是它的标记）。它不给没有 entitlement 的程序弹窗，裸程序和 ad-hoc 签名的 .app 都拿不到弹窗。PLC 这边改打包修不了它：要弹窗，需要 Apple 签发的证书和相应的 entitlement，我们现在没有 Apple 证书（`desktop/desktop-builder.yml`：ad-hoc 签名）。

能做的：

1. 用户在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」里手动加上后台服务的程序。完全磁盘访问能不能越过这一项保护，还没有实测。
2. 不读 DevToolsActivePort：让 chrome-devtools-mcp 用 `--browserUrl` 或 `--wsEndpoint` 直接连已经打开远程调试的 Chrome，而不是 `--autoConnect`。
3. 由有权限的程序去读，例如从用户自己的终端读出端口再交给 Fairy。

## 3. 打包修复方案（待主人确认）

1. 后台程序放进一个 .app 包（例如 `Bytezard Lead.app/Contents/MacOS/lead-agent`），Info.plist 带 bundle id `com.bytezard.plc.agent`、NSLocalNetworkUsageDescription 和 LSBackgroundOnly。plist 的 AssociatedBundleIdentifiers 改成这个包自己的 id。这样 Node 换版本、系统当成新程序时，能弹窗问用户，而不是静默拒绝。
2. 包里的 Node 复制时去掉访达图标的扩展属性再签名（第一次实测时 codesign 因为它拒签）。图标改由包自己的 `CFBundleIconFile` 提供。
3. 升级不丢权限：权限跟着 Node 程序走，运行包版本变了、目录变了、签名变了都不影响（app-moved、app-changed）。只有 Node 换版本时才要重新允许一次，这时有弹窗。
4. 用户允许以后要重启后台服务才生效（第 1 节第 4 条）。健康检查发现本地网络被拦时，提示「打开开关以后重启后台服务」，并给出重启的入口。
5. 「其他 App 的数据」修不了，按第 2 节给出替代做法；设置页和 get_runtime_health 已经能看出被拦的是哪个目录。
