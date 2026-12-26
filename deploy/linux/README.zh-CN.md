# PLC 自托管与跨主机接力预览

本版适合用测试数据演练。默认升级仍然使用原来的本地连接。服务器可以由用户自己部署，无需注册 PLC 云账户。模型提供商、推送、网络和域名由部署者自行安排。

| 场景 | 运行方式 |
| --- | --- |
| 只在本机使用 | 保留原配置、凭证、SQLite 和发件箱，无需执行下列步骤 |
| 连接另一台独立主机 | 在设置 → 主机添加并切换。原来的服务仍在运行，两端数据独立 |
| 临时把本地任务交给 SSH 主机 | 在桌面端或 CLI 预览并发送。使用远端独立账号时，确认启动后可合盖。模型经 Mac 上的 Gateway 转发时，Mac 必须保持在线 |
| 长期把调度、数据库和记忆放到服务器 | 桌面端选择「迁移 Gateway 到服务器」或按第 3 节手动迁移。模型和执行环境也在服务器可用时才能脱离 Mac |
| 让某个执行步骤在 Mac 与服务器间往返 | 可用常驻 Worker 和工单内的接力按钮。执行结果落在独立目录 |

**只有一个主库。** 服务器运行 supervisor、daemon、Lead、调度器、网关和 SQLite。会话、工单、审批、笔记、附件及加密配置随主库保留。使用 Hindsight 时，还需要独立持久化它的 PostgreSQL 数据和模型配置。通过桌面自动迁移时，Mac 使用 SSH 隧道连接。手机及其他设备需另行配置 HTTPS/WSS 和配对。不要让两个进程跨网络共写 SQLite，也不要用文件同步软件同步活库。

### 多台设备共享服务器的记忆和工具

每台设备分别领取邀请并连接同一 Gateway。手机和其他 Mac 选择「设置 → 主机 → 连接已有 Gateway」，配对后切换到对应服务器。使用桌面托管的 Gateway 时，Android 可按第 2.1 节直接扫码接入。使用独立反向代理时见第 2.2 节。

常驻偏好由服务器存储，已授权设备可在「设置 → 记忆」读取和更新。工具由对应 Gateway 的 Lead 调用，沿用服务器上的连接、审批和权限。每台设备有独立的访问凭证，撤销某台设备后它的旧凭证会失效，其他设备仍可访问。执行节点的注册凭证只用于执行任务，不能当作设备配对凭证。

## 通过 SSH 接力本地工单

适用于保留原有 Mac 主库和本地工单，只把一次执行交给另一台主机的场景。「设置 → 主机」顶部显示「这台电脑上的 Gateway」或「远程 Gateway」及实际连接状态，下方的执行节点沿用当前 Gateway 的工单。「连接已有 Gateway」需要运行中的服务器生成的配对邀请，配对后点击「切换」才使用该连接。未添加 SSH 主机时，原调度方式不变。

### Gateway 和 Worker 怎么分工

- Gateway 负责 Lead、审批、调度、工单、模型授权和唯一的 SQLite 账本。绑定的 Companion 与 CLI 是客户端。「设置 → 模型」修改当前连接的 Gateway。添加 SSH 执行主机不会切换主库。
- Worker 管理执行器进程、工作目录、启动器、事件流和未确认回执。本地发行包使用私有进程 IPC。开发模式、未构建版本和 `PLC_EMBEDDED_WORKER=1` 使用内嵌适配器。远端执行不接触 PLC 主库。SSH 反向转发只开放 Worker 注册和本次执行的模型路由。
- Gateway 模型由用户在添加时指定，默认填入当前首选项。每次执行签发临时凭证，最长 24 小时、最多 64 次调用，结束后失效。支持 Pi 的 OpenAI Chat Completions、Responses 与 Anthropic Messages 路由。更换首选模型不会静默切换已经授权的 Worker。
- 独立账号使用执行主机上的登录或 API 密钥。要让模型调用在合盖后继续，可使用独立账号，或把 Gateway 本身部署在常在线的主机上。Worker 开始后本地会暂存未确认事件，再连接时按执行段和序号补发。重试不会回放完整聊天记录，也不能迁移模型服务的 KV 缓存。
- Mac 与手机经 HTTPS/WSS 连接自托管 Gateway。手机无须访问 SSH 密钥。客户端与 Gateway 先检查协议，独立 Worker 必须匹配 Worker 协议版本。升级时等所有接力返回，再点「更新 Worker」。协议不一致时拒绝分派。

### 远端准备

1. 使用受信任的独立 Linux 账号，安装 Python 3.9 以上版本。需要支持非交互式 SSH 和脱离登录会话后继续运行的进程。先在终端核实主机指纹并登录。非默认端口、跳板机和密钥路径写在本机 SSH 配置的 Host 条目中。
2. 「安装 Worker」会按需在 Linux x64/ARM64 用户目录安装 Node 24、Pi 与本版本 Worker。无需 sudo，SSH 服务需允许 Unix 套接字反向转发。缺失依赖时需能访问 nodejs.org 和 npm；离线环境可预装并通过 `~/.config/plc/worker-runtime.json` 设置绝对路径，例如 `{"node":"/opt/node/bin/node","pi":"/opt/tools/pi"}`。安装目录为 `~/.local/share/plc/worker-v2/<部署编号>`，运行目录为其下的 `workers/<主机名>/<执行段>/work`。每台默认同时执行 1 个任务。安装前检查运行时，安装包按摘要校验。Gateway 在线时会定期尝试恢复失联服务。若执行器意外中断，先人工核对进程及副作用，再按日志恢复，不能直接强制解锁。
3. 需要自己的模型账号时在远端登录 Pi，建议指定与本地 Run 完全一致的模型。未指定时使用运行时默认模型，检查通过不代表一定有模型额度。Claude Code、Codex 通过 CLI 指定运行时，需自备对应 CLI 和登录。工作区不是系统沙箱，使用专用低权限账号。

