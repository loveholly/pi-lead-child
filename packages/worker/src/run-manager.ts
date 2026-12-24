import type { ExecutionTarget } from "@pi-lead-child/execution";
import type { AgentRuntime, RuntimeHandle } from "@pi-lead-child/runtime";

// Reservations cover asynchronous launch, including the gap before a PID exists.
// The Gateway owns the Run row. This map only knows about local processes.
export class RunManager implements ExecutionTarget {
  private readonly starting = new Set<number>();

  constructor(readonly workerId: string) {}

  private async launch(runId: number, start: () => Promise<RuntimeHandle>): Promise<RuntimeHandle> {
    if (this.starting.has(runId)) throw new Error("Duplicate worker launch");
    this.starting.add(runId);
    try { return await start(); }
    finally { this.starting.delete(runId); }
  }

  bind(runtime: AgentRuntime): AgentRuntime {
    return {
      id: runtime.id,
      capabilities: runtime.capabilities,
      profile: runtime.profile,
      start: request => this.launch(request.runId, () => runtime.start(request)),
      attach: runtime.attach && (request => this.launch(request.runId, () => runtime.attach!(request))),
      probe: runtime.probe?.bind(runtime),
      preflight: runtime.preflight?.bind(runtime),
    };
  }
}

const managers=new WeakMap<object, RunManager>();
export function localWorker(owner:object) {
  let manager=managers.get(owner);
  if (!manager) {
    manager=new RunManager("local");
    managers.set(owner,manager);
  }
  return manager;
}
