// 模型请求不出字时中止（工单 #594，2026-11-28 夜里）。
//
// Mac 合盖、DarkWake 期间，Lead 系统单元和 shadow 的模型请求拿到 HTTP 200 以后一个字都不回。以前只在等第一段输出过慢时
// 记一条 stage_slow，不中止：这一步一直挂着，只能等就地预算的红线停下，再交接、挂起，挂起的单元越积越多。
// 现在一步有两个门槛，都按醒着的时间算（clock-gap.ts 的 AwakeClock，睡着的时间不算）：
//   · 首字：请求发出以后过了 firstOutputMs 还没有第一段输出（B1 加 B2）。经过代理时响应头要等模型想完才回，所以从请求发出
//     算起，门槛留够余量：缺省 120 秒。2026-11-10 到 11-29 的 7,224 步里，第一段输出 p99 是 34 秒，超过 120 秒的 3 步
//     （121、125、143 秒，没有扣掉睡眠）。它比就地预算（150 秒）短：不出字的一步先在这里停下，不走红线交接。
//   · 流中断：有了输出以后，相邻两段之间过了 streamIdleMs 没有新的输出。同一批步里最长的间隔是 32 秒，缺省 60 秒。
// 到了门槛只报一次（onStall），由调用方中止：Lead 经过调度器（stage_timeout），shadow 直接中止它的会话。
import { DEFAULT_LOCALE, type Locale } from "@pi-lead-child/protocol";
import { stallMessages } from "./stall-watch.messages.js";

export const LEAD_FIRST_OUTPUT_TIMEOUT_MS_ENV = "PLC_LEAD_FIRST_OUTPUT_TIMEOUT_MS";
export const LEAD_STREAM_IDLE_TIMEOUT_MS_ENV = "PLC_LEAD_STREAM_IDLE_TIMEOUT_MS";
export const DEFAULT_FIRST_OUTPUT_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 60_000;
// 多久看一次。门槛很短（测试里几百毫秒）时看得更勤。
const MAX_CHECK_MS = 5_000;

export interface StallLimits {
  firstOutputMs: number;
  streamIdleMs: number;
}

function positive(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function stallLimitsFromEnv(env: Record<string, string | undefined> = process.env): StallLimits {
  return {
    firstOutputMs: positive(env[LEAD_FIRST_OUTPUT_TIMEOUT_MS_ENV], DEFAULT_FIRST_OUTPUT_TIMEOUT_MS),
    streamIdleMs: positive(env[LEAD_STREAM_IDLE_TIMEOUT_MS_ENV], DEFAULT_STREAM_IDLE_TIMEOUT_MS),
  };
}

/** 一步不出字了：卡在哪个阶段（B1 还没有响应头，B2 有了响应头、没有输出，C 输出停了）、醒着等了多久、门槛。 */
export interface ModelStall {
  stage: "B1" | "B2" | "C";
  waitedMs: number;
  thresholdMs: number;
}

// 这一轮失败的原文（回合记录、顶栏的技术详情、日志），按写入时用户选的语言写（stall-watch.messages.ts）。括号里的部分不翻译：
// model_no_response 让 daemon 认出它（isModelNoResponse）；「timed out」让 daemon 先探一次网络（protocol 的 isLeadTransportFailure）：
// 断网时按断网处理，网是通的就是模型服务的问题。
export const MODEL_NO_RESPONSE_CODE = "model_no_response";

export function modelNoResponseError(stall: ModelStall, locale: Locale = DEFAULT_LOCALE): string {
  const m = stallMessages(locale);
  const seconds = Math.round(stall.waitedMs / 1_000);
  const what = stall.stage === "C" ? m.streamIdle(seconds) : m.firstOutput(seconds);
  return `${what} (${MODEL_NO_RESPONSE_CODE}, stage_timeout:${stall.stage}, model response timed out)`;
}

/**
 * 一个字都没出、被红线停下的一轮记成失败时的原文（#594）。不带「timed out」：模型请求一直挂着，红线才停下它，
 * 这不是网络断了（首字超时会先探网络）。
 */
export function emptyRedLineTurnError(locale: Locale = DEFAULT_LOCALE): string {
  return `${stallMessages(locale).emptyRedLine} (${MODEL_NO_RESPONSE_CODE}, red_line)`;
}

/** 这次失败是不是「模型无响应」（首字超时、流中断，或者一个字都没出就被红线停下）。 */
export function isModelNoResponse(raw: string): boolean {
  return raw.includes(`(${MODEL_NO_RESPONSE_CODE},`);
}

export class StallWatch {
  readonly #limits: StallLimits;
  readonly #awakeNow: () => number;
  readonly #onStall: (stall: ModelStall) => void;
  readonly #checkMs: number;
  #requestAt: number | null = null;
  #responded = false;
  #lastOutputAt: number | null = null;
  #fired = false;
  #timer: ReturnType<typeof setInterval> | null = null;

  constructor(options: { limits: StallLimits; awakeNow: () => number; onStall: (stall: ModelStall) => void; checkMs?: number }) {
    this.#limits = options.limits;
    this.#awakeNow = options.awakeNow;
    this.#onStall = options.onStall;
    const shortest = Math.min(options.limits.firstOutputMs, options.limits.streamIdleMs);
    this.#checkMs = options.checkMs ?? Math.max(10, Math.min(MAX_CHECK_MS, Math.floor(shortest / 4)));
  }

  /** 这一步的模型请求发出了：开始等第一段输出。 */
  request(): void {
    this.#requestAt = this.#awakeNow();
    this.#responded = false;
    this.#lastOutputAt = null;
    this.#fired = false;
    this.#arm();
  }

  /** 拿到了响应头。 */
  response(): void {
    this.#responded = true;
  }

  /** 来了一段输出。 */
  output(): void {
    if (this.#requestAt === null) return;
    this.#lastOutputAt = this.#awakeNow();
  }

  /** 这一步的回答结束了（或者这一步结束了）：不再看。 */
  end(): void {
    this.#requestAt = null;
    this.#lastOutputAt = null;
    this.#disarm();
  }

  dispose(): void {
    this.end();
  }

  /** 现在看一次。到了门槛时报一次（onStall）并停下，返回它；没到时为 null。 */
  check(): ModelStall | null {
    if (this.#requestAt === null || this.#fired) return null;
    const now = this.#awakeNow();
    const stall: ModelStall | null = this.#lastOutputAt === null
      ? now - this.#requestAt >= this.#limits.firstOutputMs
        ? { stage: this.#responded ? "B2" : "B1", waitedMs: now - this.#requestAt, thresholdMs: this.#limits.firstOutputMs }
        : null
      : now - this.#lastOutputAt >= this.#limits.streamIdleMs
        ? { stage: "C", waitedMs: now - this.#lastOutputAt, thresholdMs: this.#limits.streamIdleMs }
        : null;
    if (!stall) return null;
    this.#fired = true;
    this.#disarm();
    this.#onStall(stall);
    return stall;
  }

  #arm(): void {
    this.#disarm();
    this.#timer = setInterval(() => {
      try { this.check(); } catch { /* 报的人出错不影响别的 */ }
    }, this.#checkMs);
    this.#timer.unref?.();
  }

  #disarm(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
  }
}
