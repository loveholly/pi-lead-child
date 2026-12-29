const UNIT = "(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hours?)";
const RETRY_AFTER: Array<{ pattern: RegExp; unit?: string }> = [
  // pi-ai 在服务端要的等待超过上限时这样报错（utils/provider-retry.ts）。
  { pattern: /server requested (\d+(?:\.\d+)?)s retry delay/i, unit: "s" },
  // OpenAI 的「Please try again in 20s」，Codex 的「Try again in ~5 min」。
  { pattern: new RegExp(`try again in ~?\\s*(\\d+(?:\\.\\d+)?)\\s*${UNIT}\\b`, "i") },
  { pattern: /resets?[_ ]in[_ ]seconds["']?\s*[:=]\s*(\d+(?:\.\d+)?)/i, unit: "s" },
  { pattern: new RegExp(`resets? (?:in|after) (\\d+(?:\\.\\d+)?)\\s*${UNIT}\\b`, "i") },
  { pattern: new RegExp(`retry[-_ ]after["']?\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)\\s*${UNIT}?`, "i"), unit: "s" },
];

function unitMs(unit: string): number {
  const value = unit.toLowerCase();
  if (value === "ms" || value.startsWith("milli")) return 1;
  if (value.startsWith("h")) return 3_600_000;
  if (value.startsWith("m")) return 60_000;
  return 1_000;
}

// 服务端在错误里给的恢复时间（毫秒）。没给时返回 null。
export function leadModelRetryAfterMs(raw: string, now = Date.now()): number | null {
  // A clock without a date refers to the next occurrence in the stated time zone.
  const clock = /\b(?:not asked again before|retry at|resets? at)\s+([01]?\d|2[0-3]):([0-5]\d)\s+UTC(?:([+-])(\d{1,2})(?::([0-5]\d))?)?(?![\w+:-])/i.exec(raw);
  if (clock) {
    const offset = Number(clock[4] ?? 0) * 60 + Number(clock[5] ?? 0);
    if (offset > 14 * 60) return null;
    const minute = Number(clock[1]) * 60 + Number(clock[2]) - (clock[3] === "-" ? -offset : offset);
    const day = 86_400_000;
    const wait = (minute * 60_000 - now % day + 2 * day) % day;
    // A response near the minute boundary must not postpone recovery by an entire day.
    return wait > day - 60_000 ? 0 : wait;
  }
  for (const { pattern, unit } of RETRY_AFTER) {
    const match = pattern.exec(raw);
    if (!match) continue;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount < 0) continue;
    return Math.round(amount * unitMs(match[2] ?? unit ?? "s"));
  }
  return null;
}