### 兼容已有 SSH 执行器

选择「使用已有 SSH 执行器」或 `plc host add build-box --legacy` 可保留原有方式，无需安装常驻进程。

1. 在远端给执行账号安装 Pi，配置好模型、凭证和预算，确保非交互式 SSH 的 PATH 能找到 `pi`。默认使用非交互式 Pi，工具限于 read 和 edit，关闭会话保存、项目扩展、Skills、MCP 和提示模板。使用第 4 节的独立 Worker 或下述自定义命令可进一步限制文件和验证程序。就绪检查只检查命令是否存在，不能代替模型授权检查。
2. 也可在远端写入 `~/.config/plc/ssh-worker.json`，示例如下。命令只能由远端账号设置，使用绝对路径和参数数组。请让配置和程序仅允许可信管理员或该执行账号写入。

```json
{"command":["/opt/worker/bin/continue-ticket"]}
```

程序在一次性工作目录中启动，通过标准输入读取目标和检查点，或读取 `PLC_TICKET_FILE`、`PLC_CHECKPOINT` 指向的 JSON。只修改已有文件，完成时退出码为 0。可在检查点同目录写入 `checkpoint.next.txt`，建议使用纯文本摘要或带 summary 的 JSON。未提供摘要时，会取输出日志末尾作摘要，不要打印机密。独立账号具有系统权限，工作目录本身不提供操作系统沙箱。请自行隔离模型账号及网络，限制运行成本。

### 在 Desktop 操作

1. 连接原本机，打开「设置 → 主机 → 添加执行节点」。从 `~/.ssh/config` 的明确 Host 别名中选择，或直接填写 `user@host`。点「检测 SSH 连接」只读取系统、架构和 Python 版本。确认模型来源后点「安装 Worker」，等到 Gateway 显示「已就绪」即可。验证期间只查询回连状态。若失败可重试验证。已有节点可在列表中点「更新 Worker」。桌面端和同一数据目录的 CLI 共用该列表。接力接口只接受本地桌面应用的私有请求头或 CLI 临时管理凭证。浏览器、手机和已配对的远端主库没有此入口。
2. 打开有正在运行或已暂停的执行器的本地工单。执行目录应为已有提交、无未解决冲突的 Git 根目录。点击「在云端继续」，核对文件清单再确认。可先输入逗号分隔的相对路径缩小范围。发送前再次核对摘要，暂停原执行器并检查其进程已退出。发生变化时留在本地，刷新后再次预览。
3. 独立账号模式等云端开始执行后再断开。使用本机 Gateway 模型时，保持本机在线直到执行完成。重新连接后，打开同一工单查看结果，点「回到本地继续」审阅差异。可以应用到原工作树并解锁，也可选择不应用并解锁。如果 PLC 为这次执行建立了独立 Git worktree，补丁会应用到该 worktree，主检出目录不会改变。保留原暂存区，原执行器仍暂停。检查工作树并运行本地测试后，视需要选择原有的恢复、验收或返工操作。
4. 主机记录存在本地 SQLite 中。旧版 SSH 执行器的任务目录在远端 `~/.local/share/plc/ssh-jobs/<key>/`，包含输入、work/、output.log 和 state.json。结束接力不会自动删除远端副本。保留必要产物后由管理员管理存储。不要在接力期间改变别名指向、清空目录或删除凭证。离线时保持锁定，重连查状态。结果未知时不要重派，应核对目录、命令是否仍在运行、文件改动及外部副作用。

### 通过 CLI 操作

```sh
# 任选一种添加方式。后两种使用远端账号
plc host add build-box --gateway-model provider/model
plc host add other-box --runtime pi --model provider/model
plc host add user@worker.example.com
plc host list
plc host check build-box
plc handoff send 42 build-box --file src/math.js
plc handoff send 42 build-box --file src/math.js --confirm PREVIEW_SHA256
plc handoff status 42
plc handoff apply 42 --confirm PATCH_SHA256
```

停止已分派的任务用 `plc handoff cancel 42 --confirm JOB_KEY`。Gateway 会等 Worker 确认退出，离线时保留锁。远端处于排队状态且尚未分派时，可立即取消。要改变现有 SSH 节点的授权方式，应先收回所有任务，移除节点后再重新添加。

42 是工单编号。第一次 send 只做预览，第二次使用预览的 digest。省略 --file 会选择符合条件的全部文件。明确同意发送当前选择时可以用 --yes。远端成功后，从 status 读取 patch 和 digest。若不应用，使用 `plc handoff release 42 --confirm JOB_KEY`，参数取 status 的 key。确认返回后，`plc run resume RUN_ID` 可以恢复原执行器，RUN_ID 取 status 中的 run。没有在途接力时可用 `plc host remove build-box` 移除记录。

