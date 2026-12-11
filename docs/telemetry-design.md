# 本机遥测设计：调用耗时和 token 落盘到数据目录

状态：方案，用户在 12-11 确认了第 10 节的 4 个决定。这一轮只有文档，没有改代码。

PLC 的行号按 master 97ab76d。pi 的行号按 npm 上 1.9.1 的包（`@earendil-works/<包名>@1.9.1` 的 `dist/` 下），因为 pi 在另一张单上升级到 1.9.1，本设计按升级以后的接口写。

## 1. 结论

- PLC 自己记 trace：每个 Lead 回合、每次执行（含核查员的执行）是一条 trace，模型调用和工具调用是它下面的 span。
- 数据写进数据目录下的 `telemetry/`，按天一个 JSONL 文件。每行是一条完整的 trace，格式是 OTLP/JSON，可以直接导进 Jaeger 或 Grafana Tempo。
- 采样按整条 trace 决定，缺省 10%。出错的和慢的 trace 一律保留。Lead 回合、执行者、核查员三类各有采样率，在设置页改。
- 只记数字和类别：模型、耗时、token、重试次数、错误类别、工具名、执行和工单编号。不记提示词、模型回复、工具参数和结果，也不记错误原文。
- 缺省保留 14 天或 500 MB，先到哪个就从最旧的文件删起。两个值都能改。
- 查询有两个入口，调同一个函数：`plc telemetry` 命令，和 Lead 的只读工具 `query_telemetry`。

核实时发现一点和任务说明的前提不一样：**pi 1.9.1 的 Lead 会话和 pi 执行者开箱都拿不到 pi-ai 的 `pi.ai.request` span**（第 2.2 节）。但会话事件里有同样的数据，所以 PLC 自己按 pi-ai 的字段名建 span，粒度仍然是每次模型调用。Claude Code 和 Codex 执行者不走 pi，只能记粗粒度的数据。

## 2. 各条路径能采到什么

### 2.1 pi-telemetry 只给接口

`@earendil-works/pi-telemetry` 定义 `TelemetryContext`、`TelemetrySpan`、no-op 和内存参考实现，不带 exporter。它的 README 写明：「no exporter, global current-span state, or dependency on a telemetry backend」，「Exporter buffering, flushing, sampling, backend IDs, and backend-specific context objects belong to the adapter」。所以落盘、采样、轮转都是 PLC 的事。

1.9.1 还带了 `TelemetryStore`（`findTraces`、`getTrace`）和 `@earendil-works/pi-telemetry/render` 的 `renderTrace()`。查询时可以用 `renderTrace()` 画调用树（第 7 节）。

### 2.2 pi-ai 的 span 只在 `Models` 上产出

pi-ai 1.9.1 只在 `Models.stream()`、`streamSimple()`、`streamDeferred()` 里调 `observeModelRequest()`，建 `pi.ai.request` span（`pi-ai/dist/models.js:465-496`）。README 的 Telemetry 一节写明：「Direct provider/API calls are not instrumented」。

pi 会话的模型调用不经过这里：

1. `createAgentSession` 给 Agent 装的 `streamFn` 调 `modelRuntime.streamSimple(model, context, requestOptions)`（`pi-coding-agent/dist/core/sdk.js:261-271`）。
2. coding-agent 的 `ModelRuntime.streamSimple` 取 `this.models.getProvider(...)`，直接调服务商的 `provider.streamSimple`，给 `lazyStream` 的观察者参数是 `undefined`（`pi-coding-agent/dist/core/model-runtime.js:512-537`）。所以就算 `options.telemetry` 有值，也没人建 span。
3. 调用方也没有地方传 span：`CreateAgentSessionOptions` 没有 telemetry 字段（`pi-coding-agent/dist/core/sdk.d.ts:10`），扩展拿到的 `ExtensionContext` 也没有（`pi-coding-agent/dist/core/extensions/types.d.ts:239`）。

