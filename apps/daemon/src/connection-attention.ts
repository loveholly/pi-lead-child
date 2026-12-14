// 连接要用户处理时（hub 的 onAttention：授权失效 needs_reauth，或者授权快到期 expiring），交给 Lead 的说明和等待。
// Jarvis 模式：要告诉你的事先交给 Lead，由 Lead 决定怎样说。hub 保证一次失效只来一次。
//   · inbox 说明带着要用户做的事（protocol 的 user-actions.ts）：Lead 原样放进 UserAction 卡。
//   · 授权失效时登记一条等待（store 的 lead-waits.ts）：用户重新授权，连接的状态从 needs_reauth 变回 connected，
//     等待了结，叫醒 Lead 接着做因此停下的事（工单 #98）。
//   · 快到期时不登记（2026-10-19 审查）：这时状态还是 connected，用户重新授权以后状态不变，没有 connection.status_changed，
//     等待了结不了，24 小时后会误报「没等到」。
//   · 同一个授权服务器（issuer）下有好几个连接时（工单 #658，用户 2026-12-14 选了这个做法）：它们常常一起失效。
//     说明和等待都挂在这一组上（connection:issuer-…）：说明还没交给 Lead 时换成最新的全貌（store 的 refreshPendingInbox），等待只有一条，
//     说明里列出组里全部要重新授权的连接，让 Lead 画成一张卡。组里全部恢复以后等待才了结（store 的 aliasKeys）。
import { connectionIssuerGroupKey, userActionRequest, type UserActionRequest } from "@pi-lead-child/protocol";
import { addInbox, connectionKeyOf, listConnectionsOfIssuer, refreshPendingInbox, registerLeadWait, type Db } from "@pi-lead-child/store";
import type { ConnectionAttention } from "@pi-lead-child/connections";

// key 不合格时返回 null。
function reauthorizeAction(key: string, label: string, reason: string): UserActionRequest | null {
  try {
    return userActionRequest({ kind: "reauthorize", target: `connection:${key}`, title: `重新授权 ${label}`, reason });
  } catch {
    return null;
  }
}

export function recordConnectionAttention(db: Db, event: ConnectionAttention, log: (line: string) => void): void {
  if (event.kind === "needs_reauth" && event.issuer && recordIssuerGroupAttention(db, event, event.issuer, log)) return;
  const action = reauthorizeAction(event.key, event.label, event.message);
  addInbox(db, {
    dedupScope: `connection:${event.key}`, severity: "attention", source: "structural",
    summary: `${event.message}。设置 → 连接 → ${event.label} 可以重新授权。`,
    payload: {
      kind: "connection_attention", connection: event.key, attention: event.kind, wakeLead: true, needsUser: false,
      ...(action ? { userAction: action } : {}),
    },
  });
  if (!action || event.kind !== "needs_reauth") return;
  try {
    registerLeadWait(db, {
      entityKey: action.target,
      note: `${event.label} 的授权失效了，等用户重新授权；授权完成后，接着做因此停下的事。`,
      origin: "system:connection_attention",
      userAction: action,
    });
  } catch (error) {
    log(`registering the wait for ${event.key} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// 同一个授权服务器下有别的连接时，按组写说明和等待。组里只有这一个连接时返回 false，照单个连接处理。
function recordIssuerGroupAttention(db: Db, event: ConnectionAttention, issuer: string, log: (line: string) => void): boolean {
  const members = listConnectionsOfIssuer(db, issuer);
  if (members.length < 2 || !members.some((row) => connectionKeyOf(row) === event.key)) return false;
  const broken = members.filter((row) => row.status === "needs_reauth" || connectionKeyOf(row) === event.key);
  const group = connectionIssuerGroupKey(issuer);
  const reason = broken.length > 1
    ? `这 ${broken.length} 个连接用同一个授权服务器，授权一起失效了，要逐个重新授权`
    : event.message;
  const actions = broken.flatMap((row) => reauthorizeAction(connectionKeyOf(row), row.label, reason) ?? []);
  const names = broken.map((row) => `${row.label}（${connectionKeyOf(row)}）`).join("、");
  const note = {
    dedupScope: `connection:${group}`,
    summary: broken.length > 1
      ? `${broken.length} 个连接的授权失效了，它们用同一个授权服务器：${names}。设置 → 连接 里逐个重新授权。`
      : `${event.message}。设置 → 连接 → ${event.label} 可以重新授权。`,
    payload: {
      kind: "connection_attention", connection: event.key, connections: broken.map(connectionKeyOf), group,
      attention: event.kind, wakeLead: true, needsUser: false,
      ...(actions[0] ? { userAction: actions[0] } : {}),
      userActions: actions,
      leadNextStep: `只发一张卡：把 user_actions 里的每一项各放一个 UserAction 节点，放在同一张卡里，正文一两句说明这些连接用同一个`
        + `授权服务器、要逐个点授权。系统登记了一条等待（connection:${group}），全部恢复以后叫醒你。`,
    },
  };
  // 这一组的说明还没交给 Lead：换成最新的全貌（还是一条说明）。已经交给 Lead 了：再写一条，告诉 Lead 又多了一个。
  if (refreshPendingInbox(db, note) === null) addInbox(db, { ...note, severity: "attention", source: "structural" });
  try {
    registerLeadWait(db, {
      entityKey: `connection:${group}`,
      note: `${names} 用同一个授权服务器，授权失效了，等用户逐个重新授权；全部恢复以后，接着做因此停下的事。`,
      origin: "system:connection_attention",
      userAction: null,
    });
  } catch (error) {
    log(`registering the wait for ${group} failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return true;
}
