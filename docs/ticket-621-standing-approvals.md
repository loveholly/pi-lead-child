# 工单 #621 设计：一次批准升级成常设规则

状态：方案，等用户确认。这一轮只有文档，没有改代码。确认卡的改前改后视觉稿按用户 12-09 16:51 的决定放到第二轮。

本文里「Fairy」是用户给 Lead 起的名字。代码、路径、标识符里仍然叫 Lead。行号按 master 86e6a14。

## 1. 结论

现在所有「点一次只管一次」的确认，最后都落在 5 种卡上。第 3 节的统一机制覆盖其中 4 种：

- 一次性授权卡：`rule_change`。
- 外部定时器确认卡：`timer_request`。
- 连接写入确认卡。
- 信号源写入确认卡。

第 5 种是执行者的审批和决定。Fairy 现在已经可以自己批，用户只在外部的一轮里才会被问到，这条是底线，所以第 5 种不需要新机制。

做法是加一张常设规则表 `standing_approvals`，用户在卡上点「以后同类都允许」时，daemon 写一条窄的规则。以后遇到同一类操作，系统在发卡之前先查这张表。命中就直接做，并在 Fairy 动态里留一行，带「撤销」按钮。

底线（第 4 节）由代码在查规则之前先判断。碰到底线的操作，卡上不出现「以后都允许」，库里就算有规则也不会命中。

过去 30 天（11-09 到 12-09）本机账本里的数字说明这件事值得做：

| 卡 | 发出 | 用户确认 | 用户拒绝 | 没人点 |
| --- | --- | --- | --- | --- |
| 一次性授权卡（`rule_change`） | 60 | 38 | 2 | 20 |
| 外部定时器确认卡（`timer_request`） | 29 | 11 | 3 | 15 |

授权卡里 35 张是 `run_on_host`，16 张是外部的一轮里的 `abandon`，6 张是 `rework`，2 张是 `set_budget`，1 张是 `install_local_mcp`。用户点过的卡几乎都是「确认」。差不多一半的定时器卡没人点，过期了：12-07 那张提醒卡就是其中之一。

数据来源：`sqlite3 -readonly plc.db`，按 `events.kind` 统计 `rule_change.*` 和 `timer.request.*`。

## 2. 现状：逐次确认的入口

### 2.1 入口清单

下表列出每个入口在哪里决定要不要问、「只管这一次」在哪里决定，以及有没有现成的常设机制能跳过它。「能升级」一列是本方案的结论，理由在第 3、4 节。