在 Lead 进程里换掉 `session.agent.streamFunction` 改走 `Models` 可以拿到原生 span，但不推荐。pi 靠 `markRuntimeStreamFunction` 认出自己装的流函数，认不出时压缩摘要会先解析凭证再传进去，OAuth 登录的服务商会出错（`pi-coding-agent/dist/core/agent-session.js:50-57`、`301-304`，注释里的 #11520）。这个函数不从包的入口导出（`dist/index.d.ts` 里没有）。

### 2.3 会话事件里有同样的数据

pi 1.9.1 的会话事件里已经有一次模型调用需要的全部数字：

| 数据 | 来源 |
| --- | --- |
| 模型、服务商、API | 助手消息的 `model`、`provider`、`api`（`pi-ai/dist/types.d.ts:401-407`） |
| 开始时间和耗时 | 助手消息的 `timestamp`（请求开始）和 `durationMs`（单调时钟）（`types.d.ts:424-432`） |
| token 和成本 | 助手消息的 `usage`：input、output、cacheRead、cacheWrite、cost |
| 结束原因和错误 | `stopReason`、`errorMessage`（`types.d.ts:415-417`） |
| 重试 | 会话事件 `auto_retry_start`（attempt、delayMs、errorMessage）和 `auto_retry_end`（`pi-coding-agent/dist/core/agent-session.d.ts:82-92`） |
| 工具耗时 | `tool_execution_end` 的 `durationMs`、`isError`、`toolName`（`extensions/types.d.ts:901-911`） |
| 首个输出块 | 第一条 `message_update` 到达的时间（PLC 侧观察到的时间，不是 pi 量的） |

所以 PLC 写一个 span 构建器，吃会话事件，按 `AI_TELEMETRY_SCHEMA`（pi-ai 根入口导出）的名字和属性建 `pi.ai.request` span。以后 pi 给 `ModelRuntime` 加上原生 span，PLC 换成原生的，字段名不用变。

### 2.4 三条路径对比

结论：Lead 回合和 pi 执行者能记到每次模型调用；Claude Code 和 Codex 执行者只能记到整次执行和工具调用的到达时间。

| 数据 | Lead 回合 | pi 执行者、pi 核查员 | Claude Code 执行者 | Codex 执行者 |
| --- | --- | --- | --- | --- |
| 怎么拿到 | 进程内 `session.subscribe`（`apps/daemon/src/server.ts:4054`） | 子进程 `pi --mode rpc`（`packages/runtime/src/pi.ts:262-264`），pi 把每个会话事件写到 stdout（`pi-coding-agent/dist/modes/rpc/rpc-mode.js:240-241`），daemon 在 `pi-events.ts` 里读 | 子进程 `claude --output-format stream-json`（`packages/runtime/src/claude.ts:651`） | 子进程 `codex exec --json`（`packages/runtime/src/codex.ts:482`） |
| 每次模型调用一个 span | 有 | 有 | 没有 | 没有 |
| 每次调用的耗时 | 有，pi 量的 | 有，pi 量的 | 没有 | 没有 |
| 每次调用的 token | 有 | 有 | 有，但一次响应拆成几行、每行同一份 usage，要按响应去重（ADR 0001） | 没有，只有回合累计（`codex.ts:326`） |
| 重试次数 | 有 | 有（`auto_retry_*`；`agent_end.willRetry`，`pi-events.ts:137`） | 没有。PLC 现在只读 `system` 里的 `init`（`claude.ts:734-743`）。CLI 会不会发重试类的消息没有核实 | 没有 |
| 错误类别 | 有 | 有 | 只有整次执行的结果（`claude.ts:822` 以后的 `result`） | 只有整次执行的结果 |
| 工具耗时 | 有，pi 量的 | 有，pi 量的 | 只有 daemon 收到 `tool_use` 和 `tool_result` 的时间差 | 同 Claude Code |
| 整次执行的耗时和 token | 有 | 有 | 有：`result` 的 `duration_ms`、`duration_api_ms`、`num_turns`、`modelUsage`、`total_cost_usd`。PLC 现在只解析用量，耗时字段要新加 | 有 |
| HTTP 状态码 | 没有 | 没有 | 没有 | 没有 |