### 发送范围与限制

- 发送工作树中已跟踪的 UTF-8 普通文本和当前未提交改动，单个最多 512 KiB，共 5 MiB、1000 个文件。未跟踪文件、符号链接、硬链接、部分常见凭证文件和二进制文件不会发送。文件名过滤无法发现所有秘密，请核对内容。Git 历史、依赖目录、文件权限和索引不会同步。远端工作区是文件副本。新建或删除文件的结果需在远端另行取回。
- 发送标题、说明、最近 6 条决策或里程碑、最多 24 个计划步骤、20 条验收标准和待审批编号。不会传递完整会话、授权令牌或已有工具批准。接收端仍会消耗推理 token。
- 工作区变更时拒绝套用旧补丁。命令退出成功仅代表此步骤结束，任务的验收仍由原 PLC 处理。云端任务不会随本地窗口退出而自动取消，不保证远端重启后能自动恢复。需要长期托管数据库、memory 和多设备状态时，请使用下文的自托管主机与常驻 Worker 模式。

## 1. 准备 Linux 服务

推荐优先在受信任的私网或 VPN 内测试，使用设备信任的 TLS 证书。示例面向 Linux ARM64、systemd、Git 和 `desktop/node-version` 指定的 Node.js 版本。2 核机先只跑一个 Worker，模型推理优先用已配置的外部服务。

在源码根目录构建。已取得预览 tar 包可跳过这一步。

```sh
npm ci
npm run build
npm run build:web
sh deploy/linux/package.sh /tmp/plc-preview.tar.gz
```

在 Linux 上校验包的摘要，解压到空目录。用非 root 用户安装依赖，安装期间需要联网，保留开发依赖以运行 tsx 和 patch-package。

```sh
mkdir plc-preview
tar -xzf plc-preview.tar.gz -C plc-preview
cd plc-preview
node --version
cat desktop/node-version
npm ci --include=dev --no-audit --no-fund
node --import tsx deploy/linux/smoke.mjs
node --import tsx deploy/linux/memory-smoke.mjs
node deploy/linux/pi-smoke.mjs
```

第一项测试启动临时服务、模拟配对并重启。第二项使用模拟 HTTP 服务验证记忆恢复门禁，不需要模型或真实凭证。第三项使用本机模拟模型，实际运行 Pi CLI 和写文件工具。三项都使用临时目录。

- 将安装完成的目录放到 `/opt/plc`，代码由管理员持有，服务用户只需读取和执行。创建无 sudo 权限的专用账户和组 `plc`，主目录 `/var/lib/plc`，权限 0700。确保该用户可以从服务 PATH 找到 Node、Git 及所需的 agent。
- 在管理机使用下节命令生成公钥。把公钥配置行放入服务器 `/etc/plc/server.env`，由 root 管理。按需再配置 `PLC_WORKER_GRANTS=/etc/plc/grants.json`。此文件仅存哈希，需允许 plc 读取。未设该变量时 Worker 路由关闭。
- 检查 `plc.service`，默认使用 `/var/lib/plc/data`、关闭本地自动配对和扩展同步、只监听回环端口 47130。迁移旧库时须**先完成第 3 节**，避免服务创建空库。
- 使用 `Caddyfile.example` 替换域名，按部署环境限制访问范围。保留私有路由拦截，不对外转发本地管理接口。确保 WebSocket 升级、HTTPS 和手机 DNS 均可用。禁止直接暴露 47130。只在可信设备打开配对链接。

```sh
sudo install -m 0644 /opt/plc/deploy/linux/plc.service /etc/systemd/system/plc.service
sudo systemctl daemon-reload
sudo systemctl enable --now plc
curl -fsS http://127.0.0.1:47130/v1/health
curl -fsS https://plc.example.com/v1/discovery
```

## 2. 配对 Mac 和手机

### 2.1 Android 扫码接入桌面托管的 Gateway

适用于运行在 Mac 上的 Gateway 和通过桌面 SSH 托管的 Linux Gateway。三端都需要支持设备证书的版本。已迁移的服务要单独升级 Gateway 程序，保留数据目录，勿重复迁移。Android 需要包含原生模块的新安装包，单独更新 JS 或使用 Expo Go 无法加载证书模块。默认不监听手机端口，旧邀请和现有连接保持有效。

1. 先在桌面「设置 → 主机」核对当前连接的 Gateway。打开「Android 手机接入 → 配对或管理手机」，输入便于识别的设备名。
2. 确认手机能访问的地址。输入域名或 IPv4 即可，默认 TCP 47443，也可填写带端口的 HTTPS 地址，端口范围为 1024 到 65535。
   - **Mac** 建议使用无线局域网的 IPv4，例如 `https://192.168.1.20:47443`。核对网卡，确保两台设备在互通的网络中，并允许应用接受入站连接。Mac 睡眠时无法访问。
   - **远程服务器** 可填 `https://gateway.example.com:47443` 或手机可达的服务器 IPv4。SSH 别名和手机自身的回环地址不可用。在服务器防火墙和云安全组中仅放行所选的手机端口，按需限制来源。域名须能解析到可达的 IPv4。公网地址经过 NAT 时需要将相同端口转发到 Gateway。无需 VPN、公共 CA 或 Caddy。保留原私有管理端口的限制，切勿公开 47130、数据库或模型服务。