| # | 入口 | 什么时候问（判断逻辑和位置） | 「只管这一次」在哪里定 | 现有常设机制 | 能升级 |
| --- | --- | --- | --- | --- | --- |
| E1 | `run_on_host`：沙箱外跑一条命令 | 免沙箱关着时，每条 `run_on_host` 都发卡：`packages/lead/src/turn-origin.ts:256` `authorizationCardResult` 调 `requestRuleChangeConfirmation`（`packages/engine/src/ui-actions/rule-change-confirmations.ts:146`）。免沙箱开着时，bash 碰到筛查器底线（`packages/engine/src/host-commands/screen.ts:42-48`）会被拒绝（`packages/lead/src/hands.ts:202`），拒绝里让 Fairy 改用 `run_on_host`。外部的一轮里，决策模型判断「不是用户交代的而且难撤回」时也要确认（`packages/lead/src/host-command-judge.ts:7-10`） | 卡上存下原样的命令。确认时比对参数，必须完全相同（`rule-change-confirmations.ts:181-188`）。先记决定再执行，同一张卡只执行一次（`rule-change-confirmations.ts:399-409`）。24 小时过期（`packages/protocol/src/rule-change-confirmations.ts:27`） | 免沙箱开关（`packages/engine/src/ui-actions/host-bypass.ts:32-35`）：要么全开要么全关，只能在设置页打开 | 能，按程序和子命令匹配；碰到底线的不能 |
| E2 | 被拦下的工单操作（`ticket_action`） | 两种情况：一是读过外部内容的一轮里的工单操作（`abandon`、`rework` 等，`packages/engine/src/ui-actions/authority.ts:50-52`）；二是只能在用户本人这一轮做的 5 个工单操作（`packages/engine/src/ticket-actions/authority.ts:34-35`）。两种都走 `authorizationCardResult`（`turn-origin.ts:256`），存成 `rule_change` 卡 | 同 E1：确认后按用户本人的操作执行一次（`rule-change-confirmations.ts:227-248`） | `delegation_policies`（`packages/engine/src/ticket-actions/delegation.ts:94`）只管单张工单的验收、返工和交付；`set_budget` 的小额调高已经由 Fairy 自己判断（工单 #562） | 第一种能，但只按「外部内容的来源」放（3.3 节）；第二种的 4 个操作是底线 |
| E3 | 外部的一轮里改规则 | `changesRules` 的操作在带外部内容的一轮里被拒绝（`ui-actions/authority.ts:50-52`、`packages/engine/src/ui-actions/index.ts:170`），`ruleChangeRefusal`（`turn-origin.ts:156`）存成 `rule_change` 卡 | 同 E1 | 无。用户本人正在说话的一轮本来就不拦 | 不能：这是底线 |
| E4 | 装本地 MCP（`install_local_mcp`） | Fairy 调用时先审查，再发 `rule_change` 卡（`packages/engine/src/ui-actions/installs.ts:8-9`、`rule-change-confirmations.ts:261-268`） | 同 E1 | 无 | 不能：改的是 Fairy 能用的工具 |
| E5 | 常设指令更放开的修改 | 分类器判为更放开时，建一条审批，24 小时有效（`packages/store/src/standing-order-changes.ts:460-474`、`:34`） | 审批行只对这一版修改有效，同一条指令新的提议会作废旧的（`standing-order-changes.ts:464`） | 收紧的修改直接生效（`standing-order-changes.ts:460-462`） | 不能：本身就是改规则 |
| E6 | 外部定时器确认卡（`timer_request`） | 外部的一轮里 Fairy 设定时器时，决策模型判断（`packages/engine/src/channels/timer-decision.ts:76-101`）。代价高于第 2 档（`timer-decision.ts:27`、`:98`），或者到点要替用户对外做事而授权表没放（`:92-96`），或者发信人是外部客户（`:91`），就问用户。要用子执行者去查的后台检查也问（`packages/engine/src/ui-actions/timers.ts:277-279`）。问用户时存下定时器（`timers.ts:321-324`、`:421`） | 卡上存下定时器参数，确认时原样设（`timers.ts:497`）。24 小时过期（`packages/protocol/src/timer-origins.ts:139`）。确认和取消都记成校准样本，但样本只微调代价，不会让下一次不问 | 授权表（`channel_policy.update`，`packages/engine/src/ui-actions/catalog.ts:739`）给出权限上限；校准样本 | 能，按来源、发信人、定时器种类和对外范围匹配 |
| E7 | 连接写入「先问我」 | 连接的 `write_policy` 是 `confirm`，而且工具不是只读时要确认（`packages/connections/src/hub.ts:1514-1517`、`:1544`）。Fairy 的工具在 `packages/lead/src/connection-tools.ts:214` 发卡 | 存下这一次的工具和参数（`hub.ts:1732-1737`），只放在内存里（`hub.ts:409`），30 分钟过期（`hub.ts:267`） | 每个连接的写入策略（设置页「先问我 / 直接写」）；2026-10-28 起新连接缺省直接写 | 能，按连接和工具匹配 |
| E8 | 信号源叫醒的一轮里的连接写入 | 这一轮由信号源叫醒，或者读过信号内容，而信号源没有 `actForUser` 时，非只读的写入先问（`packages/lead/src/signal-write-floor.ts:20-36`，在 `connection-tools.ts:212-214` 用）。用户本人正在说话的一轮不问（`signal-write-floor.ts:30`） | 同 E7 | 信号源的 `actForUser`（整个信号源一个开关） | 能，按信号源、连接和工具匹配 |
| E9 | 执行者的审批和决定 | Fairy 在不读外部内容的一轮里可以自己批（`catalog.ts:243-244`），也可以自己答指名问用户的决定（`catalog.ts:314-315`）。免沙箱开着时先交给 Fairy（`packages/engine/src/coordinator/interventions.ts:304-315`），Fairy 摆给用户时才算等用户（`interventions.ts:343`） | 每个审批、每个决定各自一行 | Fairy 本身的判断；单张工单的 `delegation_policies` | 不需要：剩下要问用户的只有外部的一轮，那是底线 |
| E10 | 只能在用户本人这一轮做的设置 | 代回复风格（`packages/engine/src/ui-actions/reply-style.ts:39-40`）、自动调用模型的上限（`packages/engine/src/ui-actions/auto-budget.ts:48-49`）等标了 `userTurnOnly` 的操作：不是用户本人这一轮时拒绝，不发卡 | 不存，下一次照样拒绝 | 无 | 不能：进 Fairy 的系统提示或者花钱的上限 |
| E11 | `user_direct` 操作 | 打开免沙箱、配对和作废设备、委托授权、模型登录、员工手册、频道连接、授权表等（`host-bypass.ts:35`、`catalog.ts:182`、`:739`、`delegation.ts:94`、`packages/engine/src/ui-actions/model-settings.ts:86-198`、`packages/engine/src/ui-actions/handbook.ts:117`、`packages/engine/src/ui-actions/channel-connections.ts:38`、`:86`）。Fairy 调用总是被拒绝，用户去设置页点 | 不是卡，每次都要用户自己点 | 无 | 不能：这些就是授权本身 |