Lead 在会话外还有两处模型调用：判断模型（`packages/lead/src/smart-model.ts:304`）和分块压缩（`packages/lead/src/compaction-chunks.ts:340`）。它们是 PLC 自己的调用点，PLC 在调用点外面包一个 span。

HTTP 状态码只有扩展事件 `after_provider_response` 有（`extensions/types.d.ts:736`），RPC 输出里没有。第一版不记。以后需要时，可以在 PLC 给 pi 执行者加载的扩展里接这个事件。

用 daemon 收到事件的时间算出来的耗时，span 上标 `plc.timing = "observed"`。pi 自己量的标 `plc.timing = "measured"`。查询结果里两种分开显示。

## 3. 记录什么，不记什么

### 3.1 trace 的形状

```text
plc.lead.turn                    一个 Lead 回合（根）
├─ pi.ai.request                 一次模型调用
│  └─ event: plc.retry           一次重试
├─ plc.tool                      一次工具调用
└─ plc.model.call                会话外的调用（判断模型、分块压缩）

plc.run                          一次执行或核查（根）
├─ pi.ai.request                 只有 pi 执行者有
└─ plc.tool
```

一次执行被暂停、恢复时，同一个 Run 的每个进程是一条 trace，用 span link 连到上一条。Run 跨几个小时时，trace 不会一直挂在内存里（第 5.3 节）。

### 3.2 字段

所有 span 都有：`name`、`traceId`、`spanId`、`parentSpanId`、开始和结束时间、`status`（ok 或 error）。

| span | 属性 |
| --- | --- |
| `plc.lead.turn` | `plc.turn.origin`（user、external、system，按 `packages/lead/src/turn-origin.ts` 的回合来源），`plc.model` |
| `plc.run` | `plc.run.id`，`plc.ticket.id`，`plc.run.role`（executor 或 reviewer），`plc.runtime`（pi、claude、codex），`plc.model`，`plc.run.outcome`（completed、failed、stopped），`plc.error.code` |
| `pi.ai.request` | 和 `AI_TELEMETRY_SCHEMA` 一致：`provider`、`api`、`model`、`reasoning`、`stop`、`usage.input`、`usage.output`、`usage.cache_read`、`usage.cache_write`、`cost.total`、`response.id`（服务商的响应编号，不含内容，找服务商查问题时用）。PLC 再加：`plc.attempt`（第几次尝试，从 1 起），`plc.error.code`，`plc.timing` |
| `plc.tool` | `plc.tool.name`，`plc.tool.is_error`，`plc.timing` |
| `plc.model.call` | `plc.purpose`（judge、compaction），以及和 `pi.ai.request` 一样的模型和 token 属性 |
| 事件 `plc.retry` | `plc.attempt`，`plc.retry.delay_ms`，`plc.error.code` |
| 事件 `pi.ai.first_chunk` | 无属性，时间是首个输出块到达的时间 |

`plc.error.code` 是一个类别，不是原文。模型错误用已有的分类 `classifyLeadModelError`（`packages/protocol/src/lead-failure.ts:68`），取值是 `network`、`unavailable`、`busy`、`auth`、`config`、`context`、`unknown`。执行失败用执行器已有的错误码（`packages/runtime/src/typed-failure.ts`）。

每个文件行的 resource 属性：`service.name = "plc-daemon"`，`service.version`，`plc.telemetry.schema = 1`，`plc.sample.reason`（head、error、slow），`plc.sample.rate`（做决定时的采样率）。

### 3.3 不记的内容

- 提示词、系统提示词、模型回复、思考内容。
- 工具参数、工具结果、文件内容、命令文本、路径。
- 错误原文。pi-ai 的 span 本来会带最多 500 字的服务商错误文本，PLC 不写它，只写 `plc.error.code`。
- 工单标题、工单正文、会话消息、外部渠道的消息、人名。
- 请求头、API key、token 和其他凭证。

