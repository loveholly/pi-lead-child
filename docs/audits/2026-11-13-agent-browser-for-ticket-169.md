# agent-browser 调研：能否用它落地 #169（执行者用浏览器）

日期：2026-11-13。工单 #369。调研对象：vercel-labs/agent-browser，npm 版本 0.43.0，源码提交 `1cc19526`。

## 结论

**推荐第三条路：浏览器留在执行者的沙箱里，不在沙箱外起 Chrome。** agent-browser 作为执行者手里的浏览器工具，跑在沙箱里。

- agent-browser 原样不能在执行者沙箱里用。它的守护进程要 bind 一个 Unix socket，沙箱返回 `EPERM`。
- 它自带的 Chrome for Testing 也起不来，原因和 #169 写的一样（SingletonSocket、mach port）。
- 但两处障碍都能在沙箱里绕开，不用削弱沙箱：
  1. 浏览器换成 `chrome-headless-shell`，加 `--single-process`。实测它在沙箱里能起，TCP 调试端口能连。
  2. PLC 给每次执行加一个 socket 目录，放进沙箱的 `allowUnixSockets`。实测这个设置对列出的路径放行 `bind`。
- 浏览器在沙箱里时，它是执行者的子进程，继承同一个沙箱。`file://` 只能读到执行者用 `cat` 本来就能读的文件，读不到私钥。#169 的主要风险因此不存在，也不用做 CDP 过滤层。
- 还有一项没走通：执行者沙箱的网络代理终止 TLS，headless-shell 不信任代理的 CA，HTTPS 页面报 `ERR_CERT_AUTHORITY_INVALID`。这一项要在实现前先解决，见「待验证」。

#169 原方案（daemon 在沙箱外起 Chrome，经 CDP 给执行者）的风险比工单里写的更大：除了 `file://` 读文件，CDP 还能把下载写到沙箱外任意目录，也能把本机任意文件塞进上传框。`URLBlocklist` 挡不住这两条。

## 1. agent-browser 的架构和运行方式

agent-browser 是一个 Rust 写的命令行工具，给 AI agent 一条命令一条命令地操作浏览器。

| 问题 | 答案 | 依据 |
|---|---|---|
| 怎么操控浏览器 | Chrome DevTools Protocol（CDP）。不用 Playwright 或 WebDriver（WebDriver 只用于 Safari/iOS）。 | README「How it works」；`cli/src/native/cdp/` |
| 用哪个浏览器 | 默认是它自己下载的 Chrome for Testing（`agent-browser install`）。也能用 `--executable-path` 指定任意 Chromium，或用 `--cdp` 连已有的 Chrome，或换 Lightpanda、Obscura 引擎，或连云浏览器。 | README；`docs/content/docs/configuration.mdx:77,273` |
| 单次命令还是守护进程 | 守护进程。第一条命令拉起它，后面每条命令经 Unix socket 发给它（Windows 用 TCP）。每个 `--session` 一个守护进程、一个浏览器。默认空闲 1 小时后退出。 | `cli/src/native/daemon.rs:212-234`；`sessions.mdx:206` |
| 怎么起 Chrome | `--remote-debugging-port=0`，用新建的临时配置目录 `agent-browser-chrome-<uuid>`。 | `cli/src/native/cdp/chrome.rs:467,546` |
| MCP 模式 | `agent-browser mcp` 的每次工具调用都再起一次 CLI，所以也要经过同一个守护进程和 Unix socket。 | `cli/src/mcp.rs:4499`（`run_cli`） |
| 给 agent 的用法 | `snapshot` 把页面输出成带 `@e1` 这类引用的可访问性树，agent 按引用点击、填写。自带 skill：`agent-browser skills get core`。 | README |
| 许可和发布 | Apache-2.0。最近 30 天发了 10 个版本（0.39.1 到 0.43.0），还在 0.x。单个源文件很大（`actions.rs` 910 KB）。 | `npm view agent-browser time` |

## 2. 沙箱里能不能跑：实测结果

测试在 PLC 执行者的 Claude Code 沙箱里做，就是这次执行用的沙箱。

| # | 测试 | 结果 |
|---|---|---|
| 1 | `agent-browser open https://example.com`（自带的守护进程） | 失败。守护进程日志：`Failed to bind socket: Operation not permitted (os error 1)` |
| 2 | Chrome for Testing 156，`--headless=new --remote-debugging-port=0` | 失败，退出码 21。`bootstrap_check_in ... Permission denied`，`Failed to bind() .../SingletonSocket: Operation not permitted` |
| 3 | chrome-headless-shell 131，`--single-process --no-sandbox --disable-gpu --use-mock-keychain --disable-crash-reporter --remote-debugging-port=0` | 成功。写出 `DevToolsActivePort`，`/json/version` 返回 `HeadlessChrome/131.0.6778.204` |
| 4 | 在测试 3 的浏览器里经 CDP 打开 `file://` 下沙箱能读的文件 | 能读到内容 |
| 5 | 对沙箱允许的 Unix socket 路径调 `bind()`；对别的路径调 `bind()` | 允许的路径返回 `EADDRINUSE`（内核在处理，沙箱没拦）；别的路径返回 `EPERM` |
| 6 | 测试 3 的浏览器加 `--proxy-server` 走沙箱代理，由 CDP 回答代理认证，打开 `https://example.com` 和 `https://github.com` | 失败：`net::ERR_CERT_AUTHORITY_INVALID`。连接和认证都到了，失败在证书 |

