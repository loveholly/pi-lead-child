// 清理每次执行自己的临时目录（core 的 run-temp.ts，工单 #809）。跟着工作区的清理扫描（sweepWorkspaces）一起跑，一小时一次。
//
// 执行结束后目录先留一段时间（RUN_TEMP_RETENTION_MS）：Lead 的 read_run_events 指到这里，排查一次失败的执行时要读它的
// 日志和后台命令的输出。还在跑、暂停着的执行的目录不删：暂停后恢复沿用同一个执行号和同一个目录。
// 账本里找不到的执行（例如测试或别的账本留下的）按目录的修改时间算，满保留期就删。
// 删除在子进程里做（core 的 removeTree），daemon 进程里不递归删除。
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { dataDir, removeTree, RUN_TEMP_NAME, runTempRoot } from "@pi-lead-child/core";
import type { Db } from "@pi-lead-child/store";
import { getRun } from "@pi-lead-child/store";

/** 执行结束后，它的临时目录留多久。 */
export const RUN_TEMP_RETENTION_MS = 24 * 60 * 60_000;

export interface RunTempSweepResult {
  removed: number;
  failed: Array<{ path: string; error: string }>;
}

function parseTime(value: string): number {
  return Date.parse(value.includes("T") ? value : `${value.replace(" ", "T")}Z`);
}

// 这个目录现在能不能删。
function expired(db: Db, itemId: number, runId: number, modifiedMs: number, now: number, retentionMs: number): boolean {
  const run = getRun(db, runId);
  if (run && run.item_id === itemId) {
    if (run.state === "starting" || run.state === "running" || run.state === "paused") return false;
    const ended = run.ended_at ? parseTime(run.ended_at) : Number.NaN;
    if (Number.isFinite(ended)) return now - ended >= retentionMs;
  }
  return now - modifiedMs >= retentionMs;
}

/** 删掉已经结束满保留期的执行的临时目录。上级目录不在时什么也不做。一个目录删不掉不影响别的，下次再试。 */
export async function sweepRunTempDirs(
  db: Db,
  now = new Date(),
  options: { root?: string; retentionMs?: number } = {},
): Promise<RunTempSweepResult> {
  const root = options.root ?? runTempRoot(dataDir());
  const retentionMs = options.retentionMs ?? RUN_TEMP_RETENTION_MS;
  const result: RunTempSweepResult = { removed: 0, failed: [] };
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return result;
  }
  for (const name of names) {
    const match = RUN_TEMP_NAME.exec(name);
    if (!match) continue;
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (!expired(db, Number(match[1]), Number(match[2]), stat.mtimeMs, now.getTime(), retentionMs)) continue;
      await removeTree(path, { kind: "run-temp-delete", label: name });
      result.removed += 1;
    } catch (error) {
      result.failed.push({ path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
