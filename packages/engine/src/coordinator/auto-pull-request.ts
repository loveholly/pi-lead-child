// 改代码的工单交付以后，系统自己开草稿 PR；返工以后，更新同一个 PR（用户 2026-10-26：「如果涉及到代码变更，
// 如果工作的代码库有远程仓库默认最后都引导 agent 开 PR」）。
//
// 以前只有 open_pr：它只认用户这一轮，又只能开一次。Lead 在交付时是被事件叫醒的，开不了；返工以后没有操作能更新 PR，
// 于是 Lead 建了 #104（给 #102 开 PR）和 #116（把 #102 的返工同步到 PR #107）。
//
// 开不开只看账本里的事实，不看 Lead 的判断（这就是 2026-10-21 审查 M3 要的）：
// - 任务在 review 或 done，有隔离分支，分支上有提交、没有未提交的文件，仓库有 origin；
// - 要独立核查的工单第一次开 PR 前，核查员对最新一次交付给了 PASS（done 的工单已经验收过）；PR 开着以后，返工交付直接更新，不再等（#552）；
// - 用户没有说先别提 PR（setAutoPullRequest）；
// - 这次交付晚于这个功能上线的时间：以前交付的工单不会一下子都开出 PR（核心不变量：启动修复要有界）。
// 开 PR 只做快进推送。更新 PR 时返工 rebase 改写了历史，用 --force-with-lease 推，期望值是上一次推上去的提交；
// 远端被别人改过就不推（delivery.ts pushReworkBranch）。同一个提交失败一次就不再试，在工单上记一笔，告诉 Lead：要人处理。
// 例外是分支被占（#620）：动手时还有执行者或工单对话在这条分支上跑。这不是失败，记一笔「等分支空出来再推」，
// 轮询下一次再试，直到 PR 是分支最新的提交。同一个提交最多等 MAX_BUSY_RETRIES 次；到了上限按 blocker 交给 Lead。
// 只读的核查员不挡推送（delivery-source.ts activeWriterRuns）。
import type { Db } from "@pi-lead-child/store";
import { addActivity, addInbox, getItem, getLatestOutcomeSnapshot } from "@pi-lead-child/store";
import { activeWriterRuns, deliveryWorkspace, uncommittedFileCount } from "./delivery-source.js";
import {
  BranchBusyError, openDeliveryPullRequest, ticketDelivery, updateDeliveryPullRequest, type PullRequestRunner,
} from "./delivery.js";
import { verificationState } from "./review-authority.js";
import { ticketRepository, workspaceRepository } from "./repository-checkout.js";

export const AUTO_PULL_REQUEST_SINCE_KEY = "delivery.auto_draft_pr.since";
const SWITCH_DECISION = "pull_request_auto";
const FAILED_DECISION = "workspace_pr_auto_failed";
const DEFERRED_DECISION = "workspace_pr_auto_deferred";
/** 同一个提交因为分支被占最多等几次，到了就按 blocker 交给 Lead。 */
export const MAX_BUSY_RETRIES = 5;

export type AutoPullRequestPlan =
  | { action: "open" }
  | { action: "update"; url: string }
  | { action: "skip"; reason: string };

/** 记下功能上线的时间。已经记过时不改，返回第一次记的那个。daemon 启动时调用。 */
export function markAutoPullRequestRollout(db: Db, now = new Date()): string {
  db.prepare(
    "INSERT INTO kv (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO NOTHING",
  ).run(AUTO_PULL_REQUEST_SINCE_KEY, now.toISOString());
  return rolloutSince(db)!;
}

function rolloutSince(db: Db): string | null {
  const row = db.prepare("SELECT value FROM kv WHERE key=?").get(AUTO_PULL_REQUEST_SINCE_KEY) as { value: string } | undefined;
  return row?.value ?? null;
}

/** 这张工单要不要自动开 PR。缺省要；用户说「先别提 PR」时 Lead 关掉它，之后可以再打开。 */
export function setAutoPullRequest(
  db: Db, itemId: number, enabled: boolean,
  by: { actor: "user" | "lead" | "system"; reason: string; extra?: Record<string, unknown>; sessionCursor?: string },
): void {
  addActivity(db, {
    itemId, actor: by.actor, kind: "decision", ...(by.sessionCursor ? { sessionCursor: by.sessionCursor } : {}),
    payload: { decision: SWITCH_DECISION, enabled, reason: by.reason, ...by.extra },
  });
}

export function autoPullRequestEnabled(db: Db, itemId: number): boolean {
  const row = db.prepare(
    `SELECT json_extract(payload, '$.enabled') AS enabled FROM activities
     WHERE item_id=? AND kind='decision' AND json_valid(payload) AND json_extract(payload, '$.decision')=?
     ORDER BY id DESC LIMIT 1`,
  ).get(itemId, SWITCH_DECISION) as { enabled: number | null } | undefined;
  return row ? row.enabled !== 0 : true;
}

