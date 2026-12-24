import type { AgentRuntime, RuntimeEvent, RuntimeHandle, RuntimeProcess } from "@pi-lead-child/runtime";

// The coordinator sees a runtime handle, never the worker's database or its transport.
// A remote target must project the launch request onto the portable wire contract.
export interface ExecutionTarget {
  readonly workerId: string;
  bind(runtime: AgentRuntime): AgentRuntime;
}

function waitForProcess(proc?: RuntimeProcess): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve();
    proc.once("exit", done);
    proc.once("error", done);
  });
}

// A runtime turn can finish before its process. Keep both lifetimes and avoid
// retaining one Promise.race callback per event on long-running sessions.
export class ExecutionStream {
  private readonly events: AsyncIterator<RuntimeEvent>;
  private wake?: () => void;
  private stopped = false;
  readonly processDone: Promise<void>;

  constructor(readonly handle: RuntimeHandle) {
    this.events = handle.events[Symbol.asyncIterator]();
    this.processDone = waitForProcess(handle.process);
  }

  get detached(): boolean { return this.stopped; }

  detach(): void {
    if (this.stopped || !this.handle.process?.detach) return;
    this.stopped = true;
    try { this.handle.process.detach(); }
    finally { this.wake?.(); }
  }

  async next(): Promise<IteratorResult<RuntimeEvent> | "detached"> {
    if (this.stopped) return "detached";
    if (this.wake) throw new Error("Concurrent execution stream reads");
    try {
      return await new Promise<IteratorResult<RuntimeEvent> | "detached">((resolve, reject) => {
        this.wake = () => resolve("detached");
        this.events.next().then(resolve, reject);
      });
    } finally {
      this.wake = undefined;
    }
  }
}
