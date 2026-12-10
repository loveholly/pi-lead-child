// 工作区的释放和清理。页面（POST /v1/workspaces/:id/release|cleanup）、Lead（release_workspace、cleanup_workspace、
// perform_action）都经过操作层的 workspace 目标（ui-actions/catalog.ts）走到 performWorkspaceAction；「现在能不能做」是
// workspaceActionBlockerNow，工单详情的按钮（controlForItem 的 availableActions）读它的同步部分 workspaceActionBlocker
// （ui-action-parity plan.md P04）。
import type { Db } from "@pi-lead-child/store";
import { addActivity } from "@pi-lead-child/store";
import { getItem } from "@pi-lead-child/store";
import type { Workspace } from "@pi-lead-child/core";
import { getWorkspace, listWorkspaces, resolveWorkspace } from "@pi-lead-child/store";
import { BY_USER, behalfCursor, behalfFields, type ActionAttribution } from "../ticket-actions/attribution.js";
import {
  cleanupWorkspace, displayPath, releaseWorkspace, settleIsolatedWorktree, SETTLEABLE_WORKTREE_STATES, unmergedWorktreeText, worktreeSettlement,
} from "./workspace.js";
import { readPullRequestStateWithGh, type PullRequestStateReader } from "./pull-request-state.js";

export type WorkspaceActionId = "release" | "cleanup";

// 工单详情读的工作区一栏。释放、清理本身只经过操作层（以前这里还有一个 execute，带着自己的一套规则，已经删掉）。
export interface WorkspaceActionService {
  controlForItem(itemId: number): WorkspaceControl | null;
}

export interface WorkspaceActionResult {
  action: WorkspaceActionId;
  itemId: number;
  status: "released" | "pending_integration" | "already_released" | "cleaned" | "already_cleaned";
  workspace: Workspace;
}

export interface WorkspaceControl {
  id: number;
  ownerTicketId: number;
  mode: Workspace["mode"];
  kind: Workspace["kind"];
  state: Workspace["state"];
  mergeStatus: Workspace["merge_status"];
  retainedUntil: string | null;
  inherited: boolean;
  availableActions: WorkspaceActionId[];
}

const RELEASABLE_STATES = ["active", "idle", "review_hold"];
const CLEANABLE_STATES = ["released", "failed"];
const STATE_WORDS: Record<string, string> = {
  provisioning: "准备中", active: "使用中", idle: "空闲", review_hold: "等验收", pending_integration: "等合并", blocked: "受阻",
  released: "已释放", cleaning: "清理中", cleaned: "已清理", archived: "已归档", failed: "清理失败",
};

function activeRunsOn(db: Db, workspaceId: number): number {
  return (db.prepare(
    "SELECT COUNT(*) AS n FROM runs WHERE workspace_id=? AND state IN ('starting','running','paused')",
  ).get(workspaceId) as { n: number }).n;
}

// plc 自己建的隔离 worktree。它的释放、清理看分支上还有没有没合并的改动（#632）：改动已经合并（含 squash 合并）
// 或者分支上什么都没改时，直接释放、清理，不用再走合并或放弃（那两个这时都说「改动已经合并」，以前三条路互相指）。
function isPlcWorktree(workspace: Workspace): boolean {
  return workspace.mode === "isolated" && workspace.kind === "isolated_child" && Boolean(workspace.git_worktree);
}

// 现在的状态做不了时，能走的下一步。
function stateBlocker(workspace: Workspace, action: WorkspaceActionId): string {
  const state = STATE_WORDS[workspace.state] ?? workspace.state;
  const head = `工作区 #${workspace.id} 现在是「${state}」`;
  if (workspace.state === "cleaning") return `${head}，等它清理完。`;
  if (["requested", "provisioning"].includes(workspace.state)) return `${head}，等它准备好、工单结束以后再${action === "release" ? "释放" : "清理"}。`;
  if (action === "cleanup" && RELEASABLE_STATES.includes(workspace.state)) return `${head}：先释放它，再清理。`;
  return `${head}，不能${action === "release" ? "释放" : "清理"}。`;
}

