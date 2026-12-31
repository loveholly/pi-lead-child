// 网关的连接记录（工单 #987）：每个配对客户端断开一次，写一条 gateway.client_disconnected 事件（store 的
// gateway-connections.ts）。用来回答「一天断了几次、为什么断」。
// 只留档，不交给 Lead：record 级，写入时就记处置；Lead 的输入跳过它（daemon 的 lead-input.ts）。
// payload 不写设备名和地址，只写 binding 的编号和种类。
import { Type, type Static } from "typebox";
import { registerEventKind } from "./events.ts";

export const GATEWAY_CLIENT_DISCONNECTED_KIND = "gateway.client_disconnected";

// 客户端放弃一个没有动静的连接时用的关闭码（client 的 abandonSocket）。原因写在 reason 里，例如 heartbeat timeout。
export const CLOSE_CLIENT_ABANDONED = 4000;

export const GATEWAY_DISCONNECT_CAUSES = [
  // 客户端自己正常关的（退出、关页面、换地址）。
  "client_closed",
  // 客户端觉得连接没有动静了，或者设备离线了。看 reason。
  "client_abandoned",
  // 连着两次 ping 都没有动静，网关断开的。
  "ping_timeout",
  // 设备的配对被撤销了，网关断开的。
  "binding_revoked",
  // daemon 正在停。
  "server_shutdown",
  // 没有关闭握手就断了（断网、进程被杀）。
  "connection_lost",
  // 别的关闭码。看 code。
  "other",
] as const;
export type GatewayDisconnectCause = typeof GATEWAY_DISCONNECT_CAUSES[number];

// WebSocket 的关闭原因最多 123 字节。
export const GATEWAY_CLOSE_REASON_MAX = 123;

export const GatewayDisconnectPayloadSchema = Type.Object({
  bindingId: Type.Integer({ minimum: 1 }),
  clientKind: Type.String({ maxLength: 40 }),
  // 关闭码和对方给的原因（RFC 6455）。没有关闭握手时是 1006 和空字符串。
  code: Type.Integer({ minimum: 0 }),
  reason: Type.String({ maxLength: GATEWAY_CLOSE_REASON_MAX }),
  cause: Type.Enum(GATEWAY_DISCONNECT_CAUSES),
  // 这个连接连了多久。
  connectedMs: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type GatewayDisconnectPayload = Static<typeof GatewayDisconnectPayloadSchema>;

/** 从关闭码看出原因。网关自己断开的（ping 超时、停机）由网关直接给，不走这里。 */
export function disconnectCauseOfCode(code: number): GatewayDisconnectCause {
  // 1005：对方关了，没给关闭码。
  if (code === 1000 || code === 1001 || code === 1005) return "client_closed";
  if (code === CLOSE_CLIENT_ABANDONED) return "client_abandoned";
  if (code === 4001) return "binding_revoked";
  if (code === 1006) return "connection_lost";
  return "other";
}

registerEventKind({
  kind: GATEWAY_CLIENT_DISCONNECTED_KIND,
  sources: ["system"],
  payload: GatewayDisconnectPayloadSchema,
  description: "一个配对客户端和网关的连接断开了：关闭码、原因、连了多久。",
});
