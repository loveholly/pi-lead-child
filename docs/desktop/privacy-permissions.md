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
3. app 第一次不通，和授权没有关系。主人这一段没有看到「查找本地网络上的设备」的弹窗，只看到「App Background Activity」通知（lead-agent、Bytezard Lead Probe、lead-probe 各一条），以及一条「Data Access Blocked：Bytezard Lead Probe.app 想访问其他 App 的数据」。nehelper 在这一段一直认不出这个包：

   ```
   17:38:33 Received an apps installed notification with bundle IDs ("com.bytezard.plc.probe")
   17:38:34 Failed to find com.bytezard.plc.probe using neagent
   17:38:34 Populating the cache with 0 UUID(s) for com.bytezard.plc.probe
   … 每次重试都是「0 UUIDs for com.bytezard.plc.probe」和「allowed by preference for lead-agent … but received prompt」
   17:40:13 Received an apps installed notification …（app-rebuilt 重建了包）
   17:40:13 Populating the cache with 1 UUID(s) for com.bytezard.plc.probe
   ```

   nehelper 把 bundle id 换成主程序的 UUID 以后，才能按设置判断。第一次它找不到这个包的程序（0 个 UUID），连接一直被拦，也没有弹窗。重建包时系统又发了一次「apps installed」通知，这次找到了（1 个 UUID），之后几种方式都通。为什么第一次找不到、第二次找到了，日志里看不出来，是推测：新建的包刚放到 Application Support 下，LaunchServices 还没登记完。
   裸程序（bare）不走这一步：nehelper 先「UUID cache miss」，3 秒后「Caching 1 UUID(s) for com.bytezard.plc.probe.bare」，第 2 次就连上了。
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
3. 由有权限的程序去读，例如从用户自己的终端读出端口再交给 Lead。

## 3. 打包修复方案（第一版，已被第 4 节取代）

1. 后台程序放进一个 .app 包（例如 `Bytezard Lead.app/Contents/MacOS/lead-agent`），Info.plist 带 bundle id `com.bytezard.plc.agent`、NSLocalNetworkUsageDescription 和 LSBackgroundOnly。plist 的 AssociatedBundleIdentifiers 改成这个包自己的 id。这样 Node 换版本、系统当成新程序时，能弹窗问用户，而不是静默拒绝。
2. 包里的 Node 复制时去掉访达图标的扩展属性再签名（第一次实测时 codesign 因为它拒签）。图标改由包自己的 `CFBundleIconFile` 提供。
3. 升级不丢权限：权限跟着 Node 程序走，运行包版本变了、目录变了、签名变了都不影响（app-moved、app-changed）。只有 Node 换版本时才要重新允许一次，这时有弹窗。
4. 用户允许以后要重启后台服务才生效（第 1 节第 4 条）。健康检查发现本地网络被拦时，提示「打开开关以后重启后台服务」，并给出重启的入口。
5. 「其他 App 的数据」修不了，按第 2 节给出替代做法；设置页和 get_runtime_health 已经能看出被拦的是哪个目录。

## 4. 只用一个名字「Bytezard Lead」（主人 2026-11-25 的要求）

要求：通知、登录项、「隐私与安全性」里只出现「Bytezard Lead」一个应用名。后台服务、daemon 和它拉起的子进程都算在 Bytezard Lead.app 一个身份下。升级以后不新增条目，已有的授权不丢。

### 现在为什么有一堆 lead-agent

- tccd 把后台服务记在它自己名下：`identifier=com.bytezard.plc.agent, responsible_path=…/runtime/versions/1.13.0/bin/lead-agent`。plist 里的 AssociatedBundleIdentifiers=com.bytezard.plc 没有让它算到 App 名下。2026-11-04 实测 3 也看到，ad-hoc 签名下这个键不改变登录项的显示（macos-desktop-design.md 第 8.7 节）。
- 不在包里的程序，TCC 按路径记：实验里 `identifier_type=Path, identifier=…/bare/lead-probe`；在包里的按 bundle id 记：`identifier_type=Bundle ID, identifier=com.bytezard.plc.probe`。所以运行包每换一个版本目录，就多一条 lead-agent。
- ad-hoc 签名的程序换了签名，TCC 认不出是同一个：app-changed 那一段，`Failed to match existing code requirement for subject com.bytezard.plc.probe and service kTCCServiceSystemPolicyAppDataDetailed`。本地网络这次没有受影响（app-changed 照样连上），但 TN3179 说它也按签名认人。

