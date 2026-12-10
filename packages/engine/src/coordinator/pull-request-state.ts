// 工单分支的 PR 在 GitHub 上是不是已经合并了（#603）。
//
// squash 合并在 master 上生成一个新提交，分支自己的提交不在 master 的历史里。分支的内容比对（contentMergedInto）
// 在 master 后来又改过同一批文件时也认不出来。这时看系统给这条分支开的 PR：PR 已经合并，并且 PR 合并时的 head
// 就是本地分支现在的提交（或者本地分支是它的祖先），分支上就没有没合进去的东西。
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Db } from "@pi-lead-child/store";

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 30_000;
// 只认系统自己记下的 GitHub PR 地址。地址作为参数传给 gh，不经过 shell。
const PULL_REQUEST_URL = /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d{1,9}$/;

export interface PullRequestState {
  merged: boolean;
  /** PR 已经关闭、没有合并（#637）。拒绝释放时据此提示「放弃改动」：内容常常已经由后来的提交重做。读不到时按 false。 */
  closed?: boolean;
  /** PR 现在（合并以后就是合并时）的 head 提交。读不到时是 null。 */
  headSha: string | null;
}

/** 读一个 PR 的状态。读不到（没装 gh、没网、地址不对）时返回 null：按「没合并」处理。 */
export type PullRequestStateReader = (url: string, cwd: string) => Promise<PullRequestState | null>;

export const readPullRequestStateWithGh: PullRequestStateReader = async (url, cwd) => {
  if (!PULL_REQUEST_URL.test(url)) return null;
  try {
    const { stdout } = await execFileAsync("gh", ["pr", "view", url, "--json", "state,headRefOid"], {
      cwd, encoding: "utf8", timeout: GH_TIMEOUT_MS,
    });
    const parsed = JSON.parse(stdout) as { state?: unknown; headRefOid?: unknown };
    return {
      merged: parsed.state === "MERGED",
      closed: parsed.state === "CLOSED",
      headSha: typeof parsed.headRefOid === "string" && /^[0-9a-f]{40}$/.test(parsed.headRefOid) ? parsed.headRefOid : null,
    };
  } catch {
    return null;
  }
};

/** 系统给这个工作区记下的 PR 地址（开 PR 时写的 workspace_pr_opened）。没有时是 null。 */
export function workspacePullRequestUrl(db: Db, itemId: number, workspaceId: number): string | null {
  const row = db.prepare(
    `SELECT json_extract(payload, '$.url') AS url FROM activities
     WHERE item_id=? AND kind='decision' AND json_valid(payload)
       AND json_extract(payload, '$.decision')='workspace_pr_opened'
       AND json_extract(payload, '$.workspaceId')=?
     ORDER BY id DESC LIMIT 1`,
  ).get(itemId, workspaceId) as { url: string | null } | undefined;
  return typeof row?.url === "string" && row.url ? row.url : null;
}