// 这个工作区上最近一条决定（按决定的名字）。
function latestWorkspaceDecision(
  db: Db, itemId: number, workspaceId: number, names: readonly string[],
): { head?: string | null } | null {
  const row = db.prepare(
    `SELECT payload FROM activities
     WHERE item_id=? AND kind='decision' AND json_valid(payload)
       AND json_extract(payload, '$.decision') IN (${names.map(() => "?").join(",")})
       AND json_extract(payload, '$.workspaceId')=?
     ORDER BY id DESC LIMIT 1`,
  ).get(itemId, ...names, workspaceId) as { payload: string } | undefined;
  return row ? JSON.parse(row.payload) : null;
}

// 这个提交因为分支被占已经等过几次（DEFERRED_DECISION 的条数）。
function busyRetries(db: Db, itemId: number, workspaceId: number | null, head: string | null): number {
  return (db.prepare(
    `SELECT COUNT(*) AS n FROM activities
     WHERE item_id=? AND kind='decision' AND json_valid(payload)
       AND json_extract(payload, '$.decision')=? AND json_extract(payload, '$.workspaceId') IS ?
       AND json_extract(payload, '$.head') IS ?`,
  ).get(itemId, DEFERRED_DECISION, workspaceId, head) as { n: number }).n;
}

interface PlanFacts { plan: AutoPullRequestPlan; workspaceId: number | null; head: string | null }

function skip(reason: string, workspaceId: number | null = null, head: string | null = null): PlanFacts {
  return { plan: { action: "skip", reason }, workspaceId, head };
}

async function planFor(db: Db, itemId: number): Promise<PlanFacts> {
  const item = getItem(db, itemId);
  if (!item || item.kind !== "task") return skip("不是任务。");
  if (!["review", "done"].includes(item.stage)) return skip("还没交付。");
  if (!autoPullRequestEnabled(db, itemId)) return skip("用户说先别提 PR。");
  const since = rolloutSince(db);
  const outcome = getLatestOutcomeSnapshot(db, itemId);
  if (!since || !outcome) return skip("没有交付记录。");
  if (Date.parse(outcome.createdAt) < Date.parse(since)) return skip("这次交付早于自动开 PR 上线。");
  const workspace = deliveryWorkspace(db, itemId);
  if (!workspace) return skip("没有隔离分支。");
  // 等 PASS 只管第一次开 PR。PR 开着以后，返工交付就推上去，不等核查员再给 PASS：PR 停在旧提交上，
  // 看 PR 的人看到的是已经被返工换掉的代码（#552：#537、#533、#544 返工后都是 Lead 手动推的）。
  const prOpen = latestWorkspaceDecision(db, itemId, workspace.id, ["workspace_pr_opened"]) !== null;
  if (!prOpen && item.stage === "review" && item.verification_policy === "independent_reviewer"
    && verificationState(db, itemId).status !== "pass") {
    return skip("等核查员对最新的交付给出 PASS。", workspace.id);
  }
  // 核查员不提交，它在跑不挡推送；执行者还在跑时分支可能还要变。
  if (activeWriterRuns(db, workspace.id) > 0) return skip("还有 agent 在这个分支上改代码，结束以后再推。", workspace.id);
  // 工单写明了要改的仓库、工作区却在别的仓库：不开（2026-10-29 #161 要改 returns-skills，工作区在 aish 仓库，
  // 系统把 out/ 目录推成了 aish 仓库的 PR #126）。
  const declared = ticketRepository(db, itemId);
  const actual = declared && workspace.repo_root ? await workspaceRepository(workspace.repo_root) : null;
  if (declared && actual !== declared) {
    return skip(`工单要改的仓库是 ${declared}，工作区在 ${actual ?? "没有 origin 的仓库"}，不自动开 PR。`, workspace.id);
  }
  const delivery = await ticketDelivery(db, itemId);
  const view = delivery.workspace;
  const head = view?.head ?? null;
  if (!view || !head) return skip("找不到分支现在的提交。", workspace.id);
  if (latestWorkspaceDecision(db, itemId, workspace.id, [FAILED_DECISION])?.head === head) {
    return skip("这个提交上次没有推成，等人处理。", workspace.id, head);
  }
  if (!view.pullRequestUrl) {
    const open = delivery.actions.openPullRequest;
    return open.available ? { plan: { action: "open" }, workspaceId: workspace.id, head } : skip(open.reason ?? "现在不能开 PR。", workspace.id, head);
  }
  if (view.integration === "merged" || view.integration === "abandoned") return skip("改动已经收尾。", workspace.id, head);
  // 只看已跟踪文件的改动：未跟踪的临时文件进不了 PR，不挡更新（#655）。
  if (view.uncommittedFiles > 0 && await uncommittedFileCount(workspace, { untracked: false }) !== 0) {
    return skip("分支上还有改了没提交的文件。", workspace.id, head);
  }
  const pushed = latestWorkspaceDecision(db, itemId, workspace.id, ["workspace_pr_opened", "workspace_pr_updated"]);
  if (pushed?.head === head) return skip("PR 已经是最新的。", workspace.id, head);
  return { plan: { action: "update", url: view.pullRequestUrl }, workspaceId: workspace.id, head };
}