3. 点「开启接入并显示二维码」。指定本机 IPv4 时绑定对应网卡，其他地址会监听全部 IPv4 网卡。手机直接连接此端口。TLS 必须到达 Gateway，提前终止 TLS 的 HTTP 代理会导致证书校验失败。远程 Gateway 在线时，即使退出桌面应用，已配对的手机也能独立访问它。
4. Android 首次使用时点「扫码连接 Gateway」。已有连接时在「设置 → 主机 → 连接已有 Gateway」内扫码。确认地址后申请配对。两端显示相同的六位数才在桌面点「信任这台手机」。手机端会检查 Gateway 身份、协议并切换到该主机。核对聊天或工单内容确认连接。签发成功只表示服务器已发出证书。
5. 邀请一次有效，15 分钟后失效。一个 Gateway 同一时间只有一个邀请。取消、重新生成或重启 Gateway 会使原邀请失效。不要转发二维码或授权码。关闭面板后可在同一处继续查看。发现陌生请求或数字不一致时请拒绝。

**设备管理**  每台手机独立配对。桌面撤销信任会断开该手机并使凭证失效。停用手机接入会停止监听并断开所有手机，保留设备授权。网络地址变化后停用并重新开启，用新地址重新配对，在桌面撤销旧记录。手机丢失时直接撤销，清理手机本地记录无法替代服务端撤销。

**证书与迁移**  Android 在 Keystore 创建私钥，只发送公钥和签名。二维码带 Gateway CA 指纹及一次性邀请，手机按指纹和主机名验证 TLS 服务器。业务请求使用设备证书和绑定到该公钥的令牌，实时连接使用设备证书及一次性票据。设备具有普通 Companion 权限，包括响应审批。设备证书有效 90 天，最后 30 天内在线请求会尝试续期，过期后需重新扫码。Gateway 数据目录里的 `phone-access/authority.json` 包含签发密钥，目录和文件权限分别为 0700 和 0600，禁止分享或纳入日志。主库迁移不会携带此目录，目标 Gateway 需要重新配对。旧主机退役前请停用手机接入并关闭对应防火墙规则。

**故障定位**  无法创建邀请时检查三端版本、地址及端口占用。扫码后没有出现六位数时检查 DNS、路由、防火墙、Wi-Fi 客户端隔离、两端时钟和地址是否与监听配置一致。收到证书但连接失败时先撤销该未完成的设备记录，再生成新邀请。不要关闭证书校验。

### 2.2 独立部署的反向代理与签名邀请

在管理机的 PLC 目录生成该主机独享的签名密钥。私钥由管理员保存，服务仅需命令打印的 `PLC_OPERATOR_PUBLIC_KEY=…`。不要把私钥、二维码或邀请链接放进仓库、日志或截图。

```sh
umask 077
node deploy/linux/operator.mjs init "$HOME/plc-operator.pem"
```

配置服务并启动后，在管理机开一条 SSH 隧道。示例占用本机 47131，避开本地 PLC。保持两端时钟同步。

```sh
ssh -N -L 127.0.0.1:47131:127.0.0.1:47130 operator@plc.example.com
```

在另一个终端为每台设备各签发一次。隧道用于签发，配对后的设备直接连接域名。

```sh
node deploy/linux/operator.mjs invite "$HOME/plc-operator.pem" wss://plc.example.com Mac 47131
node deploy/linux/operator.mjs invite "$HOME/plc-operator.pem" wss://plc.example.com Phone 47131
```

新版 Mac 的本地界面或手机 Companion → 设置 → 主机。粘贴链接或手机扫码，确认地址，添加后点击切换。签名邀请可授予审批权。每台设备单独管理，移除本地记录后也应在服务端的已配对设备里撤销旧授权。原生凭证保存在 SecureStore，网页使用当前本地来源的 localStorage。Mac 纯客户端模式需要已安装本版桌面壳和本地网页资源，可通过 `PLC_CLIENT_ONLY=1` 或迁移产生的 `primary.retired` 进入。不要同时启动抢占同一端口的本地服务。

## 3. 可选的主库迁移

### 通过桌面迁移到自己的 SSH 账号

1. 先让 Mac 上的 Gateway 正常运行。确认 SSH 主机指纹，使用支持非交互登录和本地转发的 Linux 用户账号。目标需要 Python 3.9+、网络和可写的用户目录。安装器按需准备 Node 和 npm 依赖，无需 sudo。
2. 在「设置 → 主机 → 迁移 Gateway 到服务器」选择目标并点击「安装并检查 Gateway」。这一步会安装程序到 `~/.local/share/plc/gateways/<id>` 并发送模型目录地址和模型名，不发送主库或密钥。服务器需要能直接读取 OpenAI 兼容的 `/models` 目录，且目录包含当前模型。需要鉴权的目录会阻止自动迁移。目录可见不能保证推理成功。Mac 上的回环地址在服务器上指向服务器自己。
3. 先收回所有接力，停止运行中的任务。SQLite 中的笔记随库迁移，使用独立 Hindsight 的主库请走下方手动流程。外部 Git 仓库不会自动复制。确认服务器和账号可信后点击「备份并迁移」，再在系统对话框核对主机。数据库、配置、会话、附件和保险库密钥会传到该账号。备份保存在本地数据目录旁的私有目录，路径记录在 `primary.retired` 的 `backup` 字段。该文件包含激活凭证，请勿分享。
4. 桌面端通过 SSH 自动重连。远端仅监听回环地址。桌面应用打开时会启动这台电脑的 Worker。先核对模型、工作目录、设备配对及其他 Worker，再继续任务。服务器的 Supervisor 脱离 SSH 会话运行，当前未注册开机自启，服务器重启后重新打开桌面应用恢复。Mac 休眠期间依然需要可独立运行的服务器模型和执行环境。