### Apple 文档里查到的（引用见各条）

| 说法 | 出处 |
|---|---|
| App 拉起的帮手程序上网时，系统把 App 当成负责的程序，用户的选择记在整个 App 上 | TN3179：「if your app spawns a helper tool … macOS considers the app to be the responsible code」「Record the user’s choice for the whole app」 |
| 不是用 SMAppService 装的 launchd agent，要用 AssociatedBundleIdentifiers 告诉系统负责的程序 | TN3179 |
| 本地网络保护按签名认程序，要可靠就用 Apple 签发的证书签名 | TN3179：「tracks the identity of your program using its code signature」「sign it with an Apple-issued code-signing identity」 |
| SMAppService 用来注册 App 的帮手 agent，plist 要放在 App 的 `Contents/Library/LaunchAgents` | SMAppService、agent(plistName:) 文档 |
| BundleProgram 是相对 App 包的程序路径，只有 SMAppService 装的 plist 支持 | launchd.plist(5) |
| SMAppService 注册以后可能要用户在系统设置里批准（requiresApproval） | SMAppService.Status 文档 |
| SMAppService 对签名有什么要求（ad-hoc 能不能用） | Apple 文档里没找到。Electron 文档要求「code signed and notarized」（第 8.7 节已引） |
| 本地网络列表的条目：macOS 27.2 起有「+」「−」按钮，选中点「−」就重置；更早的系统没有办法重置 | TN3179「Reset local network state」 |
| tccutil 只能按 bundle id 重置：`tccutil reset <服务> [bundle id]`，不能按路径 | tccutil(1) |
| `sfltool resetbtm` 重置所有登录项和后台项目的记录，之后最好重启 | Apple 部署指南 |

### 方案

1. **后台程序放进 App 包，由 App 用 SMAppService 注册。** Node 放进 `Bytezard Lead.app/Contents/MacOS/`，launchd 的 plist 放进 `Bytezard Lead.app/Contents/Library/LaunchAgents/`，BundleProgram 指向包里的 Node，参数写运行包的入口 `runtime/current/apps/daemon/dist/supervisor.mjs`。App 用 Electron 的 `app.setLoginItemSettings({ type: "agentService", serviceName })` 注册。
   - 身份：后台服务就是 App 自己的帮手程序，路径固定在 /Applications 里，不随运行包的版本目录变。daemon 和子进程都是它拉起的，按 TN3179 算在 App 名下。（查过文档）
   - 运行包照旧放在数据目录、单独更新，只有 JS 和依赖在里面。运行包升级不碰 App 包里的程序，所以不新增条目。（推测，要实测）
   - Node 只跟着 App 更新。better-sqlite3 等原生模块要和 App 带的 Node 版本一致：打包时校验两边的 Node 版本，对不上就不发版。
   - 风险：ad-hoc 签名下 SMAppService 能不能注册，没查到文档，要实测。用户要在「登录项」里批准一次（requiresApproval）。
2. **签名身份要稳定。** 现在 App 是 ad-hoc 签名，每次更新 App 签名都变，TCC 的授权（例如完全磁盘访问权限）会丢，日志里的「Failed to match existing code requirement」就是这个原因。
   - Apple 文档给的做法：用 Apple 签发的证书（Developer ID）签名。要主人决定要不要申请 Apple 开发者账号。（查过文档）
   - 不申请账号的替代：用一张自签名的代码签名证书，每次发版都用它签。签名要求会写成「标识 + 证书」，不再绑定 cdhash，TCC 可能就认得出是同一个程序。这是推测，Apple 文档里没有这么写，要实测。证书私钥放进发版的密钥里。
3. **不用 SMAppService 的退路。** 保留我们自己写的 `~/Library/LaunchAgents` 里的 plist，但 ProgramArguments[0] 指向 `/Applications/Bytezard Lead.app/Contents/MacOS/` 里的程序，AssociatedBundleIdentifiers 照旧是 com.bytezard.plc。按 TN3179 这样也行，但实测 3 里这个键在 ad-hoc 签名下没起作用，所以要和第 2 条一起实测。（推测）
4. **用途说明。** App 的 Info.plist 加 NSLocalNetworkUsageDescription（electron-builder 的 `mac.extendInfo`），这样系统要问时有弹窗，不再静默拒绝。
5. **允许以后重启后台服务。** 健康检查发现本地网络被拦时，提示先打开开关，再重启后台服务（第 1 节第 4 条）。