/** 这张工单现在该开 PR、更新 PR，还是不动（不动时写原因）。 */
export async function autoPullRequestPlan(db: Db, itemId: number): Promise<AutoPullRequestPlan> {
  return (await planFor(db, itemId)).plan;
}

// 报错原文后面还要接一句话：没有句末标点时补一个句号。
function sentence(text: string): string {
  return /[。！？.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}。`;
}

// PR 是要告诉用户的事：叫醒 Lead，由 Lead 决定怎么说（Lead 是常驻的个人助理，事件先交给它）。
function tellLead(
  db: Db, itemId: number, summary: string, payload: Record<string, unknown>, severity: "attention" | "blocker" = "attention",
): void {
  addInbox(db, {
    itemId, severity, source: "structural", summary,
    payload: { inboxKind: "workspace_pr_auto", ...payload, wakeLead: true, needsUser: true },
    lossless: true,
  });
}

// deferred：分支被占，这次没推，之后自动再试。
export interface AutoPullRequestSweep { opened: number[]; updated: number[]; failed: number[]; deferred: number[] }

/** 看一遍交付了、有隔离分支的工单，该开 PR 的开，该更新的更新。daemon 的轮询定时调用。 */
export async function syncAutoPullRequests(
  db: Db, options: { runner?: PullRequestRunner } = {},
): Promise<AutoPullRequestSweep> {
  const result: AutoPullRequestSweep = { opened: [], updated: [], failed: [], deferred: [] };
  const candidates = db.prepare(
    `SELECT DISTINCT i.id FROM items i JOIN workspaces w ON w.owner_item_id = i.id
     WHERE i.kind='task' AND i.stage IN ('review','done')
       AND w.kind='isolated_child' AND w.git_worktree=1 AND w.state NOT IN ('cleaned','archived')
       AND COALESCE(w.merge_status, '') NOT IN ('merged','abandoned')
     ORDER BY i.id`,
  ).all() as Array<{ id: number }>;
  for (const { id: itemId } of candidates) {
    const { plan, workspaceId, head } = await planFor(db, itemId);
    if (plan.action === "skip") continue;
    try {
      if (plan.action === "open") {
        const { pullRequestUrl } = await openDeliveryPullRequest(db, itemId, {
          actor: "system", reason: "交付以后自动开草稿 PR", ...(options.runner ? { runner: options.runner } : {}),
        });
        tellLead(db, itemId, `工单 #${itemId} 交付了，系统开了草稿 PR：${pullRequestUrl}`, { url: pullRequestUrl, step: "open" });
        result.opened.push(itemId);
      } else {
        const { bodyUpdated } = await updateDeliveryPullRequest(db, itemId, {
          reason: "返工交付以后更新 PR", ...(options.runner ? { runner: options.runner } : {}),
        });
        const description = bodyUpdated ? "PR 描述也更新了" : "PR 描述有人手改过，没有覆盖";
        tellLead(db, itemId, `工单 #${itemId} 返工后的提交已经推到 PR，${description}：${plan.url}`, { url: plan.url, step: "update", bodyUpdated });
        result.updated.push(itemId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const step = plan.action === "open" ? "没能开草稿 PR" : "没能更新 PR";
      if (error instanceof BranchBusyError) {
        // 分支被占：不算失败，下一次轮询再试（#620）。
        const attempt = busyRetries(db, itemId, workspaceId, head) + 1;
        addActivity(db, {
          itemId, actor: "system", kind: "decision",
          payload: { decision: DEFERRED_DECISION, workspaceId, head, step: plan.action, attempt, error: message },
        });
        if (attempt < MAX_BUSY_RETRIES) {
          // 同一个提交只在第一次告诉 Lead，之后安静地再试。
          if (attempt === 1) {
            tellLead(db, itemId, `工单 #${itemId} 暂时${step}：${sentence(message)}系统会在分支空出来以后自动重试，不用手动推送。`,
              { step: plan.action, error: message, retrying: true, attempt, maxAttempts: MAX_BUSY_RETRIES });
          }
          result.deferred.push(itemId);
          continue;
        }
        const gaveUp = `分支被占，已经等了 ${attempt} 次，系统不再自动重试这个提交`;
        addActivity(db, {
          itemId, actor: "system", kind: "decision",
          payload: { decision: FAILED_DECISION, workspaceId, head, step: plan.action, error: `${gaveUp}：${message}`, attempts: attempt },
        });
        tellLead(db, itemId, `工单 #${itemId} ${step}：${gaveUp}。需要人处理：确认占着分支的执行已经结束，再用 open_pr 推送。`,
          { step: plan.action, error: message, retrying: false, attempts: attempt, needsAction: true }, "blocker");
        result.failed.push(itemId);
        continue;
      }
      addActivity(db, {
        itemId, actor: "system", kind: "decision",
        payload: { decision: FAILED_DECISION, workspaceId, head, step: plan.action, error: message },
      });
      tellLead(db, itemId, `工单 #${itemId} ${step}：${sentence(message)}系统不会再自动重试这个提交，需要人处理。`,
        { step: plan.action, error: message, retrying: false, needsAction: true });
      result.failed.push(itemId);
    }
  }
  return result;
}