工单和执行只记编号。工具只记名字。MCP 工具的名字里带连接名，这是用户自己配的名字，照记。

## 4. 存储

### 4.1 位置

`dataDir()` 下的 `telemetry/`（`packages/core/src/config.ts:100`）。缺省是 `~/Library/Application Support/Bytezard Lead/telemetry/`，设了 `PLC_DATA_DIR` 时跟着它走。目录权限 0700，文件 0600，和数据目录其他文件一样只给本机这个用户。

### 4.2 文件格式

- 文件名：`spans-YYYY-MM-DD.jsonl`，日期是 trace 结束时的本地日期，按用户这台机器当时的时区算，所以每天在本地零点换新文件。文件里的时间戳照 OTLP 的规则写 UTC 纳秒，不受时区影响。一天的文件超过 64 MB 时，接着写 `spans-YYYY-MM-DD.1.jsonl`、`.2.jsonl`。
- 一行是一条完整的 trace，内容是一个 OTLP `ExportTraceServiceRequest` 的 JSON 编码（OTLP/HTTP JSON 的请求体）。
- 每行可以原样 POST 到 Jaeger 或 Tempo 的 `/v1/traces`，不用转换。导入脚本只是逐行发送。

OTLP JSON 的规则照标准：`traceId` 是 32 位十六进制，`spanId` 是 16 位；时间是纳秒的十进制字符串；属性是 `{key, value: {stringValue | intValue | doubleValue | boolValue}}`；`status.code` 1 是 ok，2 是 error，不写 `status.message`。

一行的例子（为了好读，这里排成多行）：

```json
{"resourceSpans":[{
  "resource":{"attributes":[
    {"key":"service.name","value":{"stringValue":"plc-daemon"}},
    {"key":"plc.telemetry.schema","value":{"intValue":"1"}},
    {"key":"plc.sample.reason","value":{"stringValue":"slow"}},
    {"key":"plc.sample.rate","value":{"doubleValue":0.1}}]},
  "scopeSpans":[{"scope":{"name":"plc"},"spans":[
    {"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"plc.run",
     "startTimeUnixNano":"1765440000000000000","endTimeUnixNano":"1765440900000000000",
     "attributes":[{"key":"plc.run.id","value":{"intValue":"812"}},
                   {"key":"plc.ticket.id","value":{"intValue":"123"}},
                   {"key":"plc.run.role","value":{"stringValue":"executor"}},
                   {"key":"plc.runtime","value":{"stringValue":"pi"}}],
     "status":{"code":1}},
    {"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b175","parentSpanId":"eee19b7ec3c1b174",
     "name":"pi.ai.request",
     "startTimeUnixNano":"1765440010000000000","endTimeUnixNano":"1765440095000000000",
     "attributes":[{"key":"provider","value":{"stringValue":"anthropic"}},
                   {"key":"model","value":{"stringValue":"claude-sonnet-x"}},
                   {"key":"usage.input","value":{"intValue":"1200"}},
                   {"key":"usage.output","value":{"intValue":"850"}},
                   {"key":"usage.cache_read","value":{"intValue":"48000"}},
                   {"key":"plc.attempt","value":{"intValue":"2"}},
                   {"key":"plc.timing","value":{"stringValue":"measured"}}],
     "events":[{"name":"plc.retry","timeUnixNano":"1765440012000000000",
                "attributes":[{"key":"plc.error.code","value":{"stringValue":"busy"}}]}],
     "status":{"code":1}}]}]}]}
```

### 4.3 写入

- daemon 里只有一个写入者。trace 结束、采样决定保留以后，把整行追加到当天的文件。
- 写盘失败不影响执行和 Lead 回合。失败只记一个计数，`plc telemetry status` 显示它。
- 进程退出时，内存里还没结束的 trace 按「未完成」写出（根 span 标 `plc.partial = true`），只写已经采样保留的和已经出错的。

## 5. 采样

### 5.1 规则

