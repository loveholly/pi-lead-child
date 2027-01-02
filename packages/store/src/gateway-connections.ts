// 网关的连接记录（工单 #987）：gateway.client_disconnected 事件。事件类型在 protocol 的 gateway-connections.ts。
import {
  GATEWAY_CLIENT_DISCONNECTED_KIND, GATEWAY_CLOSE_REASON_MAX, redactAndCap,
  type GatewayDisconnectCause, type GatewayDisconnectPayload,
} from "@pi-lead-child/protocol";
import type { Db } from "./db.js";
import { appendEvent, setEventDisposition } from "./events.js";

/**
 * 记一次断开。返回事件的 seq。写入点（socket 的 close）不在事务里，所以这里用一个短事务包住写事件和记处置两步。
 * reason 是对方给的文字：先截断再脱敏。
 */
export function recordGatewayDisconnect(db: Db, input: GatewayDisconnectPayload, now: Date = new Date()): number {
  return db.transaction(() => {
    const { event } = appendEvent(db, {
      source: "system",
      kind: GATEWAY_CLIENT_DISCONNECTED_KIND,
      entityKey: `binding:${input.bindingId}`,
      level: "record",
      occurredAt: now.toISOString(),
      payload: { ...input, reason: redactAndCap(input.reason, GATEWAY_CLOSE_REASON_MAX).text.slice(0, GATEWAY_CLOSE_REASON_MAX) },
    });
    setEventDisposition(db, event.seq, "handled_by_rule", { rule: "gateway_telemetry" });
    return event.seq;
  })();
}

export interface GatewayDisconnectCount {
  // 本机时区的日期，例如 2026-12-31。
  day: string;
  cause: GatewayDisconnectCause;
  code: number;
  reason: string;
  count: number;
}

/** 按天、原因和关闭码数断开的次数，新的在前。按 kind 的索引找，不读整张事件表。 */
export function gatewayDisconnectsByDay(db: Db, options: { since?: Date } = {}): GatewayDisconnectCount[] {
  return db.prepare(
    `SELECT date(occurred_at, 'localtime') AS day, json_extract(payload, '$.cause') AS cause,
            json_extract(payload, '$.code') AS code, json_extract(payload, '$.reason') AS reason, COUNT(*) AS count
     FROM events WHERE kind = ? AND occurred_at >= ?
     GROUP BY day, cause, code, reason ORDER BY day DESC, count DESC, cause, code, reason`,
  ).all(GATEWAY_CLIENT_DISCONNECTED_KIND, (options.since ?? new Date(0)).toISOString()) as GatewayDisconnectCount[];
}