测试 5 说明：沙箱规则里，`allowUnixSockets` 里的路径同时放行 `bind` 和 `connect`（`@anthropic-ai/sandbox-runtime` 0.0.81，`dist/sandbox/macos-sandbox-utils.js:969-977`，用的是 `subpath`，目录也行）。PLC 现在只把 ssh-agent 的 socket 放进去（`packages/core/src/sandbox-policy.ts:372`）。

测试 3 和 #169 的差别：#169 用的是完整的 Chrome。headless-shell 没有 SingletonSocket；`--single-process` 让它不用 mach port 和子进程会合，所以不碰被沙箱挡的系统服务。这和 2026-11-10 用 puppeteer pipe 模式的结果一致，这次换成 TCP 调试端口也行。

没有测到的：

- agent-browser 加上 socket 目录以后的完整流程。这次执行的沙箱不能改设置，所以只分别验证了两半（测试 3 和测试 5）。
- Codex 执行者。它用 Codex 自己的 `--sandbox workspace-write`（`packages/runtime/src/codex.ts:483`），不是同一套沙箱规则。
- pi 执行者。它用 `@anthropic-ai/sandbox-runtime`，规则代码和测试 5 相同，但没有实际运行。

## 3. 安全机制

agent-browser 的安全功能默认全部关闭。文档原文：「By default, agent-browser imposes no restrictions on navigation, actions, or output.」（`docs/content/docs/security.mdx:8`）

| 机制 | 它做什么 | 对 #169 的意义 |
|---|---|---|
| 域名白名单 `--allowed-domains` | 按主机名拦导航和子资源请求，也拦 WebSocket、EventSource、WebRTC。`file://` 没有主机名，白名单打开时 `open file:///...` 会被拒（`network.rs:109-116`，`actions.rs:6289`）。 | 只在白名单打开时有效。它按主机名判断，不解析 IP，不是 SSRF 防护。文档自己说它不是系统防火墙。 |
| 默认的 `file://` | 不拦。`--allow-file-access` 只多开文件之间互相读的权限（`chrome.rs:557`）。 | 默认能打开 `file://`。 |
| 动作策略 `--action-policy`、确认 `--confirm-actions` | 按类别允许、拒绝或要确认：`eval`、`download`、`upload` 等。 | 只管经过 agent-browser 的命令。 |
| 页面内容边界 `--content-boundaries` | 用随机 nonce 包住页面内容，帮模型分清工具输出和页面文字。 | 对提示注入有帮助，和本机文件无关。 |
| 凭证库 `auth` | 密码加密存在本机，不进模型上下文。 | 和 #169 无关。 |
| 自定义 CA `--ca-cert` | 只在 Linux 上对浏览器生效；macOS 上返回 `--ca-cert is currently supported only on Linux`（`chrome.rs:669`）。 | 解决不了测试 6 的证书问题。 |

关键的一点：这些机制都在 agent-browser 进程里，不是边界。执行者有 shell，可以直接读 `DevToolsActivePort`，再用原始 CDP 连浏览器，绕开 agent-browser 的所有策略。所以真正的边界只能是操作系统的沙箱：

- 浏览器在沙箱里：浏览器的权限等于执行者的权限，绕开 agent-browser 也拿不到更多。
- 浏览器在沙箱外：执行者经 CDP 拿到的是沙箱外的权限，必须有一层 CDP 过滤，而且要过滤得完整。

## 4. 三个方案对比

方案 C 最简单，也最安全；它只差证书一项没有验证。