E1、E2、E3、E4 用的是同一张 `rule_change` 卡（`rule-change-confirmations.ts:223-294` 列出它能存的 4 种操作）。所以统一机制只要接 4 个发卡点：`rule_change`、`timer_request`、连接写入、信号源写入。

### 2.2 现有的常设机制

现有的常设机制要么太粗，要么只管一张工单。没有一种能把「这一次」变成「这一类」。

| 机制 | 存在哪里 | 谁能改 | 粒度 | 撤销 |
| --- | --- | --- | --- | --- |
| 免沙箱开关 | kv，`host-bypass.ts` | 打开：`user_direct`；关掉：Fairy 也能关 | Fairy 的全部 bash 和 `run_on_host` | 设置页关掉，或者 Fairy 关 |
| 连接写入策略 | `connections.write_policy`，加密封印（`packages/connections/src/vault.ts:88`） | 用户在设置页 | 整个连接的全部写工具 | 设置页改回「先问我」 |
| 信号源 `actForUser` | kv，信号源定义 | 用户本人的一轮（改规则） | 整个信号源 | 改信号源 |
| 授权表 | `channel_policy` | `user_direct`（`catalog.ts:735-739`） | 每个频道、每类消息的权限上限 | 设置页 |
| 常设指令 | `standing_orders` | 收紧的 Fairy 直接改，放开的要审批 | 一条指令 | 回滚版本 |
| 委托授权 | `delegation_policies` | `user_direct` | 一张工单的验收、返工、交付 | 撤销那一行 |
| Lead 授权 | `lead_grants`（`packages/store/src/lead-grants.ts:1-20`） | 只能从 CLI 或控制面写 | 一项能力（现在只有 `confirm_item`） | 撤销那一行 |

`lead_grants` 的文件头写的原则正是本方案要的：授权必须是 Fairy 伪造不了的事实，只能由用户本人写，随时能撤，每次用都在账本里指名是哪一条授权。本方案把这个原则推广到所有确认卡。

## 3. 统一机制

### 3.1 三级阶梯

