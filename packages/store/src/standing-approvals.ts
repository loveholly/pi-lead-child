// 常设规则的存取（工单 #621 方案 3.5 节，#634 第 1 期，schema.ts 的 STANDING_APPROVALS_SCHEMA）。
// 这里只读写库：底线、匹配、事件和权限在 engine 的 standing-approvals/。
// 规则不是 Lead 伪造得了的事实：只有操作层的 standing_approvals.create（user_direct）写新行，原则和 lead_grants 一样
// （lead-grants.ts 的文件头）。撤销不删行，只写 revoked_at。
import {
  STANDING_APPROVAL_KINDS,
  type StandingApprovalDto, type StandingApprovalKind,
} from "@pi-lead-child/protocol";
import type { Db } from "./db.js";

export interface StandingApprovalRow {
  id: number;
  kind: StandingApprovalKind;
  match_json: string;
  match_key: string;
  summary: string;
  source_card: string;
  binding_id: number | null;
  created_by: string;
  created_at: string;
  use_count: number;
  last_used_at: string | null;
  consecutive_vetoes: number;
  paused_at: string | null;
  paused_reason: string | null;
  revoked_at: string | null;
  revoked_by: string | null;
}

/** 匹配条件的比较键：键按字母排的 JSON。两条匹配条件相同，当且仅当比较键相同。 */
export function standingApprovalMatchKey(match: Record<string, unknown>): string {
  return JSON.stringify(match, (_key, item: unknown) => (item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)))
    : item));
}

export function isStandingApprovalKind(value: string): value is StandingApprovalKind {
  return (STANDING_APPROVAL_KINDS as readonly string[]).includes(value);
}

export function getStandingApproval(db: Db, id: number): StandingApprovalRow | null {
  return (db.prepare("SELECT * FROM standing_approvals WHERE id = ?").get(id) as StandingApprovalRow | undefined) ?? null;
}

/** 全部规则，新的在前。includeRevoked 为 false 时不列撤销了的。 */
export function listStandingApprovals(
  db: Db, options: { kind?: StandingApprovalKind; includeRevoked?: boolean } = {},
): StandingApprovalRow[] {
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.kind) { where.push("kind = ?"); params.push(options.kind); }
  if (!options.includeRevoked) where.push("revoked_at IS NULL");
  return db.prepare(`SELECT * FROM standing_approvals ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC`)
    .all(...params) as StandingApprovalRow[];
}

/**
 * 没有撤销、比较键是 keys 之一的规则，编号小的在前。暂停了的也列出来：调用方据此知道「有规则，但暂停了」。
 */
export function findStandingApprovals(db: Db, kind: StandingApprovalKind, keys: readonly string[]): StandingApprovalRow[] {
  if (!keys.length) return [];
  return db.prepare(
    `SELECT * FROM standing_approvals WHERE kind = ? AND revoked_at IS NULL AND match_key IN (${keys.map(() => "?").join(",")})
     ORDER BY id`,
  ).all(kind, ...keys) as StandingApprovalRow[];
}

export interface NewStandingApproval {
  kind: StandingApprovalKind;
  match: Record<string, unknown>;
  summary: string;
  sourceCard: string;
  bindingId: number | null;
  createdBy: string;
  now: Date;
}

/**
 * 写一条规则。同一种类、同样的匹配条件已经有一条没撤销的规则时，不再写第二条，返回那一条（created: false）：
 * 两条同时生效的规则会让「凭哪一条」没有唯一答案。调用方负责事务和事件。
 */
export function insertStandingApproval(db: Db, input: NewStandingApproval): { row: StandingApprovalRow; created: boolean } {
  const key = standingApprovalMatchKey(input.match);
  const known = findStandingApprovals(db, input.kind, [key])[0];
  if (known) return { row: known, created: false };
  const result = db.prepare(
    `INSERT INTO standing_approvals (kind, match_json, match_key, summary, source_card, binding_id, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(input.kind, JSON.stringify(input.match), key, input.summary, input.sourceCard, input.bindingId, input.createdBy,
    input.now.toISOString());
  return { row: getStandingApproval(db, Number(result.lastInsertRowid))!, created: true };
}

/** 用了一次：使用次数加一，记下时间。返回新的一行。 */
export function markStandingApprovalUsed(db: Db, id: number, now: Date): StandingApprovalRow {
  db.prepare("UPDATE standing_approvals SET use_count = use_count + 1, last_used_at = ? WHERE id = ?").run(now.toISOString(), id);
  return getStandingApproval(db, id)!;
}

/** 被否决一次：连续被否决的次数加一。返回新的一行。 */
export function addStandingApprovalVeto(db: Db, id: number): StandingApprovalRow {
  db.prepare("UPDATE standing_approvals SET consecutive_vetoes = consecutive_vetoes + 1 WHERE id = ?").run(id);
  return getStandingApproval(db, id)!;
}

/** 用户认可了同一类的事（在只差一个字段的卡上点了确认）：连续被否决的次数清零。返回改了几行。 */
export function clearStandingApprovalVetoes(db: Db, id: number): number {
  return db.prepare("UPDATE standing_approvals SET consecutive_vetoes = 0 WHERE id = ? AND consecutive_vetoes > 0").run(id).changes;
}

/** 暂停。已经暂停或撤销的不动，返回改了几行。 */
export function pauseStandingApproval(db: Db, id: number, reason: string, now: Date): number {
  return db.prepare(
    "UPDATE standing_approvals SET paused_at = ?, paused_reason = ? WHERE id = ? AND paused_at IS NULL AND revoked_at IS NULL",
  ).run(now.toISOString(), reason, id).changes;
}

/** 恢复：清掉暂停和连续被否决的次数。没暂停、或者撤销了的不动，返回改了几行。 */
export function resumeStandingApproval(db: Db, id: number): number {
  return db.prepare(
    `UPDATE standing_approvals SET paused_at = NULL, paused_reason = NULL, consecutive_vetoes = 0
     WHERE id = ? AND paused_at IS NOT NULL AND revoked_at IS NULL`,
  ).run(id).changes;
}

/** 撤销：只写撤销时间和撤销人，不删行。已经撤销的不动，返回改了几行。 */
export function revokeStandingApproval(db: Db, id: number, by: string, now: Date): number {
  return db.prepare("UPDATE standing_approvals SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL")
    .run(now.toISOString(), by, id).changes;
}

export function standingApprovalMatchOf(row: StandingApprovalRow): Record<string, unknown> {
  try {
    const parsed = JSON.parse(row.match_json) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export function standingApprovalDtoOf(row: StandingApprovalRow): StandingApprovalDto {
  return {
    id: row.id, kind: row.kind, match: standingApprovalMatchOf(row), summary: row.summary, sourceCard: row.source_card,
    bindingId: row.binding_id, createdBy: row.created_by, createdAt: row.created_at, useCount: row.use_count,
    lastUsedAt: row.last_used_at, consecutiveVetoes: row.consecutive_vetoes, pausedAt: row.paused_at,
    pausedReason: row.paused_reason, revokedAt: row.revoked_at, revokedBy: row.revoked_by,
    state: row.revoked_at ? "revoked" : row.paused_at ? "paused" : "active",
  };
}