1. 根 span 开始时做头部决定：用 traceId 的哈希和这一类的采样率比，决定「采样」或「不采样」。一条 trace 只决定一次，子 span 跟着根走。
2. 不管头部决定是什么，trace 结束前都先放在内存里。内存里只有数字和类别，一条 trace 通常几 KB。
3. 根 span 结束时，满足任何一条就写盘：
   - 头部决定是「采样」：`plc.sample.reason = head`。
   - trace 里有错误：`plc.sample.reason = error`。
   - trace 里有慢的部分：`plc.sample.reason = slow`。
4. 都不满足时丢掉。

这里的「错误」是下面任何一种：

- 模型调用 `stop = error`。
- 工具调用出错（`tool_execution_end.isError`，或 Claude Code、Codex 的工具结果标了出错）。
- 执行失败。
- Lead 回合失败。

工具出错很常见（例如 grep 没找到），所以被保留的 trace 会比 10% 多不少。磁盘占用仍然受第 6 节的总量上限管。

「慢」按下面的阈值判断，任何一个超了就算。一次执行超过 30 分钟、单次模型调用超过 60 秒，是用户确认过的：

| 对象 | 缺省阈值 |
| --- | --- |
| 一次模型调用 | 60 秒 |
| 一次工具调用 | 120 秒 |
| 一个 Lead 回合 | 120 秒 |
| 一次执行 | 30 分钟 |

### 5.2 采样率

| 类别 | 根 span | 缺省 |
| --- | --- | --- |
| Lead 回合 | `plc.lead.turn` | 10% |
| 执行者 | `plc.run`，role = executor | 10% |
| 核查员 | `plc.run`，role = reviewer | 10% |

采样率是 0 到 100% 的整数百分比。0 表示只留出错的和慢的。总开关关掉时什么都不记，内存里也不留。

执行的数量少（一天几十次），想看全部时把执行者和核查员设成 100%。

### 5.3 内存上限

- 一条 trace 最多 2,000 个 span。超过以后不再加 span，只在根 span 上累计 `plc.dropped_spans`。
- 一条 trace 在内存里最多 2 小时。到时按「未完成」处理：先做采样决定，留下的写出一行，标 `plc.partial = true`；然后在同一个 Run 里开一条新 trace，用 span link 连到前一条。
- 内存里同时最多 200 条没结束的 trace。超过时，最早开始、且头部决定是「不采样」的那条先丢。

## 6. 容量和轮转

- 缺省保留 14 天，总量 500 MB，先到哪个就按哪个删。
- 删的单位是整个文件，从最旧的删起。当天正在写的文件不删。
- 「14 天」按文件名里的本地日期算。
- daemon 启动时检查一次，以后每小时一次，换新文件时再检查一次。
- 可配的范围：保留天数 1 到 90 天，总量 50 MB 到 5,000 MB。

## 7. 查询

### 7.1 一个函数，两个入口

查询按 AGENTS.md 的「UI Actions」规则做：daemon 里一个查询函数，CLI 走 HTTP 路由调它，Lead 走只读工具调它。

- 函数只读 `telemetry/` 下的 JSONL 文件。先按文件名里的日期挑文件，再逐行读，按条件过滤。文件名是本地日期，时区可能变过，所以挑文件时前后各多挑一天，再按 span 里的 UTC 时间戳精确过滤。
- 缺省只看最近 7 天。每次最多返回 50 行。
- 结果里写明当前的采样率，并说明没被采样的 trace 不在里面。

工单的 token 总数和成本仍然以账本为准（`items.total_tokens`，ADR 0001）。遥测是采样过的诊断数据，不是账本。

### 7.2 `plc telemetry` 命令

`plc` 是 daemon 的纯客户端，所以下面的命令都调 daemon 的 HTTP 路由。

```text
plc telemetry slowest [--run <id>] [--ticket <id>] [--since 24h] [--kind model|tool] [--limit 10] [--json]
plc telemetry tokens  [--run <id>] [--ticket <id>] [--since 24h] [--limit 10] [--json]
plc telemetry trace <traceId>
plc telemetry status
```