参考 openworker README「Governed by design」一节（https://github.com/andrewyng/openworker ）。它写了四层：硬底线、逐步放开的阶梯、带批准来源的审计记录、沙箱。它没有写规则怎么匹配、存在哪里、怎么撤销、连续拒绝几次熔断，下面这些是本方案自己的设计。

1. **这一次**：今天的卡，不变。
2. **常设规则**：新加的一级。用户在卡上点「以后同类都允许」，daemon 写一条窄规则。以后同一类操作不发卡，直接做，留记录，能撤销。
3. **设置里的开关**：已有的粗开关（免沙箱、连接改成「直接写」、信号源 `actForUser`）。不自动升级到这一级。同一个连接上已经有 3 条以上常设规则时，设置页里提示一句「可以把这个连接改成直接写」，用户自己决定。

### 3.2 规则长什么样

每条规则有一个种类（`kind`）和一组匹配条件（`match`）。种类是固定的枚举，只有下面 5 种。没有「全部允许」，也没有通配的程序名。

| 种类 | 来自哪张卡 | 匹配条件（全部相同才算同一类） | 卡上给用户选的范围 |
| --- | --- | --- | --- |
| `host_command` | E1 | 程序名，加上第一个不以 `-` 开头的参数（子命令），例如 `brew upgrade`、`launchctl list`、`git push`。工作目录在同一个根下（隔离 worktree、`lead-scratch` 或者卡上那个目录）。命令要能被筛查器完整读懂（3.4 节） | 「完全相同的命令」或「`<程序> <子命令>` 开头的命令」，缺省选后者 |
| `ticket_action_external` | E2 第一种 | 工单操作名（例如 `rework`），加上这一轮外部内容的来源种类（例如「GitHub 连接的结果」「频道 #x 里的消息」）。只匹配来源是规则里列出的那些 | 「这张工单」或「所有工单」，缺省「这张工单」 |
| `timer_request` | E6 | 来源频道，发信人（存内部编号，界面显示名字），定时器种类（`follow_up`、`create_reminder` 等），对外范围（不对外 / 私信 / 频道），代价档位不高于这张卡的档位 | 「这个人」或「这个频道里的人」，缺省「这个人」 |
| `connection_write` | E7 | 连接，加上工具名 | 只有一种 |
| `signal_write` | E8 | 信号源，连接，工具名 | 只有一种 |

匹配不看自然语言，全部是结构化字段的相等比较。理由：用户的规则是理解自然语言一律交给模型，而这里比的是程序名、工具名、编号，不需要理解。

### 3.3 为什么这样定粒度

- `host_command` 按「程序 + 子命令」：账本里 35 张 `run_on_host` 卡大多是同一类命令重复出现。只按程序名放太宽（`git` 包括 `git push --force`），按整条命令放又太窄（参数里的路径每次不同）。子命令能区分 `brew list` 和 `brew uninstall`。
- `ticket_action_external` 按「外部来源的种类」：外部的一轮拦工单操作，是为了防止别人写的话驱动 Fairy 关掉或返工工单。读了一次 PR 状态就不能返工，这种拦截是误伤。规则只说「读过 GitHub 连接结果的一轮里可以 `rework`」，频道里别人发的话仍然会拦下来。
- `timer_request` 带代价档位上限：同一个人以后要求一个代价更高的定时器（例如到点替你在频道里发消息），规则不覆盖，照样发卡。

### 3.4 在哪里判断

新模块 `packages/engine/src/standing-approvals/`，对外只有一个函数：

```
standingApprovalFor(db, kind, facts, turn) → { rule } | { floor: 原因 } | null
```

4 个发卡点在发卡之前调它：

1. `requestRuleChangeConfirmation` 之前（`turn-origin.ts:256` 的 `authorizationCardResult`）：`host_command`、`ticket_action_external`。
2. `storeTimerRequest` 之前（`timers.ts:321`）：`timer_request`。
3. `hub.requestWrite` 之前（`connection-tools.ts:214`）：`connection_write`、`signal_write`。