同一流程的命令行入口如下。使用同一个本地数据目录和 SSH 别名，在检查结果符合条件后使用返回的摘要。确认后会自动启动远端服务。

```sh
plc gateway prepare build-box
plc gateway activate build-box --confirm DIGEST
```

远端验证完成前中断时保留源端，重新检查目标后再试。若已生成 `primary.retired`，本地主库已停写。重新打开桌面应用或执行 `plc gateway resume` 重试激活和启动，切勿删除停写标记或同时启动两个主库。

### 从桌面预检并用 CLI 手动切换

在目标端第 1 节的安装目录 `/opt/plc` 部署同版 Linux 包和依赖。用目标服务账号 SSH 登录，非交互 PATH 要能直接运行 Node。目标数据目录固定为该账号的 `~/data`，须为新目录，默认服务账号对应 `/var/lib/plc/data`。SSH 自动安装的 Worker 不包含完整 Gateway。若外部 Git 路径需要重新映射，请用下方手工流程。

1. 在原主机打开「设置 → 主机 → 迁移 Gateway 到服务器 → 使用 /opt/plc 中已有的安装」，选择 SSH 主机后点「检查目标服务器」，也可执行 `plc gateway move user@host`。预检仅检查 SSH 目标、接收协议和空目录，显示确认摘要，不发送业务数据。
2. 完成下方备份、停写、停止服务和导出记忆的操作。执行 `plc gateway move user@host --confirm DIGEST`。启用了 Hindsight 时追加 `--dump /path/to/memory.dump`。确认后会传送原始 Vault 密钥与主库到指定账户，必须信任该主机和管理员。
3. 恢复目录在验证完成前不会发布。目标端的 `primary.import-pending` 会阻止启动，源端写入 `primary.retired` 后才发送激活凭证。最后一次回执丢失可原样重试。若只完成了暂存，源端未退役，则目标必须保持停用，在服务端单独隔离这份未激活目录后重试。不要手工移除启动保护。
4. 终端输出本地私有备份目录。将其中的 key 与 archive 分开保管。机器级 SSH 配置、Worker 授权和旧设备令牌不会在目标上继续生效。恢复 PostgreSQL 并验证记忆、检查项目路径、重新配对，再启动任务。退回原端时先停写并隔离目标端，对有新写入的目标端做一次反向迁移。不可让旧库直接覆盖新数据。

### 手工备份与路径映射

先在隔离环境演练 `backup` 和 `restore`。真实切换前，暂停在跑的任务，交回所有 Worker，停止自动拉起、supervisor、daemon 和其他写入者。确认两个方向都有可用备份。**使用带退役检查的版本**，老程序无法识别退役标记。两台机器都在各自 PLC 目录执行命令。

- `DATA` 是包含 `plc.db` 的绝对目录。`PACK` 必须是尚不存在的目录，位于数据目录之外。`KEY` 是独立的 32 字节二进制密钥，单独安全传输和保管。不要将密钥连同归档一起上传。
- 已启用 Hindsight 时，在停止记忆写入后，从实际使用的数据库做 `pg_dump -Fc`，通过第 4 个位置参数传入文件路径。pg0 也需要能读取该库的逻辑导出。无法取得导出、服务配置或 Vault 原始密钥时先保留原主机。
- 工具会复制主库快照、指定的会话和附件目录、能力文件、配置、Hindsight 服务文件及可读取的原 Vault 密钥。它使用 AES-256-GCM 保护归档。目标 Linux 会把原 Vault 密钥放在受限的 `connections.key` 中，须保护整机和磁盘。它不替你迁移 Git 仓库、任意外部文件、模型缓存、系统钥匙串、运行时登录和 SSH 配置。

```sh
umask 077
openssl rand -out "$KEY" 32
node --import tsx deploy/linux/state.mjs backup "$DATA" "$PACK" "$KEY" "${PG_DUMP:-}"
```

正式切换时另选全新归档路径，将 `backup` 换成 `transfer`。导出完成时会在源目录写 `primary.retired`，本版服务拒绝再次拉起。源数据保留。切换后不要再启动原库。恢复前先将归档目录和密钥分开送达。用目标服务账户执行，`TARGET` 的父目录必须存在，目标目录必须不存在。

```sh
node --import tsx deploy/linux/state.mjs restore "$TARGET" "$PACK" "$KEY" "$PATH_MAP"
```

可省略末尾的路径映射文件。文件内容如 `{"/old/repos":"/srv/repos"}`，按最长目录前缀替换已知路径字段。事先准备好对应仓库并核对工作分支、权限、运行时及配置中的绝对路径。旧设备授权撤销后需要重新配对。没有 Hindsight 时可直接进行启动检查。

