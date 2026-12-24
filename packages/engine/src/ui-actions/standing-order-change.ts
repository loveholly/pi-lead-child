// 撤销 Lead 在用户本人这一轮里代他放宽的一次常设指令修改（工单 #890）：交接说明（channel_handbook.update）、
// 自动代你处理（channel_policy.update）。「Lead 动态」里常设指令改了的那张卡上的「撤销」
// （POST /v1/actions/standing_order_change/<指令编号>@v<版本>/undo）和 Lead 的 perform_action 调同一个定义。
//   - 撤销就是回到这次修改以前的那一版（写一个新版本，内容等于上一版）。之后这条指令又改过的做不了。
//   - 你本人点：作者 user，直接生效。Lead 做：只在回滚更保守时生效（onlyTightens），放宽的拒绝。
//   - 只认作者 lead、档位 on_behalf 的版本（store 的 updateStandingOrderOnBehalfOfUser 写的）。
import {
  CHANNEL_HANDBOOK_RESOURCE, type StandingOrder,
} from "@pi-lead-child/protocol";
import {
  CHANNEL_HANDBOOK_ORDER_ID, getStandingOrder, proposeStandingOrderChange, publishGatewayEvent, rollbackStandingOrderByUser,
  StandingOrderChangeError,
} from "@pi-lead-child/store";
import { AVAILABLE, unavailable } from "../ticket-actions/types.js";
import { UiActionError, type UiActionDefinition, type UiActionTargetKind } from "./types.js";

// updateStandingOrderOnBehalfOfUser 写的批准人的开头。
export const ON_BEHALF_APPROVED_BY_PREFIX = "user via conversation turn ";

export interface StandingOrderChangeTarget {
  orderId: string;
  version: number;
  title: string;
  // 这条指令现在最新的版本。
  latestVersion: number;
}

/** 撤销按钮的编号：<指令编号>@v<版本>。 */
export function standingOrderChangeId(orderId: string, version: number): string {
  return `${orderId}@v${version}`;
}

const ID_PATTERN = /^([^@\s]{1,200})@v([1-9]\d{0,8})$/u;

export const STANDING_ORDER_CHANGE_TARGET: UiActionTargetKind<StandingOrderChangeTarget> = {
  type: "standing_order_change",
  label: "Lead 代你放宽的常设指令修改",
  idHint: "<指令编号>@v<版本>（Lead 动态卡上撤销按钮的编号，例如 channel.handbook@v3）",
  load(env, id) {
    const match = ID_PATTERN.exec(id);
    if (!match) return null;
    const orderId = match[1]!;
    const version = Number(match[2]);
    const order: StandingOrder | undefined = getStandingOrder(env.db, orderId, version);
    if (!order || order.author !== "lead" || !order.approvedBy?.startsWith(ON_BEHALF_APPROVED_BY_PREFIX)) return null;
    const latest = getStandingOrder(env.db, orderId);
    return { orderId, version, title: order.title, latestVersion: latest?.version ?? version };
  },
  name: (target) => `常设指令「${target.title}」v${target.version}`,
  describe: (target) => ({ ...target }),
};

export const STANDING_ORDER_CHANGE_ACTIONS = {
  undo: {
    target: "standing_order_change", id: "undo", label: "撤销代你放宽的修改", scope: "tickets:create",
    // 撤销放宽就是回到更严的上一版：只收紧，外部消息叫醒的一轮也能做。Lead 做时 run 里只接受更保守的回滚。
    permission: "lead_allowed", changesRules: true, onlyTightens: true, external: false, irreversible: false,
    where: "Lead 动态里这次修改的卡，或者设置里这条常设指令的历史",
    hint: "撤销你在用户这一轮里代他放宽的一次常设指令修改：回到上一版。之后这条指令又改过的做不了。用户说「刚才那个改回去」时用。",
    defaultReason: "撤销了 Lead 代你放宽的修改",
    available: (target) => {
      if (target.latestVersion !== target.version) return unavailable(`这条指令之后又改过（现在是 v${target.latestVersion}），不能自动撤销`);
      return target.version > 1 ? AVAILABLE : unavailable("这是这条指令的第一版，没有上一版可以回去");
    },
    run: (run) => {
      const { orderId, version } = run.target;
      const toVersion = version - 1;
      try {
        let written: { id: string; version: number };
        if (run.by.actor === "user") {
          written = rollbackStandingOrderByUser(run.db, { id: orderId, toVersion, resolvedBy: "user via Lead 动态", now: run.env.now }).order;
        } else {
          const proposed = proposeStandingOrderChange(run.db, { op: "rollback", id: orderId, toVersion, reason: run.reason }, { now: run.env.now });
          if (proposed.outcome !== "applied") {
            throw new UiActionError("forbidden", `回到 v${toVersion} 不比现在更保守（${proposed.plan.summary}），只有用户本人能在设置里回滚`);
          }
          written = proposed.written.order;
        }
        if (orderId === CHANNEL_HANDBOOK_ORDER_ID) {
          publishGatewayEvent(run.db, { type: "snapshot.required", requiredScope: "tickets:view", payload: { resource: CHANNEL_HANDBOOK_RESOURCE } });
        }
        return { order: { id: written.id, version: written.version }, restored: toVersion };
      } catch (error) {
        if (error instanceof StandingOrderChangeError) {
          throw new UiActionError(error.code === "invalid_request" ? "invalid_input" : error.code === "conflict" ? "stale" : error.code, error.message);
        }
        throw error;
      }
    },
    forLead: (_run, result) => ({ result: "undone", ...(result as Record<string, unknown>) }),
    detail: (run, result) => ({ orderId: run.target.orderId, undoneVersion: run.target.version, order: (result as { order: unknown }).order }),
  },
} satisfies Record<string, UiActionDefinition<StandingOrderChangeTarget, any>>;