`ruleChangeRefusal`（`turn-origin.ts:156`，E3）不调它：外部内容改规则是底线。

函数内部的顺序是固定的：

1. 先查底线（第 4 节的清单，代码常量）。碰到底线就返回 `floor`，不再查规则。
2. 对 `host_command`，先跑筛查器（`screenHostCommand`，`screen.ts:159`）。命中 `floor` 级规则，或者命中「读不懂」的日志级规则（命令替换、`eval`、`xargs`、内联代码、heredoc、程序名来自变量等，`screen.ts:55-70`），就不匹配任何规则。读不懂的命令，筛查器不知道它实际会跑什么，按前缀匹配就不安全。
3. 再查规则：种类相同，没有撤销，没有暂停，`match` 的每个字段都相等。
4. 命中时，在同一个事务里给规则的使用次数加一，写一条 `standing_approval.used` 事件，然后按原来「用户点了确认」的路径执行。账本记 `authority: "standing"` 和规则编号，不记成用户本人做的。

`isLiveUserTurn` 为真的一轮（用户本人正在说话）照旧不受影响：那一轮本来就不发这些卡。

### 3.5 存在哪里，谁能写

- **存储**：新表 `standing_approvals`，由迁移建。字段：编号、种类、`match`（JSON，每种类一个 TypeBox schema，严格校验）、给人看的一句话、来自哪张卡、哪台设备确认的、创建时间、使用次数、最后使用时间、连续被否决次数、暂停时间、撤销时间和撤销人。不写 `config.json`，也不用 kv。理由：要按种类查、要计数、要能列出来撤销。
- **只经 daemon 写**：写入只有操作层的三个操作，页面路由和 Fairy 的工具调同一个函数（仓库 AGENTS.md「UI Actions」）：
  - `standing_approval.create`：权限 `user_direct`。它给 Fairy 权力，按规矩 Fairy 调用总是被拒绝。卡上的「以后同类都允许」按钮调它，参数只有卡的编号和范围选项，规则的内容从卡上存下的操作算出来，不从请求里读。所以 Fairy 改不了规则的内容。
  - `standing_approval.revoke`：权限 `lead_allowed`。撤销只收回权力，和免沙箱的 `disable` 一样，Fairy 也能撤（例如用户在对话里说「别再自动跑 brew 了」）。
  - `standing_approval.resume`：恢复被熔断暂停的规则，权限 `user_direct`。
- **创建时也查底线**：`create` 先调同一个底线判断，碰到底线的卡直接拒绝。按钮不显示只是界面上的保证，这一步才是真正的保证。

### 3.6 撤销

- 设置页新加一节「常设放行」：按种类分组列出每条规则，写明是什么、哪天哪台设备定的、用过几次、最后一次什么时候。每条有「撤销」按钮。被熔断暂停的规则显示「已暂停」，带「恢复」按钮。
- Fairy 动态里每条规则的记录（3.7 节）都有「撤销」按钮。
- 用户在对话里让 Fairy 撤，Fairy 调 `standing_approval.revoke`。
- 撤销不删行，只写撤销时间。账本里以前用这条规则做过的事，仍然能找到这条规则。

### 3.7 怎么告诉用户

- **定规则时**：卡变成「已允许，以后同类不再问你」，写出规则的那一句话。Fairy 动态里加一行，带「撤销」按钮。
- **每次用规则时**：不推送通知。Fairy 动态里同一条规则同一天合成一行，例如「按你的规则『`brew upgrade` 开头的命令』直接跑了 3 次」，可以展开看每一次，带「撤销」按钮。做法和 Fairy 自己调高预算后的撤销卡一样（`packages/engine/src/ui-actions/budget-raise.ts:1-5`）。
- **Fairy 自己知道**：工具结果里写「按用户的常设规则『…』直接做了，没有发卡」。用户问起时，Fairy 能说清是哪条规则。
- **每一次都有记录**：被执行的操作照原样写账本（`host_command.*`、`ui_action.performed` 等），多一个规则编号。