| | A：#169 原方案（daemon 在沙箱外起 Chrome，经 CDP 给执行者） | B：直接装 agent-browser | C：浏览器和 agent-browser 都留在沙箱里（推荐） |
|---|---|---|---|
| 能不能跑 | 能 | 不能（测试 1、2） | 能起（测试 3、5）；HTTPS 证书待解决（测试 6） |
| PLC 要写的代码 | Chrome 生命周期（启动、端口、按执行隔离、清理）；一层完整的 CDP 过滤代理 | 无，但跑不起来 | 沙箱策略加一个 socket 目录；装一个固定版本的 headless-shell；设几个环境变量；执行结束时关浏览器 |
| 本机文件的风险 | 高。浏览器在沙箱外，下面的 CDP 能力都要逐个挡住：`Page.navigate`、`Target.createTarget` 打开 `file://`；`Browser.setDownloadBehavior` 把下载写到任意目录（例如写 `~/.zshrc`，等于沙箱外执行代码）；`DOM.setFileInputFiles` 把任意本机文件放进上传框再发出去。`URLBlocklist` 只挡第一类。 | 同 A，前提是能跑 | 低。浏览器读写的范围和执行者的 shell 相同，私钥、钥匙串、PLC 的配置都读不到 |
| 别的进程连调试端口 | 有风险。127.0.0.1 上的端口本机任何进程都能连，要按执行加鉴权 | — | 端口也在 127.0.0.1，但连上它只能得到沙箱里的权限 |
| 维护成本 | 高。CDP 有几百个方法，Chrome 升级会加新方法，过滤层要跟着审 | — | 中。要跟 agent-browser 的版本（发布很快，要固定版本）；`--single-process` 是 Chromium 不推荐的调试模式，个别站点可能崩 |
| 浏览器能力 | 完整 Chrome | — | headless-shell：没有扩展，没有有头模式；对执行者抓页面、填表、截图够用 |

## 5. 实施建议（方案 C）

实现前，先做「待验证」里的第 1 项。它不通时，方案 C 只能访问不经过 TLS 终止的站点。

1. 在 `sandboxPolicy` 里，给执行者角色加一个按执行区分的短目录，放进 `allowUnixSockets`。路径要短：macOS 的 Unix socket 路径上限是 104 字节，agent-browser 超长时会报错（`connection.rs:1013-1018`）。
2. 给执行者设环境变量：
   - `AGENT_BROWSER_SOCKET_DIR`：第 1 步的目录。
   - `AGENT_BROWSER_EXECUTABLE_PATH`：daemon 在沙箱外装好的 headless-shell，固定版本。
   - `AGENT_BROWSER_ARGS`：`--single-process`、`--no-sandbox`、`--disable-gpu`、`--use-mock-keychain`、`--disable-crash-reporter`。
   - `AGENT_BROWSER_IDLE_TIMEOUT_MS`：比默认的 1 小时短，例如 10 分钟。
   - `AGENT_BROWSER_NO_VERSION_CHECK=1`：不让它每次去查 Chrome 发布博客。
3. 用固定版本装 agent-browser（npm 的 `agent-browser` 和 `@agent-browser/cli-darwin-arm64`，发布者是 Vercel）。按「用宿主的包机制，固定版本」的做法，不复制进仓库。
4. 执行结束时，daemon 用这次执行的 socket 目录跑 `agent-browser close --all`，再按目录里的 `.pid` 文件清掉剩下的进程，然后删目录。
5. 给执行者的 skill 加一段：用 agent-browser 前先跑 `agent-browser skills get core`。
6. 加一个集成测试：在执行者沙箱里起 agent-browser，打开本地 HTTP 页面，做一次 `snapshot` 和 `click`。
7. Codex 执行者单独评估。它的沙箱不能放行 Unix socket 时，退回 puppeteer 的 pipe 模式（不需要 socket，2026-11-10 已验证能起），或者不给 Codex 浏览器。

## 待验证

1. **沙箱代理的 CA。** 执行者沙箱有要打码的密钥时，代理终止 TLS（`sandbox-policy.ts:510-533`），浏览器要信任代理的 CA。可选的做法：
   - 用 `--ignore-certificate-errors-spki-list=<代理 CA 公钥的哈希>`，只信任这一个 CA，别的证书照常检查。哈希要由 PLC 从沙箱给的 CA 文件（`SSL_CERT_FILE`）算出。这次没有算：读这个文件的命令被自动审批拒绝了。
   - 只在执行者用浏览器时，不终止 TLS。代价是那次执行里打码的密钥不能注入。
   - 两种做法都要在实现时实测。不能用 `--ignore-certificate-errors`：它关掉所有证书检查。
2. agent-browser 加上 socket 目录后，在 Claude Code 执行者里跑通完整的 `open`、`snapshot`、`click`。
3. pi 执行者（sandbox-runtime）里同样跑一遍。
4. `--single-process` 在常用站点上是否稳定。

## 来源

- agent-browser 仓库，提交 `1cc19526`：`README.md`；`docs/content/docs/security.mdx`、`configuration.mdx`、`sessions.mdx`、`proxy.mdx`、`engines/lightpanda.mdx`；`cli/src/native/daemon.rs`、`cli/src/native/cdp/chrome.rs`、`cli/src/native/network.rs`、`cli/src/native/actions.rs`、`cli/src/mcp.rs`、`cli/src/connection.rs`。
- npm：`npm view agent-browser`、`npm view @agent-browser/cli-darwin-arm64`（版本 0.43.0，仓库指向 vercel-labs/agent-browser）。
- 本仓库：`packages/core/src/sandbox-policy.ts`、`packages/runtime/src/codex.ts`。
- `@anthropic-ai/sandbox-runtime` 0.0.81：`dist/sandbox/macos-sandbox-utils.js`。
- 第 2 节的实测：2026-11-13，在 #369 的执行者沙箱里运行。