### Hindsight 恢复

若存在 `memory.restore-pending`，保持 PLC 主服务停止。准备兼容的 PostgreSQL、pgvector、uvx、模型和本地认证。以 plc 账户执行。若 embedding 或 reranker 使用本地路径，准备同一模型版本，保留原 `service.json` 副本并校正目标路径，禁止改变 embedding 指纹。

```sh
node --import tsx deploy/linux/memory.mjs prepare "$TARGET" "$PG_BIN" 5432 "$UVX"
# DB_NAME 使用上一步输出的数据库名。请管理员预先准备空库、扩展和所需权限。
"$PG_BIN/pg_restore" --exit-on-error --no-owner --no-acl -h 127.0.0.1 -p 5432 -d "$DB_NAME" "$TARGET/hindsight/restore.dump"
PLC_DATA_DIR="$TARGET" PLC_VAULT_KEY_SOURCE=file node apps/daemon/dist/hindsight.mjs
```

另开同一服务账户的终端，等 Hindsight 启动完成。

```sh
node --import tsx deploy/linux/memory.mjs verify "$TARGET"
```

校验会检查默认 `plc-lead` 的文档统计和原库标为完成的文档可读性，然后调整同步表索引并解除启动限制。仍需用已知内容做真实召回验证。关掉独立启动的 Hindsight 后，再启动 systemd 服务。若恢复失败，保留错误和备份，禁止直接删除待验证标记。仅在确认新端没有接收新写入且全部停止后，管理员才可归档源端退役标记并恢复原库。新端有写入时需重新规划迁移，避免丢失增量。

## 4. 从工单页接力

两台 Worker 以出站请求向同一主机登记，每个工作区仅需登记一次。当任意一台连续 30 秒没有上报，工单会显示离线并停止接受新转移。未配置 `PLC_WORKER_FLEET` 时，服务端不开启这个入口。旧的按 run 授权模式见下节，不要给同一工作区同时配置两种模式。

### 初始化工作区

在两端分别准备可信的 Git 仓库副本，使用同一个完整的基线提交 SHA。主机用该 run 记录的工作区路径匹配，未绑定工作区时用工单的 workdir。只有明确配置的根路径可接力，不自动包含其他仓库、子目录或 worktree。需要确认 local 对应的仓库确实是本次工作的源，主机不会从另一个目录合并尚未传出的改动。

```sh
umask 077
node deploy/linux/fleet-init.mjs "$HOME/plc-pair" https://plc.example.com \
  "$PRIMARY_WORKSPACE" "$BASE_SHA" "$MAC_REPO" "$CLOUD_REPO"
```

- 主机只接收 `fleet.json`，设置 `PLC_WORKER_FLEET=/etc/plc/fleet.json`，文件由管理员持有，允许服务账号只读。启用变量后重启主服务。可把多组条目合并到一个 JSON 数组中。每个工作区和密钥哈希必须唯一。文件写入用原子替换，移除条目后不再接受对应凭证。在接力结束后再轮换凭证。
- Mac 和云端分别接收 local 和 cloud 目录。目录移到仓库外，权限 0700，worker.key 权限 0600。每一端在自己的 agent.json 里配置命令和允许传送的未跟踪文件。请勿把密钥放在工作区中。
- agent.json 可选的 `command` 是本机绝对路径和参数数组，例如 `["/usr/bin/node","/opt/plc/deploy/linux/pi-segment.mjs","provider/model"]`。未配置 command 和 pi 时只接收工作区。若省略 `directory`，结果保存在配置目录下的 state。程序把工作区传给本机命令执行，主机不能远程指定任意命令。请用独立受限账户，避免暴露 SSH、管理员和服务端 Vault 密钥。
- 两端各执行一次以下启动命令，或使用进程管理器托管。Linux 可参考 `plc-worker.service`，专用账户名 plc-worker，私有配置目录 /var/lib/plc-worker。接力不依赖客户端持续在线，依赖接收端 Worker 持续在线。

```sh
node deploy/linux/agent.mjs /path/to/agent.json
```

### 让常驻 Worker 运行 Pi Agent

只在需要推理的一端设置 `pi`。使用安装目录中的 Pi Agent 和 ModelRuntime，并从 Worker 账号自己的 Pi 配置读取模型与授权。把以下字段合并到该端 `agent.json`，删除同端原有的 `command`，然后重启该 Worker。模型、文件清单和验证命令始终由执行端指定。

```json
{
  "pi": {
    "model": "provider/model",
    "files": ["src/math.js", "test/math.test.js"],
    "maxTurns": 8,
    "verify": ["/usr/bin/node", "/opt/checks/check-math.mjs"]
  }
}
```