### 先做一次实测再改代码

用 probe 脚本加两种方式，回答上面标「推测」的几条：

- a. 一个测试 App，Node 放在它的 `Contents/MacOS/`，用我们自己的 plist 启动，AssociatedBundleIdentifiers 指向这个 App。看 tccd 和通知里的名字是不是这个 App。
- b. 同一个测试 App 用 SMAppService 注册 agent（ad-hoc 签名）。看能不能注册、要不要批准、名字是什么。
- 两种都再做一次「改签名」：ad-hoc 一次，自签名证书一次。看授权丢不丢。

### 清理已经留下的条目

| 在哪里 | 怎么清 | 依据 |
|---|---|---|
| 隐私与安全性 → 本地网络 里的 lead-agent、Bytezard Lead Probe | 主人选中以后点「−」（macOS 27.2 起才有这个按钮） | TN3179 |
| TCC 里 bundle id 记的条目：实验留下的 com.bytezard.plc.probe | `tccutil reset All com.bytezard.plc.probe` | tccutil(1) |
| TCC 里按路径记的条目：每个版本目录的 lead-agent、实验的 lead-probe | tccutil 不能按路径重置。主人在对应的设置页（例如「完全磁盘访问权限」）选中后点「−」。`tccutil reset All com.bytezard.plc.agent` 能不能清掉这些条目，没查到文档，可以试一次，不会碰别的 App | tccutil(1)；签名标识能不能当 bundle id 用是推测 |
| 登录项与扩展 → 允许在后台 里的 lead-agent 等 | 卸掉对应的 LaunchAgent 以后通常会消失。不消失时，主人手动关掉；或者 `sfltool resetbtm`，但它重置所有 App 的后台项目，之后要重启，不建议 | Apple 部署指南 |
| 「Data Access Blocked」这类通知 | 只是通知记录，不用清 | — |

## 5. 实现（2026-11-26，主人定了第 4 节的方案）

主人 2026-11-26 定：签名用固定的自签名证书，不用 Apple 开发者证书；后台服务改由 App 用 SMAppService 注册；没实测的几点在改好的版本上实测。

```
launchd ─ Bytezard Lead.app/Contents/MacOS/Bytezard Lead（ELECTRON_RUN_AS_NODE=1，跑 Contents/Resources/agent-boot.cjs）
            └─ runtime/current/bin/lead-agent supervisor.mjs ─ daemon ─ bash、执行者、run_on_host……
```

| 部分 | 文件 | 做什么 |
|---|---|---|
| App 里的 plist | `desktop/assets/LaunchAgents/com.bytezard.plc.supervisor.plist` | 打包到 `Contents/Library/LaunchAgents/`。BundleProgram 是 App 自己的程序，label 照旧是 `com.bytezard.plc.supervisor`，`plc daemon status`、doctor 不用改 |
| 启动器 | `desktop/src/agent-boot.ts` | 拉起运行包的 supervisor，输出写进 `logs/supervisor.{out,err}.log`，转发 SIGTERM 等信号，退出码照搬 |
| 注册 | `desktop/src/app-service.ts` | Electron 的 `setLoginItemSettings({ type: "agentService" })`，就是 SMAppService |
| 安装和升级 | `packages/supervisor/src/deploy/desktop-install.ts` | `--service app` 时：旧 plist 先备份，停旧任务，注册；注册失败、要批准但 5 分钟内没批准、服务起不来，都注销并放回旧 plist、bootstrap，安装照常完成（`app_service_fallback`）。换版本时用注销、注册重启，失败按原来的方式回滚到上一个版本 |
| 两边说话 | `packages/supervisor/src/deploy/app-service-link.ts` | desktop-install 是 App 的子进程，按行请求，App 在 stdin 上回答 |
| 清旧身份 | 同上 `resetLegacyPrivacy` | 切换成功后 `tccutil reset All com.bytezard.plc.agent`（和两个实验用的标识）|
| 用途说明 | `desktop/desktop-builder.yml` 的 `mac.extendInfo` | App 的 Info.plist 加 NSLocalNetworkUsageDescription |
| 签名 | `desktop/scripts/sign-app.cjs`、`scripts/desktop/make-signing-cert.sh`、`.github/workflows/release-macos.yml` | 发版时从两个 secret 读证书，在临时 keychain 里重签整个 App；没有证书时发版失败。本机构建留着 ad-hoc 并打印警告 |
| 提示 | `packages/engine/src/host-permissions.ts`、设置页的卡 | 本地网络被拦时：打开开关以后重启后台服务；以前的 lead-agent 条目可以删 |

