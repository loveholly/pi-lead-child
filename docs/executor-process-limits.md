# 执行者进程的 CPU 上限和收尾

执行者起的每个进程有 CPU 时间上限；一次执行结束时，系统结束它起的所有进程。这两件事都由启动垫片里的进程看守做，所有执行器（Claude Code、pi、Codex，以及以后接入的）都经过启动垫片，所以都适用。

代码：`packages/runtime/src/launcher-warden.mjs`（看守），`packages/runtime/src/launcher-shim.mjs`（垫片接入），`packages/engine/src/children/ended-processes.ts`（事件和提示）。

## 配置

| 环境变量 | 缺省 | 含义 |
|---|---|---|
| `PLC_EXECUTOR_CPU_LIMIT_SECONDS` | `300` | 单个进程最多用多少秒 CPU。`0` 或 `off` 关掉上限；收尾照常。值不对时用缺省值。 |

daemon 启动时读它（`packages/core/src/config.ts` 的 `executorCpuLimitSeconds`），改了要重启 daemon。

## CPU 上限

- 看守每 2 秒用 `ps -A` 看一次进程表，按进程计 CPU（用户态加内核态）。
- 执行器 CLI 本身不计。它起的每个进程都计：前台命令、后台命令、MCP 服务器，以及它们的子孙。
- 进程超过上限时，看守发 SIGXCPU。这和内核的 `RLIMIT_CPU` 是同一个信号：命令的退出码是 152，bash 打印 `Cputime limit exceeded`。宽限期（最多 2 秒）后还活着，再发 SIGKILL。
- 等待型的长命令（测试、网络、`sleep`）几乎不用 CPU，不受影响。
- 执行者的提示里有「Process limits」一节，写明上限和退出码 152 的意思。实测 Claude Code 的工具结果只显示 `Exit code 152`，pi 显示 `Command exited with code 152`，都不说原因，所以要靠这一节让执行者知道是撞了 CPU 上限。

## 为什么不用 `ulimit -t`

实测（2026-12-14，Claude Code 2.1.340、pi 1.9.1，用本机的假模型服务让 CLI 跑 Bash 工具，CLI 在 `ulimit -t 40` 下启动）：

| 情况 | Claude Code | pi |
|---|---|---|
| 前台命令里的 `ulimit -t` | 40 | 40 |
| 后台命令（Claude Code 的 `run_in_background`） | 40 | 不适用 |
| 脱离父 shell 的后台命令 `(sh -c '…' &)` | 40 | 40 |
| 命令被 SIGXCPU 杀掉时工具结果里的文字 | `Exit code 152` | `Command exited with code 152` |
| CLI 本身的 CPU | 10 次工具调用约 6.2 秒（用户 2.18 秒，内核 4.05 秒） | 3 次工具调用约 2.5 秒 |

两家 CLI 起的命令都继承 `RLIMIT_CPU`。但上限也落在 CLI 本身上：CLI 是长时间运行的进程，长的执行（几百次工具调用，上下文更大）会累计超过 300 秒，内核会把 CLI 杀掉。macOS 没有 `prlimit`，不能只给 CLI 的子进程设上限；每家 CLI 起 shell 的方式也不一样，在 shell 里设上限要按执行器分别处理。所以看守在 CLI 外面按进程计 CPU。

## 收尾

CLI 退出以后（正常结束、失败、停止、取消都一样），垫片先结束这次执行留下的进程（SIGTERM，宽限期后 SIGKILL，最多扫 4 轮），再写退出记录。

看守这样认出这次执行的进程：

1. CLI 和它的子孙，按父进程追。
2. 进程组。CLI 自己领一个进程组。`nohup`、`cmd &`、`(cmd &)` 不换进程组，父进程退出后它们被收养，仍在这个组里。看守记下每个认出的进程所在的组，所以新开了组的命令（例如 CLI 为每个命令起的 detached shell），它的后台子进程也认得出。组里没有进程以后，看守忘掉这个组号，防止组号被别的进程重新用。
3. 认出过的进程，按 pid 加启动时间记住。`setsid` 换了会话和组的进程，只要看守在它和父进程断开之前看到过一次（2 秒一次），以后也认得。
4. 环境变量标记 `PLC_LAUNCH_TAG`：垫片给 CLI 的环境加一个随机值，子孙进程默认继承。Linux 从 `/proc/<pid>/environ` 读。macOS 先拿 CLI 自己试一次 `ps -E`，读不到别的进程的环境时，不用这一层。宿主机实测：macOS 上 `/bin/sh`、node 这类签名程序的环境读不到。
5. 工作目录：被收养（父进程是 1）的进程，如果属于同一个用户、在这次执行开始以后启动、工作目录在这次执行的工作目录里，就算这次执行的；它的子孙按父进程认出。macOS 用 `lsof` 读工作目录，Linux 读 `/proc/<pid>/cwd`。为了不误杀，下面两种情况不用这一条，只在垫片日志里记一行：
   - 工作目录太宽：`/`、主目录或主目录的上级。
   - 另一个还在跑的执行（别的垫片起的 CLI）的工作目录和这次的重叠。工作目录太宽的执行不算重叠，因为它自己不用这一条。