/**
 * 现在能不能释放或清理这个工作区：能时返回 null，不能时返回用户能看懂的一句话，写明能走的下一步。工单详情的按钮读它，
 * 操作层读它的异步版本 workspaceActionBlockerNow。已经释放、已经清理过的也算不能（再做一次什么都不改：操作层另外放行这种
 * 重复，见 workspaceActionDone）。
 * settled：plc 的隔离 worktree 上没有没合并的改动。不给时按库里记下的（merge_status 是 merged）。
 */
export function workspaceActionBlocker(
  db: Db, workspace: Workspace, action: WorkspaceActionId, settled?: boolean,
): string | null {
  const verb = action === "release" ? "释放" : "清理";
  const owner = getItem(db, workspace.owner_item_id);
  if (!owner || !["done", "cancelled"].includes(owner.stage)) {
    return `工作区 #${workspace.id} 的工单还没结束：工单完成或取消以后才能${verb}。`;
  }
  if (activeRunsOn(db, workspace.id) > 0) return `工作区 #${workspace.id} 上还有没结束的执行，等它结束再${verb}。`;
  if (isPlcWorktree(workspace) && SETTLEABLE_WORKTREE_STATES.includes(workspace.state)) {
    return (settled ?? workspace.merge_status === "merged") ? null : unmergedWorktreeText(workspace.id, null, workspace.merge_status);
  }
  if (action === "release") {
    // 别的隔离工作区（不是 plc 建的 worktree）有自己的收尾：合并（integrate）或放弃改动（工单操作 abandon）。
    if (workspace.mode === "isolated" && !isPlcWorktree(workspace)) {
      return `工作区 #${workspace.id} 是隔离工作区：用工单的「合并」或「放弃改动」收尾。`;
    }
    return RELEASABLE_STATES.includes(workspace.state) ? null : stateBlocker(workspace, action);
  }
  return CLEANABLE_STATES.includes(workspace.state) ? null : stateBlocker(workspace, action);
}

/**
 * 同 workspaceActionBlocker，plc 的隔离 worktree 还没记成已合并时现查一次分支（和定期清理同一个判断：内容比对，
 * 再看系统开的 PR）。操作层的「现在能不能做」用它：工单详情显示「改动已经合并」时，释放、清理就能做。
 */
export async function workspaceActionBlockerNow(
  db: Db, workspace: Workspace, action: WorkspaceActionId,
  readPullRequest: PullRequestStateReader | null = readPullRequestStateWithGh,
): Promise<string | null> {
  const blocker = workspaceActionBlocker(db, workspace, action);
  // 只差「分支上有没有没合并的改动」这一条时才去查 git。
  if (blocker === null || !isPlcWorktree(workspace) || workspaceActionBlocker(db, workspace, action, true) !== null) return blocker;
  try {
    const settlement = await worktreeSettlement(db, workspace, readPullRequest);
    return settlement.settled
      ? null
      : unmergedWorktreeText(workspace.id, settlement.changes, workspace.merge_status, { pullRequestClosed: settlement.pullRequestClosed });
  } catch (error) {
    // git 读不出来：出错永远不会导致删除，按还有改动回答。写明是哪个仓库读不出来、下一步（#637）：
    // 以前只说「还有没合并的改动」，看不出其实是仓库目录不在了。
    const reason = displayPath(error instanceof Error ? error.message.split("\n")[0] : String(error));
    return `工作区 #${workspace.id} 是隔离 worktree，读不出分支 ${workspace.branch ?? "（未知）"} 的合并状态：`
      + `在仓库 ${workspace.repo_root ? displayPath(workspace.repo_root) : "（未知）"} 里运行 git 失败（${reason}）。`
      + "如果确定不要这些改动，在工单上点「放弃改动」收尾；要保留它们，先恢复这个仓库的目录再试。";
  }
}

/** 这个动作已经做过了（释放过、清理过）：再做一次什么都不改，回 already_released、already_cleaned。 */
export function workspaceActionDone(workspace: Workspace, action: WorkspaceActionId): boolean {
  return action === "release"
    ? (workspace.mode !== "isolated" || isPlcWorktree(workspace)) && ["released", "cleaning", "cleaned", "archived"].includes(workspace.state)
    : ["cleaned", "archived"].includes(workspace.state);
}

