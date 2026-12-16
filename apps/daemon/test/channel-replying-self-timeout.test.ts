// config.json 的 channels.replyingSelfTimeoutHours（工单 #729）：卡停在「你在来源里回复过」以后多久自动结束。
// 没写时交给 hub 的缺省（24 小时）；写了正数时换算成毫秒；不是正数时日志里说一句，也用缺省。
import { describe, expect, it } from "vitest";
import { replyingSelfTimeout } from "../src/channels.js";

describe("channels.replyingSelfTimeoutHours", () => {
  it("leaves the hub default when the config does not set it", () => {
    const logs: string[] = [];
    expect(replyingSelfTimeout(undefined, (line) => logs.push(line))).toEqual({});
    expect(replyingSelfTimeout({}, (line) => logs.push(line))).toEqual({});
    expect(logs).toEqual([]);
  });

  it("turns a positive number of hours into milliseconds", () => {
    expect(replyingSelfTimeout({ replyingSelfTimeoutHours: 6 }, () => {})).toEqual({ replyingSelfTimeoutMs: 6 * 60 * 60_000 });
    expect(replyingSelfTimeout({ replyingSelfTimeoutHours: 0.5 }, () => {})).toEqual({ replyingSelfTimeoutMs: 30 * 60_000 });
  });

  it("logs and uses the default for a value that is not a positive number", () => {
    for (const value of [0, -3, Number.NaN, "24" as unknown as number]) {
      const logs: string[] = [];
      expect(replyingSelfTimeout({ replyingSelfTimeoutHours: value }, (line) => logs.push(line))).toEqual({});
      expect(logs).toEqual([expect.stringContaining("replyingSelfTimeoutHours")]);
    }
  });
});