### 3.8 熔断：连续被否决时交还给用户

「被否决」指用户对规则放过去的事表示不该做。代码能认出 3 种：

1. 用户在 Fairy 动态那一行上点「这次不该做」（新按钮，和「撤销」并排）。
2. 用户取消了按规则设的定时器（`timer.cancel`，现在已经记成校准样本）。
3. 用户在同一种类、只差一个字段的卡上点了「不」。

熔断的两条规则：

- **单条规则**：连续 2 次被否决，这条规则暂停。之后同一类操作回到发卡。Fairy 动态里说明暂停的原因，带「恢复」和「撤销」。
- **全部规则**：24 小时内所有规则合计被否决 3 次，全部规则暂停，直到用户在设置页恢复。

这两个数字是建议值，等用户定（第 6 节）。暂停只能由用户恢复（`user_direct`），Fairy 不能。

### 3.9 外部消息叫醒的一轮能不能用规则

能用，这是这件事的主要价值。`timer_request`、`signal_write`、`ticket_action_external` 这三种卡只在外部的一轮里出现。用户定的规则不用在外部的一轮，就等于没定。

外部的话碰不到规则本身，原因有三：

- 规则只能由用户点卡来建（`user_direct`）。外部的话最多让 Fairy 发一张卡，建不了规则。
- 规则的内容从卡上存下的操作算出来，Fairy 和外部的话都改不了范围。
- 第 4 节的底线在查规则之前判断。外部的话要求改规则时，入口那一侧已经标出来了（例如 `timer-decision.ts:76-82` 的改规则标记），这时任何规则都不命中。

用户设的跟进到点、为它开的一轮（`timer:<编号>`），按外部的一轮处理，规则照样能用。

### 3.10 确认卡上的交互（文字说明，视觉稿放第二轮）

- 适用的卡：`rule_change` 卡里的 `run_on_host` 和工单操作，`TimerRequestCards`，连接写入卡（`confirm_write`），信号源写入卡。
- 按钮：在「确认这一次」「不」之外，加第三个按钮「以后同类都允许」。点下后在卡内展开一块固定位置的面板（不让对话列表跳动），写出规则的那一句话，有范围选项（3.2 节表里最后一列）时给一组单选，最后是「确认」。
- 碰到底线的卡不显示这个按钮。卡上加一行灰字「这一类每次都要问你」，说明原因。
- 卡点完以后的状态：「已允许，以后同类不再问你」。

第二轮按 `docs/design/README.md` 的规矩出改前改后的 HTML 视觉稿，放在 `docs/screenshots/621/`。

## 4. 永远不能升级的底线

每条都在 `standing-approvals/floors.ts` 的一个常量里。`standingApprovalFor` 和 `standing_approval.create` 都先查它（3.4、3.5 节）。卡上的按钮不显示只是界面上的保证，真正的保证在这两个函数里。