为什么用 App 自己的程序当启动器，而不是往 App 里再放一份 Node：

- 效果一样：launchd 拉起的程序在 App 包里，路径固定，签名是 App 的签名。它拉起的进程都算在它名下（TN3179 的 responsible code）。
- 运行包照旧单独更新，supervisor 和 daemon 照旧用运行包自带的 Node，better-sqlite3 等原生模块不用跟着 App 的 Node 版本走。
- App 不用多带一份约 117 MB 的 Node。
- 2026-11-26 在本机核对过：`ELECTRON_RUN_AS_NODE=1 "…/Contents/MacOS/Bytezard Lead" -e "require(…agent-boot.cjs).runAgentBoot()"` 拉起了 supervisor，退出码照搬，日志写对了，ELECTRON_RUN_AS_NODE 没有传给 supervisor。

### 还要主人做的

1. 生成一次发版证书，设两个 secret（`sh scripts/desktop/make-signing-cert.sh <仓库外的目录>`，脚本最后打印 `gh secret set` 的两条命令）。设好以前，发版流程打 dmg 那一步会失败。
2. 删掉「隐私与安全性 → 本地网络」里旧的 lead-agent、Bytezard Lead Probe 条目：选中，点「−」。
3. 读 Chrome 资料目录这次不改。两条路：在「完全磁盘访问权限」里加上 Bytezard Lead（App 签名固定以后不会每次更新都失效，但能不能越过这项保护还没实测）；或者 chrome-devtools-mcp 改用 `--browserUrl`、`--wsEndpoint` 直接连 Chrome。

### 验证：发版以后由用户升级来验证

主人 2026-11-30 决定不再等第三次手动实测（`scripts/desktop/probe-app-service.sh` 留着，以后排查时用），直接发版。当天的复现：升级到 v1.16.1 以后，「本地网络」列表里又多了一个关着的 lead-agent，一共 6 个。这说明 ad-hoc 签名每发一版就换一个身份，和第 4 节的结论一致。

发版以前在沙箱外跑 `sh scripts/desktop/verify-signed-build.sh <证书目录>`：它按发版流水线的步骤连续打两次 App，核对两次的 Authority、TeamIdentifier 和签名要求一样，Info.plist 有 NSLocalNetworkUsageDescription，App 包里有后台服务的 plist 和启动器。

### 签名核对的结果（2026-11-30，沙箱外）

在沙箱外跑 `sh scripts/desktop/verify-signed-build.sh ~/bytezard-lead-signing`，退出码 0。两次构建的构建号不同（20261130060101、20261130060202），摘录：

```
build 1: Authority=Bytezard Lead Release Signing  Identifier=com.bytezard.plc  TeamIdentifier=not set  CDHash=5e24d367…
build 2: Authority=Bytezard Lead Release Signing  Identifier=com.bytezard.plc  TeamIdentifier=not set  CDHash=6d892249…
designated => identifier "com.bytezard.plc" and certificate leaf = H"81968be2e56eedd3069983fb4c4e052a819110e8"（两次一样）
codesign --verify --deep --strict: ok（两次）
NSLocalNetworkUsageDescription: Bytezard Lead runs commands for you that connect to devices on your local network, for example ssh to another computer.
Contents/MacOS/Bytezard Lead <- Contents/Library/LaunchAgents/com.bytezard.plc.supervisor.plist
Contents/Resources/agent-boot.cjs is there
RESULT: the signing identity is the same in both builds.
```

- 签名要求是「标识 + 证书」，不再含 cdhash。每次构建的 cdhash 都变，但 macOS 按签名要求认程序，所以认得出是同一个 App。
- TeamIdentifier 是 `not set`：自签名证书没有 Apple 的 Team ID，这是预期的，两次一样。
- 同一天，在沙箱外跑了沙箱里跑不了的 3 个测试文件（supervisor.test.ts、single-owner.test.ts、hindsight-child.test.ts）：39 条过了 38 条。唯一失败的是 `hindsight-child.test.ts:70`，master 上本来就失败（/var 和 /private/var 路径比较）。