- 首次部署可在安装根目录运行 `node deploy/linux/pi-smoke.mjs`。测试使用本机模型接口替身，实际运行 Pi、读写工具和验证步骤，不需要个人凭证。保持包内锁定的 Pi 依赖版本。服务账号须能读到自己的 Pi 配置，可通过 `PI_CODING_AGENT_DIR` 指定独立目录。不要从发送端同步 auth.json。
- 每次只启动一个新的 Pi 步骤，输入工单、短检查点、上一步结果和文件清单。不会装入项目扩展、历史聊天、其他工具或交互式 shell。Pi 只能先读再替换指定文件里的唯一文本。支持最多 64 个已有的 UTF-8 普通文件，每个不超过 24000 个字符，路径分段以英文字母、数字或下划线开头，只允许额外的空格、点和连字符。不支持符号链接、硬链接和新建文件。只列出准许提交给模型的文件。其他 Git 跟踪文件仍会随工作区传给目标 Worker。
- 默认最多 8 轮，可设为 1 到 20 轮。每段最多 24 次工具调用，每轮输出上限 2048 token。15 分钟时发出中断请求。实际 token 费用取决于模型和文件大小。模型须支持工具调用并按要求输出 JSON。使用前确认模型供应商、预算和数据边界。
- `verify` 可选，使用绝对路径和参数数组，最长 120 秒。它在副本中运行，拥有 Worker 账号权限。使用受信任的外部检查脚本和受限的系统账户。直接运行仓库里的测试代码需要另设沙箱。只有模型正常结束、报告 done 且所配置的检查通过，才会上报成功。未配置检查时验证字段为 not_run。Pi 产出的 `checkpoint.next.txt` 记录摘要、已编辑文件、验证结果和调用次数。模型的自述仍需审核。
- 回到本地后可选用本地 `pi`、预设验证命令或只接收。不要给同一端同时设置 `pi` 和 `command`。未声明的文件、已阻塞、无效报告或检查失败都须结合独立副本和日志处理。若终端不确定进程是否已退出，请遵循下方中断恢复流程。

### 在原目录应用已审阅的文件

发出前在本地 agent.json 增加 `"mergeFiles": ["src/math.js"]`，重启本地 Worker。仅列入两端均已存在的普通文本文件。返回步骤成功后，保持工单暂停，在本地查看差异，再用本次预览给出的 64 位摘要确认。

```sh
node deploy/linux/review.mjs /path/to/agent.json 42
node deploy/linux/review.mjs /path/to/agent.json 42 --apply REVIEW_SHA256
```

42 是 run 编号。命令仅将清单内的差异应用到原工作树，保留现有暂存区，不新建提交。清单外文件、提交历史和冲突需要另行检查。发出后如果原目录已发生变化、返回副本被修改或摘要不同，会拒绝应用。此时保留两份副本并手工核对，不能用旧摘要重试。审阅期间停用其他自动写入。检查合并结果后，才在工单页结束接力。

### 使用和恢复

1. 打开处于 active 阶段的工单。当前执行必须是最新的 execution executor，状态为运行中或已暂停。双方在线后按「在云端继续」，核对目标并确认。正在运行时调用 PLC 现有的暂停逻辑，等进程退出。长时间未退出时保留暂停状态，请核对执行器状态。
2. Worker 从同一 run 最近的里程碑和决策、Git 状态、HEAD 及上一段生成的 `checkpoint.next.txt` 自动组织有大小限制的检查点。不会重放整段会话。发送前两次采样工作区，不一致时等待下次轮询。暂存区、未暂存改动和基线之后的提交都会传出，未跟踪文件须显式列在 include 数组。确认接收后可以合盖。准备阶段的请求 120 秒后到期，遇到未允许的文件、快照超限或目录错误时检查 Worker 日志并重新发起。
3. 远端执行结束后按「回到本地继续」，确认后由 Mac 自动接收并运行本机设置的命令。输出目录为 `state/run-<运行编号>/step-<轮次>/plc-work-*`，具体路径见 Worker 日志和 state.json。先检查、合并结果，再点「结束接力」解除原执行器门禁。原 run 保持暂停，避免在旧目录继续。若需恢复原执行器，确认其工作区已具备最新改动后再点原来的继续操作。
4. 工作区处于交接中时，不要另启动执行器。中断后保留同一份 state 并重启 Worker。若上次退出时命令仍在执行，Worker 不会自动重跑。确认进程已结束、检查外部副作用并暂停该 Worker 后，执行 `node deploy/linux/agent.mjs CONFIG --review-failed RUN_ID EPOCH` 标为失败，再重启服务。外部副作用仍需人工核对。

### 旧版单次接力


只支持主库中处于 active 的工单，且最新的 execution executor 已暂停。使用其 **run ID**，不要用工单号。Worker 传输检查点、工单标题和说明、共享 Git 基线以后的本地提交、暂存与未暂存改动和明确允许的未跟踪文件。单份快照编码后最多 8 MiB，检查点最多 32,000 字符。不支持子模块和未解决冲突。确认提交历史和改动里没有秘密。两端需要可信的仓库副本和相同的基线提交。

管理机执行下列命令。只把 grants.json 放到服务器配置路径，分开把各自的 .key 交给相应 Worker。新增授权时合并原有数组，同一 run 的 id 不能重复。新授权默认双向都要求在设备上确认。

```sh
umask 077
node deploy/linux/worker-init.mjs "$RUN_ID" "$HOME/plc-grant-$RUN_ID" mac arm
```

每端用单独的私有配置。目录在仓库之外，每个 run 各用一个目录，避免并发复用。以下为 Mac 示例。