- `slowest`：最慢的模型调用（或工具调用）。每行写：耗时、模型或工具名、所属的 Lead 回合或执行、工单号、`plc.timing`。
- `tokens`：最费 token 的回合。Lead 回合按回合加总；执行按执行里的每一轮模型调用加总（pi 执行者），Claude Code 和 Codex 按整次执行。每行写：input、output、缓存读、缓存写、成本。
- `trace`：用 `@earendil-works/pi-telemetry/render` 的 `renderTrace()` 画一条 trace 的调用树。
- `status`：总开关、三个采样率、慢阈值、保留设置、现在占多少 MB、有几天的文件、写盘失败的次数。

### 7.3 Lead 的只读工具

工具名 `query_telemetry`。参数：`query`（slowest、tokens、trace、status 之一），`run_id`，`ticket_id`，`since`，`kind`，`limit`（最多 50）。返回的内容和命令一样。

- 权限 `lead_allowed`，`changesRules: false`。
- 在 `packages/lead/src/turn-origin.ts` 里声明它的输出不是外部内容：数据都是 PLC 自己记的数字和类别。

## 8. 设置入口

### 8.1 设置的内容

存成 `kv` 表里的一行 `telemetry.settings`，做法和 `lead.wake-pace` 一样（`packages/store/src/wake-pace.ts`）。

```json
{
  "enabled": true,
  "sampleRate": { "leadTurn": 10, "executorRun": 10, "reviewerRun": 10 },
  "slowMs": { "modelCall": 60000, "toolCall": 120000, "leadTurn": 120000, "run": 1800000 },
  "retention": { "days": 14, "maxTotalMb": 500 }
}
```

改了以后马上生效：新开始的 trace 用新的采样率，下一次检查按新的保留设置删。

### 8.2 设置页和操作

- 设置页加一节「诊断」，放总开关、三个采样率、四个慢阈值、两个保留值，以及 `status` 里的占用和天数。界面文字放进 `*.messages.ts`，中英两份（`docs/i18n.md`）；样式按 `docs/design/` 的规则。
- 操作 `telemetry_settings.set`：页面路由和 Lead 的 `perform_action` 调同一个定义。它是设置页的选项，所以 `changesRules: true`：Lead 在自己的回合里可以改，读过外部内容的回合里被拒，返回确认卡。
- 操作 `telemetry_settings.summary`：只读，给设置页和 `plc telemetry status` 用。

## 9. 实现步骤

用户确认以后按下面的顺序做，每步自带测试：

1. 写入器、采样、轮转和设置的存储。用假时钟和临时目录测：采样决定、错误和慢的 trace 一律保留、按天和按总量删文件、OTLP JSON 的格式。
2. Lead 回合：从 `session.subscribe` 建 span，包住判断模型和分块压缩的调用点。
3. pi 执行者和 pi 核查员：从 `pi-events.ts` 收到的 RPC 事件建 span，和第 2 步用同一个构建器。
4. Claude Code 和 Codex 执行者：整次执行的 span，工具 span 标 `observed`；解析 Claude `result` 的耗时字段。
5. 查询函数、HTTP 路由、`plc telemetry` 命令、`query_telemetry` 工具。
6. 设置页的「诊断」一节和 `telemetry_settings` 操作。

前三步依赖 pi 升级到 1.9.1。第 4 到 6 步不依赖。

## 10. 已确认的决定

用户在 12-11 确认了下面 4 点，上面各节已经按它们写：

1. 工具调用出错算错误，所在的 trace 一律保留（第 5.1 节）。
2. 慢阈值：一次执行超过 30 分钟算慢，单次模型调用超过 60 秒也算慢（第 5.1 节）。工具调用 120 秒、Lead 回合 120 秒的阈值保持建议值。
3. 文件按本地日期分，按用户这台机器的时区，不按 UTC（第 4.2、6、7.1 节）。
4. 记录服务商的 `response.id`（第 3.2 节）。