### v1.16.3 发版时签名失败（2026-11-30）

发版流程（GitHub Actions，macos-15）在打 dmg 那一步失败：

```
/usr/bin/codesign --force --deep --sign 81968BE2… --keychain …/bytezard-sign-*/release.keychain-db …
error: The specified item could not be found in the keychain.
```

根因写在 codesign(1) 的 `--keychain` 一条里：「filename will not be searched to resolve the signing identity's certificate chain unless it is also on the user's search list」。`--keychain` 只决定在哪里找签名身份；拼证书链时，codesign 只看用户的 keychain 搜索列表。临时 keychain 不在这个列表里，干净的 CI 机器上就找不到证书。

修法（`desktop/scripts/sign-app.cjs`）：签名期间把临时 keychain 放到搜索列表的最前面，签完（不论成败）恢复原来的列表，再删掉临时 keychain。codesign 失败时，错误里写出临时 keychain 里的身份和当时的搜索列表，只有路径和证书名，没有密钥。`desktop/test/sign-app.test.ts` 用一个照 codesign(1) 规则检查搜索列表的假 codesign 复现了这个失败：改以前的代码在这组测试上失败，改以后通过。

本机两次构建能成功、CI 失败的原因没有查清；本机的搜索列表里可能有别的条目让证书链拼得起来，这是推测。

### v1.16.3 升级时退回了旧 plist（2026-11-30）

主人装好 v1.16.3 以后没有弹本地网络授权，ssh 内网主机照旧报 No route to host。后台服务还是由 `~/Library/LaunchAgents/com.bytezard.plc.supervisor.plist` 拉起，运行包里的 lead-agent 是 ad-hoc 签名。安装记录（`<数据目录>/runtime/install-state.json`）的 launchd 一步：

```
"code": "app_service_fallback",
"message": "The background service could not move into the app, so it runs the earlier way: the background service was not registered (status: not_registered)"
```

系统日志（`log show`，smd、backgroundtaskmanagementd、launchd，16:44:25–16:44:27，摘录）：

```
16:44:25.958 smd  getEffectiveDisposition: disposition=[enabled, allowed, notified]
16:44:25.958 smd  Found status: 1 for <private>
16:44:25.991 launchd [gui/501/com.bytezard.plc.supervisor] bootout initiated by: launchctl<-lead-agent<-Bytezard Lead
16:44:27.509 launchd removing service: com.bytezard.plc.supervisor
16:44:27.519 smd  BTMManager.unregisterLaunchItemWithAuditToken
16:44:27.626 launchd Could not find job with label com.bytezard.plc.supervisor
16:44:27.626 smd  copyJobWithLabel for label com.bytezard.plc.supervisor failed with error 113: Could not find specified service
16:44:27.657 smd  getEffectiveDisposition: disposition=[disabled, allowed, notified] … Found status: 0
16:44:27.695 backgroundtaskmanagementd registerLaunchItem: found existing item: … name=Bytezard Lead, type=legacy agent,
             disposition=[disabled, allowed, notified], identifier=8.com.bytezard.plc.supervisor, url=file://~/Library/LaunchAgents/com.bytezard.plc.supervisor.plist
16:44:27.698 smd  Job is not allowed to bootstrap: <private>
16:44:27.698 Bytezard Lead  Register (<private>) error: 1
```

根因：**App 注册的服务和旧 plist 用了同一个 label**（`com.bytezard.plc.supervisor`）。backgroundtaskmanagementd 按 label 认后台项目（`identifier=8.com.bytezard.plc.supervisor`），所以：

1. 查 App 服务的状态时，查到的是旧 plist 那一项，它是 enabled（`Found status: 1`）；
2. desktop-install 以为 App 服务已经注册过，先注销。注销把旧 plist 那一项改成 disabled（launchd 的 error 113 是因为旧任务刚被 bootout）；
3. 再注册时，系统找到这一项（`type=legacy agent, disposition=[disabled …]`），不让启动：`Job is not allowed to bootstrap`，`Register error: 1`。安装按设计退回旧 plist。

（9f59c81 里推测的「旧任务还没卸载完」不是原因：日志里旧任务 16:44:27.509 已经移除，注册在那以后。）

修法（8d6fff2）：