| # | 底线 | 怎么识别 | 现在在哪里 |
| --- | --- | --- | --- |
| F1 | 读凭证和密钥、写 plc 的账本和配置、用 plc CLI、Fairy 自报会花钱的命令 | 筛查器的 `floor` 级规则：`credentials`、`ledger-write`、`plc-cli`、`spends-money` | `screen.ts:42-48` |
| F2 | 筛查器读不懂的命令（命令替换、`eval`、`xargs`、内联代码、heredoc、程序名来自变量、超长命令等）不能按规则放；`sudo` 类提权、删除工作目录以外的东西也不能 | 筛查器的日志级规则：`privilege-escalation`、`delete-outside-roots` 和 `screen.ts:55-70` 那一组。它们仍然可以「确认这一次」，只是不能成为规则 | `screen.ts:49-70`（`privilege-escalation`、`delete-outside-roots` 在 `:53-54`） |
| F3 | 所有 `user_direct` 操作：设置、打开免沙箱、设备配对和作废、委托授权、模型登录、授权表、员工手册、频道连接，以及建规则和恢复规则本身 | 操作定义的 `permission`；规则的种类枚举里没有它们 | E11 列的位置 |
| F4 | 外部内容改规则：`changesRules` 的操作在带外部内容的一轮里 | `leadAuthorityFor` 先返回 `external_turn`；规则的种类枚举里没有「改规则」；`ruleChangeRefusal` 不查规则 | `ui-actions/authority.ts:50-52`、`turn-origin.ts:156` |
| F5 | 外部的一轮里替用户批准执行者、替用户回答指名问用户的决定、把用户排着的话插进这一轮 | 操作定义的 `externalTurnFloor` | `catalog.ts:243-244`、`:314-315`、`:1210` |
| F6 | 只能在用户本人这一轮做的工单操作：`widen_grant`、`confirm_criterion`、`unconfirm_criterion`、`open_delivery_file`。`set_budget` 不纳入规则，沿用工单 #562 的做法 | `USER_TURN_ONLY_TICKET_ACTIONS`，去掉 `set_budget` 后的 4 个 | `ticket-actions/authority.ts:34-35` |
| F7 | 进 Fairy 系统提示的设置（名字、性格、风格、外观、代回复风格）和花钱上限的设置 | `userTurnOnly` 的操作 | `reply-style.ts:40`、`auto-budget.ts:49` |
| F8 | 改 Fairy 的规则或能力：常设指令更放开的修改，装本地 MCP，装 skill | 规则的种类枚举里没有它们 | `standing-order-changes.ts:460-474`、`installs.ts:8-9` |
| F9 | 定时器的三条底线：对方在要求改规则；授权表对这条消息是「拒绝」或「跳过」；发信人是外部客户 | 决策模型的结果带这三种原因时，不查规则 | `timer-decision.ts:76-91` |
| F10 | 不能撤回的对外写入：连接工具声明自己会删除或覆盖时 | 读工具的 MCP 注解 `destructiveHint`。现在 hub 只用 `readOnly`（`hub.ts:1517`），实现时要把这个注解也读进来 | `hub.ts:1514-1517` |

测试怎么保证（实现时写，这一轮不写代码）：

1. 每条底线一个测试：测试里直接往表里插一条能覆盖它的规则，断言 `standingApprovalFor` 仍然返回 `floor`。
2. `standing_approval.create` 对每条底线的卡都拒绝。
3. Fairy 调 `standing_approval.create` 和 `resume` 总是拿到 `user_direct` 拒绝。
4. 外部的一轮里被标成「要求改规则」时，任何规则都不命中。

## 5. 分期

先做卡最多的两种，最后做界面。界面动手之前先出视觉稿。

1. **第 1 期**：建表和迁移；`create`、`revoke`、`resume` 三个操作；`standingApprovalFor` 和底线清单；接 `host_command` 和 `connection_write`；单条规则的熔断；第 4 节的测试。
2. **第 2 期**：接 `timer_request`、`signal_write`、`ticket_action_external`；全部规则的熔断。
3. **第 3 期**：视觉稿通过以后，做卡上的按钮、设置页的「常设放行」、Fairy 动态的合并行和「这次不该做」按钮。

每一期都要跑 `npm run test:core-invariants`，然后跑相关模块的测试。

## 6. 要用户定的事

1. **规则要不要自动过期？** 建议不过期，和免沙箱开关一样（用户 2026-11-10 去掉了时限）。用户可以随时撤销，熔断也会兜底。
2. **熔断的数字。** 建议单条规则连续 2 次被否决就暂停，全部规则 24 小时内合计 3 次就全部暂停。
3. **外部的一轮里的工单操作要不要放？** 建议只按「外部内容的来源」放，缺省只放这张工单（3.3 节）。不放的话，这一类继续每次发卡。账本里 30 天有 22 张这种卡。
4. **`run_on_host` 缺省的范围。** 建议缺省选「`<程序> <子命令>` 开头的命令」，用户可以改选「完全相同的命令」。