为什么需要第 5 条（宿主机实测，2026-12-14）：真实 Claude Code 和 pi 下，执行结束后 `(cmd &)`、`nohup … &` 和 setsid 脱离的后台循环都留了下来。两家 CLI 每个命令起一个自己领进程组的 shell。`(cmd &)` 里这个 shell 几毫秒就退出，看守轮询时看不到它，也就不知道它的进程组；setsid 脱离的进程连进程组都换了；macOS 又读不到它们的环境。这些进程的工作目录仍是这次执行的工作目录。

不会被结束的进程：pid 1、垫片自己、daemon，以及垫片和 daemon 所在的进程组。别的执行由它们自己的垫片看守，各自的 CLI 树、进程组和标记都不同。

已知的缺口：在 macOS 上，看守在下面几种情况下认不出脱离的进程，它会留下来：
- 命令 `cd` 到这次执行的工作目录以外，再脱离。
- 另一个执行在重叠的工作目录里同时运行。
- 这次执行的工作目录太宽。

Linux 上这些进程带着环境变量标记，仍然认得出。

`ps` 不能用时（例如在沙箱里），看守不轮询，CPU 上限不生效；收尾时退回到给 CLI 的进程组发信号。

## 记录

被上限杀掉和收尾时结束的进程写在退出记录（`exit.json`）的 `processes` 里：pid、命令行的前 200 个字符、CPU 秒数、原因（`cpu_limit` 或 `run_ended`）、信号。最多记 100 条，超出的只计数。

进程退出以后，内核把每一条记成这次执行的一个 `runtime.stderr` 事件，例如：

```
[plc] CPU limit: stopped pid 4242 with SIGXCPU after 300.4 s of CPU: grep -a -o …
[plc] run ended: stopped leftover pid 4243 with SIGTERM (0.2 s of CPU): sh -c while :; do sleep 1; done
```

垫片的日志 `shim.log` 里也有同样的内容（前缀 `warden:`）。

## 宿主机实测（2026-12-14，提交 e21e1b8）

用真实的 Claude Code 和 pi，经启动垫片运行，CPU 上限设成 3 秒。模型是本机的假服务，它按顺序让 CLI 跑这些命令：一个死循环、`sleep 6`、三个后台循环（`(cmd &)`、`nohup … &` 或 Claude Code 的 `run_in_background`、setsid 后父进程马上退出的守护进程化循环）。

| 检查 | Claude Code | pi |
|---|---|---|
| 死循环被 SIGXCPU 结束 | 是，3.1 秒 CPU | 是，3 秒 CPU |
| 工具结果里执行者看到的报错 | `Exit code 152` | `Command exited with code 152` |
| `sleep 6` 正常结束 | 是 | 是 |
| CLI 本身没有被上限结束 | 是（停止前一直在跑） | 是（自己退出，退出码 0） |
| 执行结束后留下的测试进程 | 没有 | 没有 |
| 收尾时结束并记录的进程 | 2 个循环和它们的 `sleep` | 3 个循环和它们的 `sleep` |

Claude Code 在 `-p` 模式下，只要还有 `run_in_background` 的任务就不会自己退出，所以脚本像 daemon 一样，在这一轮的结果出来后给它发 SIGTERM。那个 `run_in_background` 的循环是 Claude Code 自己结束的，其余两个由看守结束。

同一次运行里，相关的回归测试（`packages/runtime/test/launcher.test.ts`、`launcher-warden.test.ts`，`packages/engine/test/ended-processes.test.ts`、`launcher-runtime.test.ts`）49 条全部通过。
