// Only portable task data crosses this boundary. No spawn arguments, environment,
// local paths, credentials, approved tools or session handles.
export const WORKER_PROTOCOL = 2;
export const WORKER_FRAME_LIMIT = 16 * 1024 * 1024;

export function validWorkerId(id:unknown):id is string {
  return typeof id==="string" && id!=="local" && id.length<=200 &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id);
}

export interface WorkerCapabilities {
  platform: string;
  arch: string;
  runtime: string;
  model: string | null;
  capacity: number;
  ready: boolean;
  steering: boolean;
}

export interface PortableTask {
  ticket: { id: number; title: string; brief: string };
  checkpoint: { item: number; run: number; files: string[]; [key: string]: unknown };
  files: Record<string, string>;
}

export interface SegmentIdentity {
  key: string;
  run: number;
  epoch: number;
}

export interface SegmentUsage {
  mode:"delta"|"cumulative"; totalTokens:number; inputTokens:number; outputTokens:number;
  cacheReadTokens?:number; cacheWriteTokens?:number; costUsd:number|null;
}

export type SegmentEvent =
  | { type: "run.started" }
  | { type: "run.event"; kind: string; summary: string; usage?:SegmentUsage }
  | { type: "run.completed" | "run.failed"; summary: string; changes: Record<string, string> };

export type WorkerMessage =
  | { type: "worker.register"; version: number; worker: string; capabilities: WorkerCapabilities }
  | { type: "worker.heartbeat" }
  | { type: "worker.next" }
  | (SegmentIdentity & { type: "run.report"; seq: number; event: SegmentEvent });

export type Assignment = SegmentIdentity & {
  inference?: {api:"openai-completions"|"openai-responses"|"anthropic-messages"; model:string; token:string};
  type: "run.assign"; cancelled?:boolean; runtime: string; model: string | null; payload: PortableTask;
};

export type GatewayMessage =
  | (SegmentIdentity & {type:"run.cancel"})
  | { type: "worker.registered"; version: number }
  | { type: "worker.heartbeat" }
  | { type: "worker.idle" }
  | (SegmentIdentity & { type: "event.ack"; seq: number })
  | Assignment;

export function validWorkerCapabilities(value: unknown): value is WorkerCapabilities {
  const caps = value as WorkerCapabilities | null;
  return !!caps && [caps.arch, caps.platform, caps.runtime].every(v => typeof v === "string" && /^[a-zA-Z0-9_.-]{1,80}$/.test(v))
    && (caps.model === null || (typeof caps.model === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_.:/+-]{0,199}$/.test(caps.model)))
    && Number.isSafeInteger(caps.capacity) && caps.capacity > 0 && caps.capacity <= 64
    && typeof caps.ready === "boolean" && typeof caps.steering === "boolean";
}
