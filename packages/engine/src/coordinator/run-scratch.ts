// 执行者和核查员在 worktree 之外的临时目录（工单 #652）。
//
// 以前子 agent 没有约定好的临时目录，就把实验日志、PR 描述草稿、核查截图写进 worktree 根目录的 .scratch/
// （核查员的提示甚至就这样教它）。在一个没有忽略 .scratch/ 的仓库里，这些文件是未跟踪的新文件：
//   · 核查前后的工作区指纹不一样，通过的核查结论被记成 review_workspace_drift、不入账；
//   · 交付后开 PR 时，分支上「还有没提交的文件」，被拦住。
// 现在每个执行者和核查员都有一个系统临时目录下的目录，提示里写明临时产物放在那里。系统临时目录在各个 runtime 的
// 沙箱里都能写（core 的 sandboxTempDirs；Codex 的 workspace-write 也放行 $TMPDIR）。
//   · 执行者：一张工单一个目录，返工时上一轮的草稿还在。
//   · 核查员：一次核查一个目录，attach_review_evidence 也从这里取截图。
// 目录在系统临时目录里，由系统按它自己的规则清理；这里不删。
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ScratchRole = "executor" | "reviewer";

/** 换掉系统临时目录的环境变量。测试（vitest.setup.ts）把它指到每个测试文件自己的临时目录。 */
export const SCRATCH_BASE_ENV = "PLC_SCRATCH_BASE";

/** 临时目录的上级：系统临时目录（或 PLC_SCRATCH_BASE）下的 plc-scratch。调用方可以传别的 base。 */
export function scratchRoot(base?: string): string {
  return join(base ?? (process.env[SCRATCH_BASE_ENV] || tmpdir()), "plc-scratch");
}

/** 一个执行者或一次核查的临时目录（不建目录）。 */
export function runScratchDir(input: { itemId: number; runId: number; role: ScratchRole }, base?: string): string {
  const ticket = join(scratchRoot(base), `ticket-${input.itemId}`);
  return input.role === "reviewer" ? join(ticket, `review-${input.runId}`) : join(ticket, "executor");
}

/** 建好临时目录并返回它。建不了时返回 null：提示里就不写这个目录，Run 照常启动。 */
export function ensureRunScratchDir(input: { itemId: number; runId: number; role: ScratchRole }, base?: string): string | null {
  const dir = runScratchDir(input, base);
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/** 提示里的「临时目录」一节。 */
export function scratchPromptSection(dir: string, role: ScratchRole): string {
  const lines = [
    "## Scratch directory",
    `Your scratch directory is ${dir}. It is outside the workspace.`,
    "Put every temporary file there: experiment logs, command output, notes, drafts (for example a pull request description), "
      + "screenshots. Do not create temporary files in the workspace, also not in a .scratch/ directory there: "
      + "a file that git does not ignore is an uncommitted change.",
  ];
  if (role === "reviewer") {
    lines.push(
      "You review without changing the workspace. An uncommitted file that you leave there also blocks the pull request later. "
        + "Save review screenshots in the scratch directory and attach them from there with attach_review_evidence.",
    );
  } else {
    lines.push(
      "Files in the scratch directory are not committed and not merged; commit the real work in the workspace. "
        + "Attach the screenshots that the user needs to see with add_ticket_attachments.",
    );
  }
  return lines.join("\n");
}
