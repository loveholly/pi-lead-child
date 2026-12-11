// The telemetry files under <data dir>/telemetry/ (docs/telemetry-design.md sections 4 and 6).
//
// - spans-YYYY-MM-DD.jsonl, the date is the local date (this Mac's time zone at that moment) when the trace ended. Times
//   inside the lines are UTC nanoseconds. Past 64 MB a day continues in spans-YYYY-MM-DD.1.jsonl, .2.jsonl, ...
// - The directory is 0700 and the files 0600, as the rest of the data directory.
// - Rotation deletes whole files, oldest first: files older than the kept days, then files until the total is under the
//   size limit. The file now being written is never deleted.
import { appendFileSync, chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export const TELEMETRY_DIR_NAME = "telemetry";
export const DAY_FILE_MAX_BYTES = 64 * 1024 * 1024;
const FILE_RE = /^spans-(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/;

export interface TelemetryFile {
  name: string;
  path: string;
  day: string;
  index: number;
  bytes: number;
}

/** The local date (YYYY-MM-DD) of a time, in this process's time zone. */
export function localDay(ms: number): string {
  const date = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** A local date moved by whole days (calendar arithmetic, independent of the time zone). */
export function shiftDay(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(Date.UTC(y!, m! - 1, d! + days));
  return date.toISOString().slice(0, 10);
}

export function telemetryFileName(day: string, index: number): string {
  return index === 0 ? `spans-${day}.jsonl` : `spans-${day}.${index}.jsonl`;
}

/** The telemetry files, oldest first. A missing directory has none. */
export function listTelemetryFiles(dir: string): TelemetryFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const files: TelemetryFile[] = [];
  for (const name of names) {
    const match = FILE_RE.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    let bytes = 0;
    try {
      bytes = statSync(path).size;
    } catch {
      continue;
    }
    files.push({ name, path, day: match[1]!, index: match[2] ? Number(match[2]) : 0, bytes });
  }
  return files.sort((a, b) => (a.day === b.day ? a.index - b.index : a.day < b.day ? -1 : 1));
}

export interface TelemetryWriterOptions {
  dir: string;
  localDay?: (ms: number) => string;
  maxFileBytes?: number;
}

/** Appends whole lines to the day's file. The only writer in the daemon. Failures are counted, never thrown. */
export class TelemetryWriter {
  readonly dir: string;
  private readonly day: (ms: number) => string;
  private readonly maxFileBytes: number;
  private current: { day: string; index: number; bytes: number } | null = null;
  failures = 0;
  // Called when a new file starts (rotation checks then).
  onNewFile: (() => void) | null = null;

  constructor(options: TelemetryWriterOptions) {
    this.dir = options.dir;
    this.day = options.localDay ?? localDay;
    this.maxFileBytes = options.maxFileBytes ?? DAY_FILE_MAX_BYTES;
  }

  /** The path of the file now being written, or null before the first line. */
  currentPath(): string | null {
    return this.current ? join(this.dir, telemetryFileName(this.current.day, this.current.index)) : null;
  }

  append(line: string, endMs: number): boolean {
    try {
      const day = this.day(endMs);
      const bytes = Buffer.byteLength(line) + 1;
      let target = this.current;
      let fresh = false;
      if (!target || target.day !== day) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const existing = listTelemetryFiles(this.dir).filter((file) => file.day === day).at(-1);
        target = existing ? { day, index: existing.index, bytes: existing.bytes } : { day, index: 0, bytes: 0 };
        fresh = true;
      }
      if (target.bytes > 0 && target.bytes + bytes > this.maxFileBytes) {
        target = { day, index: target.index + 1, bytes: 0 };
        fresh = true;
      }
      const path = join(this.dir, telemetryFileName(target.day, target.index));
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
      if (target.bytes === 0) chmodSync(path, 0o600);
      target.bytes += bytes;
      this.current = target;
      if (fresh) this.onNewFile?.();
      return true;
    } catch {
      this.failures += 1;
      return false;
    }
  }
}

export interface RotationLimits {
  days: number;
  maxTotalMb: number;
}

/**
 * Deletes whole files, oldest first: first every file older than the kept days (today counts as day 1), then files until
 * the total is at most the size limit. `keepPath` (the file being written) is never deleted. Returns the deleted names.
 */
export function rotateTelemetryFiles(dir: string, limits: RotationLimits, nowMs: number, options: {
  localDay?: (ms: number) => string; keepPath?: string | null;
} = {}): string[] {
  const today = (options.localDay ?? localDay)(nowMs);
  const oldestKept = shiftDay(today, -(limits.days - 1));
  const maxBytes = limits.maxTotalMb * 1024 * 1024;
  const deleted: string[] = [];
  const remove = (file: TelemetryFile): boolean => {
    if (options.keepPath && file.path === options.keepPath) return false;
    try {
      unlinkSync(file.path);
      deleted.push(file.name);
      return true;
    } catch {
      return false;
    }
  };
  const files = listTelemetryFiles(dir);
  const left: TelemetryFile[] = [];
  for (const file of files) {
    if (file.day < oldestKept && remove(file)) continue;
    left.push(file);
  }
  let total = left.reduce((sum, file) => sum + file.bytes, 0);
  for (const file of left) {
    if (total <= maxBytes) break;
    if (remove(file)) total -= file.bytes;
  }
  return deleted;
}