- App 注册的服务换成自己的 label：`com.bytezard.plc.service`（`desktop/assets/LaunchAgents/com.bytezard.plc.service.plist`）。停服务、查状态、重启提示、卸载都认两个 label。
- 运行包里所有 Mach-O 文件都用发版证书签：`bin/lead-agent`（签名标识 `com.bytezard.plc.agent`）和原生模块 `.node`。运行包里没有别的可执行程序（`bin/node`、`bin/Bytezard Lead`、`bin/Bytezard Lead Memory` 是指向 lead-agent 的软链接）。
- 注册以前等旧任务卸载完；第一次没注册上时再试一次；还是失败时，安装记录里带上系统日志给的原因（9f59c81）。
- 自检命令 `plc daemon identity`（`ops.mjs identity`，加 `--json` 输出 JSON）：后台服务走哪条路（`app_service` / `legacy_plist`）、两个 label 是否加载、pid 和 launchd 拉起的程序、App 和 lead-agent 的签名身份、App 有没有本地网络用途说明、上次安装 launchd 一步的结果和原因。supervisor 启动时日志里也写一行 `launchd job <label>, program <路径>`。

旧 plist 那一项在「登录项与扩展」里可能还留着（已经被改成 disabled）。旧 plist 文件删掉以后它应该会消失，这一点没有核实；留着时主人可以手动关掉或忽略。

### v1.17.0 升级时 macOS 杀掉了新版本的服务（2026-12-10）

主人从 1.16.4 升级到 1.17.0。macOS 弹出「Bytezard Lead quit unexpectedly」，安装记录的 takeover 一步是 `takeover_rolled_back`，原因是「新的 supervisor 在 60 秒内没有开始监听」。运行包回到了 1.16.4，数据没有变。

崩溃报告的 parentProc 是 launchd，coalition 是 `com.bytezard.plc.service`，终止原因是 `CODESIGNING`、`Launch Constraint Violation`。系统日志（摘录）：

```
14:03:48.198 backgroundtaskmanagementd registerLaunchItem: found existing item: uuid=F5081CE9-…, identifier=8.com.bytezard.plc.service, disposition=[disabled, …]
14:03:48.199 smd  getEffectiveDisposition: disposition=[enabled, allowed, notified], have LWCR=true
14:03:48.224 launchd [gui/501/com.bytezard.plc.service [31949]] xpcproxy exited due to OS_REASON_CODESIGNING | Launch Constraint Violation … (Constraint not matched)
14:03:48.224 launchd Requesting LWCR update on next spawn
14:04:18.238 launchd Requesting repair LWCR update: runs=2
14:04:18.288 backgroundtaskmanagementd invalidateLaunchItem: found item with UUID F5081CE9-…
14:04:18.310 launchd Service could not initialize: Unable to get updated LWCR for (F5081CE9-…), error 0x16 - Invalid argument
14:04:48.358 launchd Service could not initialize: copy_bundle_path(F5081CE9-…) … Invalid or missing Program/ProgramArguments
14:04:48.528 backgroundtaskmanagementd registerLaunchItem: found existing item: uuid=FD40C9B7-… （回滚时注册）
14:04:48.565 launchd Successfully spawned Bytezard Lead[33838]
```

`launchctl print gui/<uid>/com.bytezard.plc.service` 里的签名要求：

```
LWCR = {
    "reqs" => { "cdhash" => { "$in" => [ … ] } }
}
```

根因：**后台项目记的签名要求是 App 程序的 cdhash。** App 没有 Team ID，所以 macOS 不按证书认，而是按这一个程序的哈希认。每次 App 更新都换掉程序，cdhash 也跟着变。

1. 注销再注册不会新建后台项目，会沿用原来那一项和旧的 cdhash。
2. launchd 拉起新程序，macOS 按签名要求不符杀掉它。用户看到的「意外退出」就是这一次。
3. 30 秒以后（ThrottleInterval），launchd 再拉一次并请求修复。修复删掉了这个后台项目，这一次也失败。
4. 这时 60 秒已经快到了，接管回滚。回滚时注册，按当时的程序记下了新的 cdhash，所以服务又起来了。

1.16.4 没有遇到这个问题，因为那一版换了新 label，后台项目是新建的。1.17.0 是第一次在同一个 label 上换 App 程序。