```json
{
  "id": "mac",
  "target": "arm",
  "endpoint": "https://plc.example.com",
  "keyFile": "/private/worker/mac.key",
  "repo": "/work/example",
  "directory": "/private/worker/run-42",
  "base": "0123456789abcdef0123456789abcdef01234567",
  "include": []
}
```

ARM 交换 id 和 target，使用本机目录和密钥。可用 `http://127.0.0.1:47130` 连接同机网关。接收方可选用 `command` 数组指定本机绝对路径和参数。命令在独立 Git 目录执行一次，读取 `PLC_CHECKPOINT` 和 `PLC_TICKET_FILE` 指向的文件。没有配置命令时只接收。先用无副作用的 `["/usr/bin/git","status","--short"]` 演练。使用单独账户、受限环境及运行预算。Git 克隆不提供系统沙箱，命令会继承 Worker 环境。不要传入管理员密钥。

### 可选的 Pi 执行器

在 ARM 的专用 Worker 账户下单独配置 Pi 登录和模型，确认本机服务环境能直接运行 Pi。把下列字段加入 arm.json，按实际安装路径和模型名称修改。若要在 Mac 收回时也调用 Pi，在 Mac 配置对应的路径。仅查看结果时省略 command。

```json
{ "command": ["/usr/bin/node", "/opt/plc/deploy/linux/pi-segment.mjs", "provider/model"] }
```

该脚本用工单标题、说明和检查点作为输入，运行一次独立 Pi 任务，默认关闭会话持久化、扩展、MCP、技能和 shell 工具。它没有自动继承原执行器的模型、权限策略、预算或已批准操作。使用前检查仓库、目标及本地授权。执行完成后请审核 `checkpoint.next.txt`，把仍然有效的约束和新结果整理到 `checkpoint.txt`。不会自动覆盖旧检查点。

### 往返步骤

1. ARM 在不会随 SSH 断开而退出的服务或 tmux 中运行 `node deploy/linux/worker.mjs wait arm.json`。该命令一次只接收一段工作。
2. Mac 在配置的 directory 建 `checkpoint.txt`，写清剩余目标、已做改动、验证结果、不能重复的操作和待确认事项。冻结源工作区，运行 `node deploy/linux/worker.mjs offer mac.json`。
3. 在已配对设备打开主库的设置 → 主机，核对工单、方向和摘要前缀后确认。请求有效期 10 分钟。看到 `ready` 表示已上传，**等到 `claimed` 再合盖**。命令成功退出仅说明进程返回零，仍要审核产物。
4. 远端更新检查点，检查未跟踪文件允许列表，运行 `node deploy/linux/worker.mjs offer arm.json`。确认后，Mac 执行 `node deploy/linux/worker.mjs receive mac.json`。检查输出路径、暂存区和工作区，自行合并到真正要继续工作的仓库。原目录不会被覆盖。
5. Mac 执行 `node deploy/linux/worker.mjs return mac.json` 解除原执行器的门禁。确认实际执行器能访问最新文件后再恢复原任务。回收授权和不再需要的临时工作区。

使用 `status` 查询阶段和 epoch。网络断开后 `retry` 只重交保存的请求或退出结果，不会重启命令。若 claim 的回复曾丢失，重试成功后须检查目录并人工继续。命令失败或中断时，确认进程已经退出，核查产物和外部副作用，再执行 `node deploy/linux/worker.mjs review arm.json EPOCH` 并交回。不要删除 transfer.json、偷取租约或同时运行两个执行器。未设置 requireApproval 的手工授权允许 `send` 直接传送，仅用于明确受信任的场景。

## 5. 范围和升级

- 网关保留 v2。新配对从 `/v1/discovery` 获取协议交集，仅收到 404 时用旧版 `/v1/health`。当前仅实现 v2，后续协议仍需适配和跨版本测试。Worker 单独使用 v1，建议两端同步升级。
- 先备份和演练恢复，再升级主机，逐台升级客户端。旧版能否回滚取决于数据库版本，保留升级前的数据快照和对应二进制。没有自动滚动升级。
- 此预览不做进程内存、TTY、模型缓存或第三方对话 ID 的实时迁移，不自动重放整段对话，也不保证外部副作用只发生一次。传输本身无需模型调用，新执行器仍会消耗上下文和推理 token。
- 手机可连接、确认和查看交接状态。原生发布包、后台推送、生产 TLS、真实模型推理及完整 PostgreSQL 恢复需按使用环境另外验证。

### Mac 执行模型和设备权限

SSH 迁移完成后，打开桌面端「设置 → 模型 → 这台电脑的 Worker」。首次优先使用本机 Pi 目录和原本机配置中无需密钥的回环模型，未发现本机模型时沿用授权的 Gateway 模型。选择来源和具体模型后点击「应用到这台电脑」，设置会保留。排队和执行期间禁止更换。此设置只作用于迁移发起端的 Mac Worker。下方的聊天和后台模型仍由 Gateway 管理。若模型服务只监听这台 Mac 的回环地址，合盖后远程 Gateway 无法调用它，需配置服务器可直连的模型服务。

已配对的设备可通过 `GET /v1/lead/models` 读取模型目录，通过聊天使用模型。具备聊天和查看工单权限的受信任设备可用 `POST /v1/memory/search`（JSON 字段 `query`）检索记忆。不会向设备下发模型供应商密钥。
