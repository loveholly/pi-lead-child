// 机器维护唤醒（DarkWake）时不开不急的系统单元（工单 #597，2026-11-29；调查见 #593）。
//
// Mac 合盖时会反复短暂醒来做维护：醒约 10 秒，睡约 27 秒，或者睡约 15 分钟。11-28 夜里，daemon 的轮询在每次维护唤醒里
// 都把 Lead 叫起来跑摘要、挂起单元的提醒、攒着的系统事件。网络出口不对时请求卡住，挂起的单元越积越多。
// #594 修了首字超时和计时扣除睡眠（lead 的 scheduler/clock-gap.ts）。这里补最后一环：维护唤醒期间这几类单元先不开，
// 等机器真正醒来再跑。
//
// 怎么判断：问 `pmset -g systemstate`。它打印系统现在的能力（IOPMrootDomain 的 system capabilities），例如
//   Current System Capabilities are: CPU Graphics Audio Network
// 真正醒着时有 Graphics；维护唤醒只开 CPU（常常还有 Network、Disk），没有 Graphics。macOS 自己就是用这个区分
// DarkWake 和 FullWake 的（pmset -g log 里的「DarkWake to FullWake」）。
// 为什么不用别的：
//   · 墙钟跳变（clock-gap.ts）只说明进程刚停过，分不出这次醒来是维护还是用户开了盖；真正醒来前也有一次跳变。
//   · 显示器的电源状态（IODisplayWrangler）在 Apple Silicon 上不一定有，用户只是让屏幕睡了时也是「关」。
//   · pmset -g assertions 的 UserIsActive 有 10 分钟的超时，用户离开电脑后它也会掉到 0，会把醒着的机器误判成维护唤醒。
// 代价：一次 pmset 约 12 毫秒。只在一个不急的单元真要开的时候问，结果缓存 5 秒（墙钟算：睡了一觉以后缓存一定过期）。
// 异步问（execFile 带 2 秒超时）：daemon 进程里不等子进程，不阻塞事件循环（lead-scheduler spec P0，
// host-isolation-architecture.test.ts）。还没答复时算 checking：不急的单元先不开，也不记推迟；答复以后调 onSettled，
// daemon 马上再派发一次，不等下一次轮询。
//
// 判断不出来（不是 macOS、pmset 失败或超时、输出看不懂）时按「醒着」处理，行为和以前一样。
// 环境变量 PLC_DARKWAKE_DEFER=off 关掉这项判断。
import { execFile } from "node:child_process";
import { schedulerLine } from "@pi-lead-child/lead";

/** full：真正醒着；maintenance：维护唤醒（DarkWake）；unknown：判断不出来。 */
export type WakeState = "full" | "maintenance" | "unknown";
/** 探测的结果，加上 checking：正在问 pmset，还没答复。 */
export type ProbedWakeState = WakeState | "checking";

export const DARKWAKE_DEFER_ENV = "PLC_DARKWAKE_DEFER";
export const WAKE_STATE_TTL_MS = 5_000;
const PMSET_TIMEOUT_MS = 2_000;

/** 读 `pmset -g systemstate` 的输出。 */
export function parseSystemState(text: string): WakeState {
  const line = text.split("\n").find((row) => row.trim().startsWith("Current System Capabilities are:"));
  if (!line) return "unknown";
  const capabilities = line.slice(line.indexOf(":") + 1).trim().split(/\s+/u).filter(Boolean);
  if (capabilities.includes("Graphics")) return "full";
  if (capabilities.includes("CPU")) return "maintenance";
  return "unknown";
}