用一个 ad-hoc 签名的测试 App（SMAppService 注册 agent，ThrottleInterval 30 秒）在 macOS 27.2.1 上复现，换了三个版本，结果一样：

- 被拒绝时，`launchctl print` 里有 `last exit reason = OS_REASON_CODESIGNING`，properties 里有 `needs LWCR update`。
- 被拒绝以后马上注销、注册，还是被拒绝。
- 等 launchd 第二次拉起（`runs = 2`）以后再注销、注册，服务能起来。`launchctl kickstart` 绕不过节流，也要等到 30 秒。整个过程大约 33 秒。

修法：desktop-install 每次用 App 注册服务以后，都看一次 launchd 有没有按签名拒绝新程序（`refreshStaleSignature`）。被拒绝时，安装页说明 macOS 大约 30 秒后更新记录，等 launchd 第二次拉起，再注销、注册一次。接管、回滚和 launchd 这一步的重新注册都走这里。回归测试在 `packages/supervisor/test/desktop-app-service.test.ts`，假的 SMAppService 按上面的规则运作。

这个修法只管需要重启服务的更新。不重启服务的更新（update kind 是 none 或 web，或者运行包版本没变，App 打开时直接跳过 desktop-install）也会换掉 App 程序。服务进程照旧跑着，后台项目记的还是旧的 cdhash。重启 Mac 或者 supervisor 自己退出以后，launchd 拉不起服务，要等用户打开 App。

#### v1.19.1 重新注册早了（2026-12-14）

v1.19.0 升级到 v1.19.1 时还是回滚了。系统日志（摘录，本地时间）：

```
15:14:26.983 launchd … xpcproxy exited due to OS_REASON_CODESIGNING | Launch Constraint Violation
15:14:57.002 launchd … Requesting repair LWCR update: runs=2
15:14:57.047 launchd … removing service: com.bytezard.plc.service        （安装程序注销）
15:14:57.116 launchd … xpcproxy exited due to OS_REASON_CODESIGNING …     （重新注册，又被拒绝）
15:15:27.201 launchd … Unable to get updated LWCR for (C6F6F23F-…) …      （这时旧项目才作废）
15:15:57.418 launchd … Submit job succeeded                               （回滚时注册，启动器跑起来了）
```

安装程序看到 runs 变大，45 毫秒以后就注销、注册。修复要过一会儿才作废旧项目，新注册沿用了旧的签名要求，又被拒绝。测试 App 上是手动等了几秒再注册，所以没有遇到。

修法：看到修复开始以后先等 5 秒（`APP_SERVICE_REPAIR_SETTLE_MS`），再注销、注册。注册以后还被拒绝，就再等一次修复，最多三轮。假的 SMAppService 改成修复开始 100 毫秒以后才删掉旧项目。

回滚时注册的已经是启动器，后台项目记下了启动器的 cdhash。这台 Mac 再点「Try Again」就不会被拒绝。

#### BundleProgram 改成不随版本变的启动器（2026-12-11）

plist 的 BundleProgram 不再是 App 的程序，改成 `Contents/MacOS/service-launcher`（`desktop/native/service-launcher.c`）。它只 exec App 的程序，参数和环境原样传下去。

用测试 App 在 macOS 27.2 上试过（BundleProgram 是一个 exec 主程序的启动器，KeepAlive，ThrottleInterval 10 秒）：

| 换了什么 | 结果 |
|---|---|
| 主程序和 Info.plist 换了，启动器的字节不变 | launchd 再拉起时服务照常起来，跑的是新主程序 |
| 只换启动器 | `job state = spawn failed`，properties 里有 `needs LWCR update` |
| 用 `codesign --force --deep` 签两个版本的 App | 启动器的 cdhash 一样，`Info.plist=not bound` |

所以 macOS 只核对 launchd 拉起的那个程序，exec 以后的程序换了不管。exec 以后进程就是 App 的程序，「本地网络」按 TN3179 照旧算在 Bytezard Lead 名下。这一点按文档推测，没有在真的 App 上测过，发版以后按下面「发版以后由用户升级来验证」的第 3 条核对。

启动器的字节要稳定。`desktop/scripts/build.mjs` 编它时固定参数，最低系统版本和 SDK 版本都写死成 13.0，去掉调试信息（里面有临时文件名）。同一套 clang 和 ld 编两次，结果一样。clang 或 ld 换了版本（例如发版机器换了 Xcode）时，字节还是会变。

