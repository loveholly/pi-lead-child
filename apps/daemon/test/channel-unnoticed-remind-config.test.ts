// config.json 的 channels.unnoticedCardRemind（工单 #739）：没提醒过用户的卡等多久交给 Lead，工作时间怎么算。
// 没写时交给 hub 的缺省（30 分钟，周一到周五 9:00–19:00）；写对的项换算好；写错的项日志里说一句，那一项用缺省。
import { describe, expect, it } from "vitest";
import { CHANNEL_DEFAULT_WORK_HOURS } from "@pi-lead-child/engine";
import { unnoticedCardRemind } from "../src/channels.js";

describe("channels.unnoticedCardRemind", () => {
  it("leaves the hub defaults when the config does not set it", () => {
    const logs: string[] = [];
    expect(unnoticedCardRemind(undefined, (line) => logs.push(line))).toEqual({});
    expect(unnoticedCardRemind({}, (line) => logs.push(line))).toEqual({});
    expect(logs).toEqual([]);
  });

  it("turns minutes and HH:MM working hours into the hub's option", () => {
    expect(unnoticedCardRemind({ unnoticedCardRemind: { minutes: 45, workHours: { days: [1, 2, 3, 4, 5, 6], start: "08:30", end: "20:00" } } }, () => {}))
      .toEqual({ unnoticedRemind: { afterMs: 45 * 60_000, workHours: { days: [1, 2, 3, 4, 5, 6], start: 8 * 60 + 30, end: 20 * 60 } } });
    expect(unnoticedCardRemind({ unnoticedCardRemind: { workHours: false } }, () => {})).toEqual({ unnoticedRemind: { workHours: null } });
  });

  it("logs and uses the default for each item that is wrong", () => {
    const logs: string[] = [];
    const parsed = unnoticedCardRemind({ unnoticedCardRemind: { minutes: -5, workHours: { days: [9], start: "9am", end: "19:00" } } }, (line) => logs.push(line));
    expect(parsed).toEqual({ unnoticedRemind: { workHours: CHANNEL_DEFAULT_WORK_HOURS } });
    expect(logs).toEqual([
      expect.stringContaining("minutes"), expect.stringContaining("days"), expect.stringContaining("start"),
    ]);
    const backwards: string[] = [];
    expect(unnoticedCardRemind({ unnoticedCardRemind: { workHours: { start: "19:00", end: "09:00" } } }, (line) => backwards.push(line)))
      .toEqual({ unnoticedRemind: { workHours: CHANNEL_DEFAULT_WORK_HOURS } });
    expect(backwards).toEqual([expect.stringContaining("ends before it starts")]);
  });
});
