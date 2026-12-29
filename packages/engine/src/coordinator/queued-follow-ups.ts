// 排着的追问（2026-10-29）：执行者在跑、又不能插话时，Lead 的指令先记在账本上，这一轮结束以后系统续接它的会话发过去
// （投递在 packages/lead 的 deliverQueuedFollowUps）。账本的读写放在这里：停下工单时也要作废它们（工单 #937），
// 否则停掉的那一轮一收尾，系统就把追问发出去，工单又动起来。
import type { Db } from "@pi-lead-child/store";
import { addActivity } from "@pi-lead-child/store";

export const FOLLOW_UP_QUEUED = "agent_followup_queued";
export const FOLLOW_UP_DELIVERED = "agent_followup_delivered";
// 追问投递不了（工单已经结束，或者被停下了）：记下来，算已处理，不在之后每一轮结束时再报一次。
export const FOLLOW_UP_UNDELIVERABLE = "agent_followup_undeliverable";

export type QueuedFollowUp = { id: number; instruction: string; needsChanges: boolean };

// needsChanges：Lead 排这条指令时传的 needs_changes（工单 #657）。投递时据此决定走返工还是只读对话。
export function queueFollowUp(db: Db, itemId: number, runId: number, instruction: string, needsChanges?: boolean): number {
  return addActivity(db, {
    itemId, runId, actor: "lead", kind: "decision",
    payload: { decision: FOLLOW_UP_QUEUED, runId, instruction, ...(needsChanges === undefined ? {} : { needsChanges }) },
  });
}

export function queuedFollowUps(db: Db, itemId: number): QueuedFollowUp[] {
  const rows = db.prepare(
    `SELECT id, payload FROM activities WHERE item_id=? AND kind='decision'
       AND json_extract(payload, '$.decision') IN (?, ?, ?) ORDER BY id`,
  ).all(itemId, FOLLOW_UP_QUEUED, FOLLOW_UP_DELIVERED, FOLLOW_UP_UNDELIVERABLE) as Array<{ id: number; payload: string }>;
  const handled = new Set<number>();
  const queued: QueuedFollowUp[] = [];
  for (const row of rows) {
    const payload = JSON.parse(row.payload) as { decision: string; instruction?: string; queued?: number[]; needsChanges?: boolean };
    if (payload.decision !== FOLLOW_UP_QUEUED) for (const id of payload.queued ?? []) handled.add(id);
    else if (typeof payload.instruction === "string") {
      queued.push({ id: row.id, instruction: payload.instruction, needsChanges: payload.needsChanges === true });
    }
  }
  return queued.filter((entry) => !handled.has(entry.id));
}