兜底用指纹：App 算出后台服务的指纹（启动器的 cdhash，加 plist 的 SHA-256），desktop-install 注册成功以后记进 install-state.json 的 `appServiceFingerprint`。

- App 打开时，指纹和记下的不同，就不直接打开，而是跑 desktop-install，带上 `--app-service-fingerprint`。
- desktop-install 发现指纹变了，服务在跑也重新注册一次。这时被按签名拒绝，就走上面的办法，服务停大约 30 秒。
- 第一次升级到带启动器的版本时没有记录，也会重新注册一次。之后只有启动器或者 plist 变了才会。
- 接管时已经用这份 App 注册过，就直接记下，launchd 一步不再注册第二次。退回旧 plist 时删掉记录。
- 旧 App 不给指纹时不比较，和以前一样。

回归测试：`packages/supervisor/test/desktop-app-service.test.ts` 的「the fingerprint of the App's background service」，`desktop/test/install.test.ts`、`desktop/test/app-service.test.ts`。

## 6. 交付说明（给用户）

**升级到这一版时**

1. 打开新版 App。它把后台服务放进 App：先停旧的后台服务，再用 App 注册新的。数据目录、config.json、plc.db 都不动。
2. macOS 可能提示「已添加后台项目」，或者要你在「系统设置 → 通用 → 登录项与扩展」里允许 Bytezard Lead 在后台运行。安装页会写出这一步，最多等 5 分钟。
3. Lead 第一次连局域网时，macOS 会问「Bytezard Lead 想查找本地网络上的设备」。点一次「允许」。
4. 如果以前在「本地网络」里打开过开关但还是连不上，重启一次后台服务或者重启 Mac：已经在跑的旧服务拿着以前的结果（第 1 节第 4 条）。

**以后再升级**

签名身份不变（同一张证书、同一个 bundle id、同一个路径），隐私设置里不会再出现新条目，已经允许的不用再允许。「登录项」里的后台项目按 BundleProgram（启动器）的 cdhash 认服务。启动器不变时，App 更新不用重新注册；变了时 App 自己重新注册一次。见上面「v1.17.0 升级时 macOS 杀掉了新版本的服务」。运行包单独更新时更不会：后台服务拉起的程序是 App 本身，不在运行包的版本目录里。

**升级时注册失败怎么办（自动处理）**

先用 `plc daemon identity` 看现在走的是哪条路、上次安装为什么退回。

安装时先把旧的 `~/Library/LaunchAgents/com.bytezard.plc.supervisor.plist` 备份到 `<数据目录>/runtime/supervisor.legacy.plist`，再停旧服务、注册新服务。下面任何一种情况，都会注销新服务、把旧 plist 放回去、按原来的方式启动，安装照常完成，安装记录里这一步写 `app_service_fallback` 和原因：

- 注册时出错；
- 要在「登录项」里允许，5 分钟内没有允许；
- 注册了，但后台服务 60 秒内没有起来。

退回以后服务照旧能用，只是还是旧身份。下次 App 带着新的运行包更新时再试。

**清理以前留下的 lead-agent 条目**

- 自动：切换成功以后，安装程序运行 `tccutil reset All com.bytezard.plc.agent`（还有实验用的 `com.bytezard.plc.probe`、`com.bytezard.plc.probe.bare`），清掉旧身份按 bundle id 记的授权。
- 手动：按路径记的条目（每个版本目录一条 lead-agent）tccutil 清不掉。在「系统设置 → 隐私与安全性 → 本地网络」里选中，点「−」删掉（macOS 27.2 起有这个按钮）。设置页「免沙箱 → 这台 Mac 的权限」也写着这一步。

**发版以前**

两个签名 secret（`BYTEZARD_CODESIGN_P12_BASE64`、`BYTEZARD_CODESIGN_PASSWORD`）2026-11-30 已经设到仓库。证书留在主人自己的地方，不要换：换了证书，签名要求就变，用户要重新允许一次。

**发版以后由用户升级来验证**

1. 升级以后，macOS 问「Bytezard Lead 想查找本地网络上的设备」时点一次「允许」。
2. 「本地网络」里 Bytezard Lead 的开关打开以后，不会自己弹回关着。
3. Lead 的 bash 能 ssh 到局域网里的主机。
4. 下一次发版再升级以后，列表里不多出新条目，第 3 条照样通。