function runPmset(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("/usr/bin/pmset", ["-g", "systemstate"], { encoding: "utf8", timeout: PMSET_TIMEOUT_MS }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/**
 * 现在机器是不是维护唤醒。不是 macOS、或者 PLC_DARKWAKE_DEFER=off 时总是 unknown，不问 pmset。
 * 缓存过期时在后台问一次，这时返回 checking；答复以后记进缓存，调 onSettled。
 * run 返回 pmset 的输出（测试替换它）；失败、超时或者输出看不懂时算 unknown。同一时间只问一次。
 */
export function createWakeStateProbe(options: {
  platform?: string; env?: Record<string, string | undefined>; run?: () => Promise<string>; now?: () => number; ttlMs?: number;
  onSettled?: (state: WakeState) => void;
} = {}): () => ProbedWakeState {
  const env = options.env ?? process.env;
  if ((options.platform ?? process.platform) !== "darwin" || env[DARKWAKE_DEFER_ENV] === "off") return () => "unknown";
  const run = options.run ?? runPmset;
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? WAKE_STATE_TTL_MS;
  let cached: { at: number; state: WakeState } | null = null;
  let asking = false;
  const settle = (state: WakeState): void => {
    cached = { at: now(), state };
    asking = false;
    try {
      options.onSettled?.(state);
    } catch {
      // 回调出错不影响缓存。
    }
  };
  return () => {
    const at = now();
    // 时钟往回拨时也重新问。
    if (cached && at >= cached.at && at - cached.at < ttlMs) return cached.state;
    if (!asking) {
      asking = true;
      let started: Promise<string>;
      try {
        started = run();
      } catch (error) {
        started = Promise.reject(error);
      }
      void started.then((text) => parseSystemState(text), () => "unknown" as const).then(settle, () => settle("unknown"));
    }
    return "checking";
  };
}

/** 维护唤醒时推迟的单元：摘要、挂起单元的提醒、攒着的系统事件（例如 attention）。 */
export type DeferrableUnit = "digest" | "suspended" | "events";

/**
 * 维护唤醒时也照常交给 Lead 的事件：interrupt 级（用户设的提醒），blocker（包括等审批的子 agent），到点的定时器
 * （有人定了这个时间），交回的 L0/L1 结果（用户或外部的人在等）。外部的人的消息、到点的提醒和用户设的跟进在
 * wakeForEvents 前面就单独开了一轮，到不了这里；这里再兜一次。
 */
export function runsDuringMaintenanceWake(event: { level: string | null; kind: string }, handoffLane: number): boolean {
  return event.level === "interrupt" || event.kind === "inbox.blocker" || event.kind === "timer.fired" || handoffLane <= 1;
}

export interface DeferralRecord extends Record<string, string | number | boolean | null> {
  unitId: string;
  unit: DeferrableUnit;
  reason: "maintenance_wake";
  pending: number;
  since: string;
}

/**
 * 推迟的判断和留档。一段维护唤醒从第一次看到 maintenance 开始，到看到别的状态为止：中间机器可能睡醒很多次，
 * daemon 看不到它睡着的时候，所以合盖的一整夜通常是一段。每种单元在一段里第一次推迟时写一条事件
 * （scheduler.deferred，record 级），之后只记日志；不然 3 秒一次的轮询会写满事件日志。
 */
export class MaintenanceWakeGate {
  readonly #state: () => ProbedWakeState;
  readonly #record: (payload: DeferralRecord) => void;
  readonly #log: (line: string) => void;
  readonly #now: () => number;
  #episode: { id: string; since: number; counts: Map<DeferrableUnit, number> } | null = null;

  constructor(options: { state: () => ProbedWakeState; record: (payload: DeferralRecord) => void; log: (line: string) => void; now?: () => number }) {
    this.#state = options.state;
    this.#record = options.record;
    this.#log = options.log;
    this.#now = options.now ?? Date.now;
  }

  /**
   * 这个不急的单元现在要开：维护唤醒时返回 true（推迟），否则 false（照常开）。pending 是在等的事有几件。
   * 还在问 pmset（checking）时也返回 true，但不算推迟、不记事件：答复以后 daemon 马上再派发一次。
   */
  holds(unit: DeferrableUnit, pending: number): boolean {
    const state = this.#state();
    if (state === "checking") return true;
    if (state !== "maintenance") {
      this.#end(state);
      return false;
    }
    const now = this.#now();
    if (!this.#episode) {
      this.#episode = { id: `darkwake_${now.toString(36)}`, since: now, counts: new Map() };
      this.#log(schedulerLine("darkwake.start", { episode: this.#episode.id }));
    }
    const episode = this.#episode;
    const count = (episode.counts.get(unit) ?? 0) + 1;
    episode.counts.set(unit, count);
    if (count === 1) {
      this.#log(schedulerLine("darkwake.defer", { episode: episode.id, unit, pending }));
      try {
        this.#record({ unitId: episode.id, unit, reason: "maintenance_wake", pending, since: new Date(episode.since).toISOString() });
      } catch (error) {
        this.#log(`darkwake: could not record the deferral: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return true;
  }

  /** 现在是不是在一段维护唤醒里（最近一次判断的结果）。 */
  get deferring(): boolean {
    return this.#episode !== null;
  }

  #end(state: WakeState): void {
    const episode = this.#episode;
    if (!episode) return;
    this.#episode = null;
    const deferred = [...episode.counts].map(([unit, count]) => `${unit}:${count}`).join(",");
    this.#log(schedulerLine("darkwake.end", { episode: episode.id, state, deferred, heldMs: this.#now() - episode.since }));
  }
}
