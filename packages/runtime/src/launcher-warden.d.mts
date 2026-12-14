// launcher-warden.mjs 的类型（工单 #696）。垫片直接用 node 运行 .mjs，测试经这份声明使用它。两边一起改。
export const TAG_ENV: "PLC_LAUNCH_TAG";
export const COMMAND_CHARS: number;
export const MAX_RECORDS: number;

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  cpuSeconds: number;
  started: string;
  command: string;
}

export interface EndedProcess {
  pid: number;
  command: string;
  cpuSeconds: number;
  reason: "cpu_limit" | "run_ended";
  signal: string;
  at: string;
}

export interface WardenState {
  rootPid: number;
  excludedPids: Set<number>;
  known: Set<string>;
  groups: Set<number>;
  tagged: Set<string>;
}

export function parseCpuTime(text: string): number | null;
export function parseProcessTable(stdout: string): ProcessRow[];
export function listProcesses(): Promise<ProcessRow[]>;
export function taggedProcesses(pids: number[], marker: string): Promise<Set<number>>;
export function ownedProcesses(rows: ProcessRow[], state: WardenState): ProcessRow[];
export function processCwds(pids: number[]): Promise<Map<number, string>>;
export function inside(path: string, dir: string): boolean;
export function usableWorkdir(dir: string | null | undefined, home?: string): boolean;

export interface WardenOptions {
  rootPid: number;
  tag: string;
  hostPid?: number | null;
  cpuLimitSeconds?: number | null;
  pollMs?: number;
  graceMs?: number;
  log?: (message: string) => void;
  list?: () => Promise<ProcessRow[]>;
  findTagged?: (pids: number[], marker: string) => Promise<Set<number>>;
  kill?: (pid: number, signal: NodeJS.Signals | 0) => boolean;
  workdir?: string | null;
  findCwds?: (pids: number[]) => Promise<Map<number, string>>;
  home?: string;
}

export interface Warden {
  start(): void;
  reap(): Promise<void>;
  readonly records: EndedProcess[];
  readonly omitted: number;
}

export function createWarden(options: WardenOptions): Warden;
