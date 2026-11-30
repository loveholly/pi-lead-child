// GET /v1/host/permissions（工单 #541）：macOS 的「本地网络」「其他 App 的数据」两项保护有没有拦住后台服务。
// 设置页「免沙箱」显示它。只读：daemon 在自己的进程里试一次（engine 的 host-permissions.ts），?refresh=1 重新试。
// Lead 从 get_runtime_health 读同一个函数的结果（仓库 AGENTS.md「UI Actions」：同一个函数，两个入口）。
import type { IncomingMessage, ServerResponse } from "node:http";
import { HOST_PROGRAM_NAME, type HostPermissions } from "@pi-lead-child/engine";
import type { HostPermissionsDto, Scope } from "@pi-lead-child/protocol";

export interface HostPermissionsRouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  json(status: number, value: unknown): void;
  requireAuth(scope: Scope): void;
  check(refresh: boolean): Promise<HostPermissions>;
}

const PATH = "/v1/host/permissions";

export function hostPermissionsDto(result: HostPermissions): HostPermissionsDto {
  return {
    platform: result.platform,
    checkedAt: result.checkedAt,
    program: HOST_PROGRAM_NAME,
    checks: result.checks.map((check) => ({ id: check.id, state: check.state, evidence: check.evidence, blocked: [...check.blocked] })),
  };
}

/** 不是这条路由时返回 false。 */
export async function handleHostPermissionsRoute(ctx: HostPermissionsRouteContext): Promise<boolean> {
  if (ctx.url.pathname !== PATH || ctx.req.method !== "GET") return false;
  ctx.requireAuth("tickets:view");
  const refresh = ctx.url.searchParams.get("refresh") === "1";
  ctx.json(200, { hostPermissions: hostPermissionsDto(await ctx.check(refresh)) });
  return true;
}
