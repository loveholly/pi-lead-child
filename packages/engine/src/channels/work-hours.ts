// 工作时间（工单 #739）：没提醒过用户的卡等了多久，只算工作时间。按本机时区算，对所有来源一样。

/** 一周里哪几天、每天从几点到几点算工作时间。days 用 Date.getDay() 的编号（0 是周日）；start、end 是从 0 点算起的分钟数。 */
export interface ChannelWorkHours {
  days: readonly number[];
  start: number;
  end: number;
}

/** 缺省的工作时间：周一到周五，9:00 到 19:00。 */
export const CHANNEL_DEFAULT_WORK_HOURS: ChannelWorkHours = { days: [1, 2, 3, 4, 5], start: 9 * 60, end: 19 * 60 };

/**
 * from 到 to 之间有多少毫秒落在工作时间里。hours 是 null 时全天都算（就是 to - from）。
 * 按本机时区逐天算：每天的工作时间段和 [from, to] 的重叠加起来。to 不晚于 from 时是 0。
 */
export function workingMsBetween(from: number, to: number, hours: ChannelWorkHours | null): number {
  if (!(to > from)) return 0;
  if (!hours) return to - from;
  const start = Math.max(0, Math.min(hours.start, 24 * 60));
  const end = Math.max(start, Math.min(hours.end, 24 * 60));
  if (end === start || !hours.days.length) return 0;
  let total = 0;
  const day = new Date(from);
  day.setHours(0, 0, 0, 0);
  while (day.getTime() < to) {
    if (hours.days.includes(day.getDay())) {
      const open = new Date(day);
      open.setHours(0, start, 0, 0);
      const close = new Date(day);
      close.setHours(0, end, 0, 0);
      const overlap = Math.min(close.getTime(), to) - Math.max(open.getTime(), from);
      if (overlap > 0) total += overlap;
    }
    day.setDate(day.getDate() + 1);
    day.setHours(0, 0, 0, 0);
  }
  return total;
}

/** 一段时间说成「4 小时 5 分钟」「12 分钟」「2 天 3 小时」。不到 1 分钟时是「不到 1 分钟」。 */
export function waitedText(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  const days = Math.floor(minutes / (24 * 60));
  const hours = Math.floor((minutes % (24 * 60)) / 60);
  const rest = minutes % 60;
  if (days) return hours ? `${days} 天 ${hours} 小时` : `${days} 天`;
  if (hours) return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
  return `${rest} 分钟`;
}