/**
 * 释放或清理一个工作区，按「谁做的」记一条活动（Lead 代你做时带 onBehalfOf 和那一轮）。谁能做由调用方（操作层）先查：
 * 这里只做状态的检查（releaseWorkspace、cleanupWorkspace、settleIsolatedWorktree 自己的）。
 * plc 的隔离 worktree 还没释放时走 settleIsolatedWorktree：分支上的改动已经合并（或者没有改动）才释放，清理时马上删掉
 * 目录和已合并的分支；还有没合并的改动时抛 UnmergedWorktreeError，什么都不改。
 */
export async function performWorkspaceAction(
  db: Db,
  request: {
    action: WorkspaceActionId; workspaceId: number; by?: ActionAttribution; reason?: string;
    mergeStatus?: "merged" | "abandoned";
    // 读 PR 状态。缺省用本机的 gh；测试注入假的。
    readPullRequest?: PullRequestStateReader | null;
  },
): Promise<WorkspaceActionResult> {
  const before = getWorkspace(db, request.workspaceId);
  if (!before) throw new Error(`workspace ${request.workspaceId} not found`);
  const by = request.by ?? BY_USER;
  const itemId = before.owner_item_id;
  const record = (decision: string, workspace: Workspace, extra: Record<string, unknown> = {}) => addActivity(db, {
    itemId, actor: by.actor, kind: "decision", ...behalfCursor(by),
    payload: {
      decision, workspaceId: workspace.id, status: workspace.state, reason: request.reason ?? null, ...extra, ...behalfFields(by),
    },
  });
  if (isPlcWorktree(before) && SETTLEABLE_WORKTREE_STATES.includes(before.state)) {
    const settled = await settleIsolatedWorktree(db, before.id, {
      remove: request.action === "cleanup",
      readPullRequest: request.readPullRequest === undefined ? readPullRequestStateWithGh : request.readPullRequest,
    });
    const extra = { merged: settled.merged, branchDeleted: settled.branchDeleted };
    record(request.action === "release" ? "workspace_release" : "workspace_cleanup", settled.workspace, extra);
    return {
      action: request.action, itemId, status: request.action === "release" ? "released" : "cleaned", workspace: settled.workspace,
    };
  }
  if (request.action === "release") {
    const result = await releaseWorkspace(db, before.id, { mergeStatus: request.mergeStatus });
    const status: WorkspaceActionResult["status"] = result.state === "pending_integration"
      ? "pending_integration"
      : ["released", "cleaned", "archived"].includes(before.state)
        ? "already_released"
        : "released";
    if (status !== "already_released") record("workspace_release", result);
    return { action: request.action, itemId, status, workspace: result };
  }
  if (["cleaned", "archived"].includes(before.state)) {
    return { action: request.action, itemId, status: "already_cleaned", workspace: before };
  }
  const result = await cleanupWorkspace(db, before.id);
  record("workspace_cleanup", result);
  return { action: request.action, itemId, status: "cleaned", workspace: result };
}

/** 一张工单现在的工作区（Lead 的 release_workspace、cleanup_workspace 按工单编号找）：沿父链解析出的，没有时是它最近的一个。 */
export function workspaceOfItem(db: Db, itemId: number): Workspace {
  if (!getItem(db, itemId)) throw new Error(`item ${itemId} not found`);
  const resolved = resolveWorkspace(db, itemId);
  if (resolved) return resolved.workspace;
  const historical = listWorkspaces(db, { ownerItemId: itemId })
    .filter((workspace) => workspace.kind !== "reviewer")
    .sort((left, right) => right.id - left.id)[0];
  if (historical) return historical;
  throw new Error(`item #${itemId} has no workspace`);
}


export function createWorkspaceActionService(db: Db): WorkspaceActionService {
  return {
    controlForItem(itemId: number): WorkspaceControl | null {
      const item = getItem(db, itemId);
      if (!item) return null;
      const resolved = resolveWorkspace(db, itemId);
      if (!resolved) return null;
      const workspace = resolved.workspace;
      // 和操作层同一个判断（workspaceActionBlocker）。继承来的工作区属于父工单，在父工单上操作。
      const availableActions = resolved.inherited
        ? []
        : (["release", "cleanup"] as const).filter((action) => workspaceActionBlocker(db, workspace, action) === null);
      return {
        id: workspace.id, ownerTicketId: resolved.ownerItemId, mode: workspace.mode, kind: workspace.kind,
        state: workspace.state, mergeStatus: workspace.merge_status, retainedUntil: workspace.retained_until,
        inherited: resolved.inherited, availableActions,
      };
    },
  };
}
