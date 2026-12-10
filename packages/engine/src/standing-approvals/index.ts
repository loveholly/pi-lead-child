// 常设规则（工单 #621 方案第 3 节，#634 第 1 期）。发卡点在发卡之前调 standingApprovalFor：
//   1. 先查底线（floors.ts）。碰到底线就返回 floor，不再查规则。
//   2. 再查规则：种类相同，没有撤销，没有暂停，match 的每个字段都相等（按比较键相等）。
//   3. 命中时调用方先 useStandingApproval（同一个事务里使用次数加一、写 standing_approval.used），再按原来「用户点了确认」
//      的路径执行。账本记 authority: "standing" 和规则编号，不记成用户本人做的。
// 第 1 期接上的发卡点：run_on_host（lead 的 tools.ts，发卡之前）和连接写入（lead 的 connection-tools.ts，hub.requestWrite 之前）。
//
// 熔断（方案 3.8 节，用户 2026-12-09 定的数字）：单条规则连续 2 次被否决就暂停，之后同一类操作回到发卡。暂停只能由用户恢复。
// 第 1 期认得的否决：用户在同一种类、只差一个字段的卡上点了「不」（noteStandingCardDecision）。同样的卡上点了确认，连续的次数清零。
// 「这次不该做」按钮（第 3 期）和取消按规则设的定时器（第 2 期）以后都调 vetoStandingApproval。
import { join, resolve, sep } from "node:path";
import {
  STANDING_APPROVAL_LIVE_KINDS, STANDING_APPROVAL_PAUSED_KIND, STANDING_APPROVAL_USED_KIND, STANDING_APPROVAL_VETO_LIMIT,
  STANDING_APPROVAL_VETOED_KIND, standingApprovalEntityKey,
  type ConnectionWriteMatch, type HostCommandMatch, type HostCommandScope, type StandingApprovalKind,
} from "@pi-lead-child/protocol";
import {
  addStandingApprovalVeto, appendEvent, clearStandingApprovalVetoes, findStandingApprovals, getStandingApproval,
  listStandingApprovals, markStandingApprovalUsed, pauseStandingApproval, standingApprovalMatchKey, standingApprovalMatchOf,
  type Db, type StandingApprovalRow,
} from "@pi-lead-child/store";
import { simpleCommandWords } from "../host-commands/screen.js";
import { standingFloorOf, type StandingFacts, type StandingFloor, type StandingTurn } from "./floors.js";

export * from "./floors.js";

export type StandingLookup = { rule: StandingApprovalRow } | { floor: StandingFloor } | null;

// ——— 匹配条件 ———

/** 规则的根：Lead 临时目录（lead-scratch）里的任何目录算同一个根，别的目录按它本身算。 */
export function hostCommandRoot(cwd: string, dataDir: string): string {
  const path = resolve(cwd);
  const scratch = resolve(join(dataDir, "lead-scratch"));
  return path === scratch || path.startsWith(`${scratch}${sep}`) ? scratch : path;
}

/** 一条命令在两种范围下的匹配条件。不是一条单独的简单命令时为空。 */
export function hostCommandMatches(command: string, cwd: string, dataDir: string): HostCommandMatch[] {
  const words = simpleCommandWords(command.trim());
  if (!words) return [];
  const root = hostCommandRoot(cwd, dataDir);
  const subcommand = words.slice(1).find((word) => !word.startsWith("-")) ?? null;
  return [
    { mode: "prefix", program: words[0]!, subcommand, root },
    { mode: "exact", command: command.trim(), root },
  ];
}

/** 卡上的范围选项对应的那一条匹配条件。 */
export function hostCommandMatchFor(command: string, cwd: string, dataDir: string, scope: HostCommandScope): HostCommandMatch | null {
  return hostCommandMatches(command, cwd, dataDir).find((match) => match.mode === scope) ?? null;
}

/** 给人看的一句话。 */
export function standingApprovalSummary(kind: StandingApprovalKind, match: Record<string, unknown>, label?: string): string {
  if (kind === "host_command") {
    const host = match as HostCommandMatch;
    const where = `在 ${host.root} 下`;
    const text = host.mode === "prefix"
      ? `\`${[host.program, host.subcommand].filter(Boolean).join(" ")}\` 开头的命令（${where}）`
      : `命令 \`${host.command}\`（${where}）`;
    return text.length > 300 ? `${text.slice(0, 299)}…` : text;
  }
  if (kind === "connection_write") {
    const write = match as ConnectionWriteMatch;
    return `${label ?? write.connection} 的 ${write.tool} 写入`.slice(0, 300);
  }
  return `${kind} ${standingApprovalMatchKey(match)}`.slice(0, 300);
}

/** 这件事在每种范围下的匹配条件。第 1 期只有 host_command 和 connection_write 有。 */
function candidatesOf(facts: StandingFacts): { kind: StandingApprovalKind; matches: Record<string, unknown>[] } | null {
  if (facts.kind === "host_command") return { kind: "host_command", matches: hostCommandMatches(facts.command, facts.cwd, facts.dataDir) };
  if (facts.kind === "connection_write") return { kind: "connection_write", matches: [{ connection: facts.connection, tool: facts.tool }] };
  return null;
}

// ——— 查规则 ———

