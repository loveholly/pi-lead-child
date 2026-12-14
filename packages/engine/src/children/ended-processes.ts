// 执行者起的进程的 CPU 上限和收尾（工单 #696）。看守在启动垫片里（runtime 的 launcher-warden.mjs），对所有执行器都一样。
// 这里是内核一侧的两件事：
// - 提示里的「进程限制」一节：执行者知道命令撞了 CPU 上限时是什么样（退出码 152），好换做法。
//   实测 Claude Code 的工具结果只显示「Exit code 152」，pi 显示「Command exited with code 152」，都不说原因。
// - 进程退出以后，把看守结束的进程记成这次执行的事件（runtime.stderr，命令前 200 个字符和 CPU 用时）。
import { redactAndCap } from "@pi-lead-child/protocol";
import type { RuntimeProcess } from "@pi-lead-child/runtime";

/** 提示里的「进程限制」一节。上限关掉时只说收尾。 */
export function processLimitsPromptSection(cpuLimitSeconds: number | null): string {
  const lines = ["## Process limits"];
  if (cpuLimitSeconds !== null) {
    lines.push(
      `Each process that you start may use at most ${cpuLimitSeconds} seconds of CPU time. `
        + "The system stops a process over the limit with SIGXCPU: the command exits with code 152, "
        + "and bash prints \"Cputime limit exceeded\". Waiting does not count: tests, network calls and sleep use little CPU.",
      "If a command exits with code 152, it hit the CPU limit. Do not run it again unchanged: make the work smaller "
        + "or use a cheaper method (for example, do not run a backtracking regular expression over a large binary file).",
    );
  }
  lines.push(
    "When this run ends, the system stops every process that the run started, also background processes. "
      + "Do not leave a server or a watcher running for later.",
  );
  return lines.join("\n");
}

/** 看守结束的进程，每个一行，写进这次执行的事件。没有时返回空数组。 */
export function endedProcessEventTexts(proc: RuntimeProcess | undefined): string[] {
  const records = proc?.endedProcesses ?? [];
  const texts = records.map((record) => {
    const command = redactAndCap(record.command, 200).text;
    return record.reason === "cpu_limit"
      ? `[plc] CPU limit: stopped pid ${record.pid} with ${record.signal} after ${record.cpuSeconds} s of CPU: ${command}\n`
      : `[plc] run ended: stopped leftover pid ${record.pid} with ${record.signal} (${record.cpuSeconds} s of CPU): ${command}\n`;
  });
  const omitted = proc?.endedProcessesOmitted ?? 0;
  if (omitted > 0) texts.push(`[plc] ${omitted} more processes were stopped; they are not listed.\n`);
  return texts;
}
