// 进程停住的时间（工单「夜间挂起风暴」，2026-11-24；工单 #594，2026-11-28）。
//
// 那天夜里主人合上了笔记本。Mac 睡 8–17 分钟，醒几秒（DarkWake），再睡。每次醒来，daemon 的轮询看到的墙钟都跳了一大截：
// 就地预算按墙钟算，一轮 0 次工具调用的回合一醒就「就地做了 8 分多钟」，被红线停下；交接窗口（30 秒）在下一次睡眠里
// 过去，单元挂起；挂起的单元又叫醒 Lead 开一轮，这一轮又在睡眠里过了预算……一夜挂起了约 50 个单元。
// 日志里的证据：`[slow-sql] 486011 ms get: SELECT * FROM items WHERE id = ?` 和 `probe.main_lag lateMs=485963`，
// 和 pmset 的 `Entering Sleep state due to 'Maintenance Sleep' … 488 secs` 对得上。
//
// 这里只做一件事：轮询（和交接窗口的定时器）每次被叫到时报一下现在的时间；离上一次超过 thresholdMs，
// 多出来的那一段就是进程没在跑的时间，交给调度器（clock.gap），预算和交接窗口不算它。
// 主线程被同步的活卡住几秒以上也会这样算：那段时间 Lead 的这一轮同样没有往前走。
//
// 门槛（#594）：以前是 30 秒，27 秒的维护睡眠漏掉了，反复的短睡眠一次次算进了预算。现在缺省是轮询间隔的 2 倍、至少 5 秒。
// 没有改用「睡眠时不走的时钟」（performance.now、process.hrtime）：它们在 macOS 上睡眠时走不走取决于 libuv 用哪个系统时钟，
// 这台机器的沙箱里没法让 Mac 真的睡一次去实测；墙钟加上这里的检测，在两种情况下都对。
export const LEAD_CLOCK_GAP_MS_ENV = "PLC_LEAD_CLOCK_GAP_MS";
// 门槛的下限：轮询间隔很短（测试里 20 毫秒）时，平常几秒的卡顿也不算停住。
export const MIN_CLOCK_GAP_MS = 5_000;

/** 缺省的门槛：轮询间隔的 2 倍，至少 MIN_CLOCK_GAP_MS。 */
export function defaultClockGapMs(expectedMs: number): number {
  return Math.max(MIN_CLOCK_GAP_MS, 2 * Math.max(0, expectedMs));
}

/** 门槛：环境变量 PLC_LEAD_CLOCK_GAP_MS 给了正数时用它，否则用 defaultClockGapMs(expectedMs)。 */
export function clockGapThreshold(env: Record<string, string | undefined> = process.env, expectedMs = 3_000): number {
  const parsed = Number(env[LEAD_CLOCK_GAP_MS_ENV]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultClockGapMs(expectedMs);
}

export class ClockGapDetector {
  #last: number | null = null;
  readonly #thresholdMs: number;
  readonly #expectedMs: number;

  /** expectedMs：两次报到之间平常隔多久（轮询的间隔）。这一段算醒着的，不从预算里扣。 */
  constructor(options: { thresholdMs?: number; expectedMs: number }) {
    this.#expectedMs = Math.max(0, options.expectedMs);
    this.#thresholdMs = options.thresholdMs ?? defaultClockGapMs(this.#expectedMs);
  }

  /** 报到一次。返回进程停住了多久（毫秒）；没停住时为 0。时钟往回拨时不算。 */
  observe(now: number): number {
    const last = this.#last;
    if (last === null || now > last) this.#last = now;
    if (last === null) return 0;
    const delta = now - last;
    if (delta < this.#thresholdMs) return 0;
    return Math.max(0, delta - this.#expectedMs);
  }
}

/**
 * 醒着的时间（#594）：墙钟减去检测到的所有停住的时间。调度器（runtime.ts）、首字超时（stall-watch.ts）和 shadow 的时限
 * 都按它算。now() 先报到一次（check），所以按时间做判断之前，停住的那一段已经扣掉了，也已经告诉了调度器（onGap）。
 */
export class AwakeClock {
  readonly #detector: ClockGapDetector;
  readonly #wall: () => number;
  readonly #onGap: ((gapMs: number) => void) | null;
  #pausedMs = 0;

  constructor(options: { thresholdMs?: number; expectedMs: number; wall?: () => number; onGap?: (gapMs: number) => void }) {
    this.#detector = new ClockGapDetector(options);
    this.#wall = options.wall ?? Date.now;
    this.#onGap = options.onGap ?? null;
    this.#detector.observe(this.#wall());
  }

  /** 报到一次。停住过时记下这一段、告诉 onGap，返回它（毫秒）；没停住时为 0。 */
  check(): number {
    const gapMs = this.#detector.observe(this.#wall());
    if (gapMs <= 0) return 0;
    this.#pausedMs += gapMs;
    this.#onGap?.(gapMs);
    return gapMs;
  }

  /** 现在的醒着的时间（毫秒）。只用来算两次之间的差。 */
  now(): number {
    this.check();
    return this.#wall() - this.#pausedMs;
  }

  /** 到现在一共停住了多久。 */
  get pausedMs(): number {
    return this.#pausedMs;
  }
}
