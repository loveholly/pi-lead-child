// macOS 的隐私保护有没有拦住后台服务（工单 #541）的线上契约：GET /v1/host/permissions。
// - 两项：local_network（「本地网络」，连局域网报 No route to host）和 app_data（「其他 App 的数据」，读别的 App 的数据目录
//   报 Operation not permitted）。daemon 在自己的进程里实际试一次（engine 的 host-permissions.ts），结果缓存 5 分钟，
//   ?refresh=1 重新试。
// - 只读，没有操作：打开权限只能由用户在这台 Mac 的「系统设置」里做。设置页「免沙箱」显示它；Lead 从 get_runtime_health 读同一份。
// 这个文件不 import index.ts（index.ts 从这里 re-export，反过来会循环）。
import { Type, type Static, type TProperties } from "typebox";

const StrictObject = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });

export const HOST_PERMISSION_IDS = ["local_network", "app_data"] as const;
export type HostPermissionIdDto = (typeof HOST_PERMISSION_IDS)[number];

export const HostPermissionCheckDtoSchema = StrictObject({
  id: Type.Union([Type.Literal("local_network"), Type.Literal("app_data")]),
  // granted 没被拦；denied 被拦；unknown 说不准（不是 macOS、没有网关、超时）。
  state: Type.Union([Type.Literal("granted"), Type.Literal("denied"), Type.Literal("unknown")]),
  // 试的结果原文，例如「connect 192.168.1.1:53 → EHOSTUNREACH」。
  evidence: Type.String(),
  // app_data 被拦住的目录，相对 ~/Library/Application Support，例如 Google/Chrome。
  blocked: Type.Array(Type.String()),
});
export type HostPermissionCheckDto = Static<typeof HostPermissionCheckDtoSchema>;

export const HostPermissionsDtoSchema = StrictObject({
  platform: Type.String(),
  checkedAt: Type.String(),
  // 在「系统设置 → 隐私与安全性」的列表里要打开的那一项的名字。
  program: Type.String(),
  checks: Type.Array(HostPermissionCheckDtoSchema),
});
export type HostPermissionsDto = Static<typeof HostPermissionsDtoSchema>;

export const HostPermissionsResponseSchema = StrictObject({ hostPermissions: HostPermissionsDtoSchema });
export type HostPermissionsResponse = Static<typeof HostPermissionsResponseSchema>;