/**
 * 发卡之前查一次：碰到底线返回 floor，命中一条没撤销、没暂停的规则返回它，都没有时为 null（照旧发卡）。
 * 用户本人正在说话的一轮本来就不发这些卡，不用调它。
 */
export function standingApprovalFor(db: Db, facts: StandingFacts, turn: StandingTurn): StandingLookup {
  const blocked = standingFloorOf(facts, turn);
  if (blocked) return { floor: blocked };
  const candidates = candidatesOf(facts);
  if (!candidates || !STANDING_APPROVAL_LIVE_KINDS.includes(candidates.kind)) return null;
  const rows = findStandingApprovals(db, candidates.kind, candidates.matches.map((match) => standingApprovalMatchKey(match)));
  const rule = rows.find((row) => row.paused_at === null);
  return rule ? { rule } : null;
}

/**
 * 按规则直接做之前调：同一个事务里使用次数加一，写一条 standing_approval.used（authority: standing，规则编号，做了什么）。
 * 规则在这期间被撤销或暂停了时返回 null，调用方照旧发卡。
 */
export function useStandingApproval(
  db: Db, rule: StandingApprovalRow, operation: Record<string, unknown>, now: Date = new Date(),
): StandingApprovalRow | null {
  return db.transaction((): StandingApprovalRow | null => {
    const current = getStandingApproval(db, rule.id);
    if (!current || current.revoked_at || current.paused_at) return null;
    const used = markStandingApprovalUsed(db, rule.id, now);
    appendEvent(db, {
      source: "system", kind: STANDING_APPROVAL_USED_KIND, entityKey: standingApprovalEntityKey(rule.id), level: "record",
      payload: { id: rule.id, kind: rule.kind, summary: rule.summary, authority: "standing", operation, useCount: used.use_count },
      occurredAt: now.toISOString(),
    });
    return used;
  })();
}

// ——— 熔断 ———

/**
 * 用户否决了一次这条规则覆盖的事。连续的次数加一，写 standing_approval.vetoed；到 STANDING_APPROVAL_VETO_LIMIT 次时暂停，
 * 写 standing_approval.paused。撤销了的规则不动。返回新的一行（没有这条规则时为 null）。
 */
export function vetoStandingApproval(db: Db, id: number, source: string, now: Date = new Date()): StandingApprovalRow | null {
  return db.transaction((): StandingApprovalRow | null => {
    const current = getStandingApproval(db, id);
    if (!current || current.revoked_at) return current;
    const vetoed = addStandingApprovalVeto(db, id);
    appendEvent(db, {
      source: "system", kind: STANDING_APPROVAL_VETOED_KIND, entityKey: standingApprovalEntityKey(id), level: "record",
      payload: { id, kind: vetoed.kind, summary: vetoed.summary, source, consecutiveVetoes: vetoed.consecutive_vetoes },
      occurredAt: now.toISOString(),
    });
    if (vetoed.consecutive_vetoes >= STANDING_APPROVAL_VETO_LIMIT && vetoed.paused_at === null) {
      const reason = `连续 ${vetoed.consecutive_vetoes} 次被否决，暂停了：同一类操作回到发卡，等你恢复或撤销`;
      if (pauseStandingApproval(db, id, reason, now)) {
        appendEvent(db, {
          source: "system", kind: STANDING_APPROVAL_PAUSED_KIND, entityKey: standingApprovalEntityKey(id), level: "record",
          payload: { id, kind: vetoed.kind, summary: vetoed.summary, reason }, occurredAt: now.toISOString(),
        });
      }
    }
    return getStandingApproval(db, id);
  })();
}

/** 两条匹配条件差几个字段（键的并集里值不相等的个数）。 */
function fieldDistance(a: Record<string, unknown>, b: Record<string, unknown>): number {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let distance = 0;
  for (const key of keys) if (standingApprovalMatchKey({ v: a[key] ?? null }) !== standingApprovalMatchKey({ v: b[key] ?? null })) distance += 1;
  return distance;
}

/**
 * 同一种类、只差一个字段的规则（方案 3.8 节第 3 种否决）。host_command 只和同一种范围（prefix、exact）的比。
 * 完全相同的不算：那张卡本来不该发（规则暂停了才会发）。
 */
export function nearStandingApprovals(db: Db, facts: StandingFacts): StandingApprovalRow[] {
  const candidates = candidatesOf(facts);
  if (!candidates || !candidates.matches.length) return [];
  return listStandingApprovals(db, { kind: candidates.kind }).filter((row) => {
    const match = standingApprovalMatchOf(row);
    return candidates.matches.some((candidate) => (candidate.mode ?? null) === (match.mode ?? null) && fieldDistance(candidate, match) === 1);
  });
}

/**
 * 用户在一张卡上做了决定（第 1 期：run_on_host 的确认卡、连接写入的确认卡）。点了「不」：只差一个字段的规则各记一次否决；
 * 点了确认：这些规则连续被否决的次数清零。返回受影响的规则编号。
 */
export function noteStandingCardDecision(
  db: Db, facts: StandingFacts, decision: "confirm" | "decline", source: string, now: Date = new Date(),
): number[] {
  const near = nearStandingApprovals(db, facts);
  for (const row of near) {
    if (decision === "decline") vetoStandingApproval(db, row.id, source, now);
    else clearStandingApprovalVetoes(db, row.id);
  }
  return near.map((row) => row.id);
}
