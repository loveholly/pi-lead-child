import { createHash, randomBytes } from "node:crypto";
import {
  redactSecretText, validWorkerId, validWorkerCapabilities, WORKER_FRAME_LIMIT,
  type SegmentUsage, type SegmentIdentity, type Assignment, type PortableTask, type WorkerCapabilities, type WorkerMessage,
} from "@pi-lead-child/protocol";
import { emptyRunUsage, runUsageBreakdown } from "./runtime-events.js";
import { getRun, updateRun } from "./runs.js";
import type { Db } from "./db.js";

type WorkerRow = { id: string; capabilities: string | null; seen_at: number | null };
type Segment = {
  id: string; worker: string; run_id: number; epoch: number; last_seq: number;
  state: string; input: string | null; output: string | null; runtime: string; model: string | null;
};
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export function enrollWorker(db: Db, id: string, digest: string, gatewayModel?: string) {
  if (!validWorkerId(id) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error("target");
  }
  db.transaction(()=>{
    if(id==="mac-worker")db.prepare("DELETE FROM kv WHERE key='ssh.desktop-model'").run();
    db.prepare("INSERT INTO worker_nodes(id,token_hash) VALUES (?,?)").run(id,digest);
    if (gatewayModel!==undefined) {
      if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_][a-zA-Z0-9_.:/+-]{0,180}$/.test(gatewayModel)) throw new Error("model");
      db.prepare("INSERT INTO worker_model_grants(worker,model) VALUES(?,?)").run(id,gatewayModel);
    }
  }).immediate();
}

export type DesktopModel={source:"local"|"gateway";model:string};
export function desktopModel(db:Db):DesktopModel|undefined {
  const row=db.prepare("SELECT value FROM kv WHERE key='ssh.desktop-model'").get() as {value:string}|undefined;
  return row && JSON.parse(row.value);
}

// Switching a device must never redirect an assigned segment or another worker.
export function setDesktopModel(db:Db,choice:DesktopModel) {
  if(!["local","gateway"].includes(choice.source) || !/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_][a-zA-Z0-9_.:/+-]{0,180}$/.test(choice.model))throw new Error("model");
  db.transaction(()=>{
    if(db.prepare("SELECT 1 FROM execution_segments WHERE worker='mac-worker' AND state IN ('queued','assigned','running')").get())throw new Error("busy");
    if(!db.prepare("UPDATE worker_nodes SET seen_at=NULL,capabilities=NULL WHERE id='mac-worker'").run().changes)throw new Error("target");
    db.prepare("DELETE FROM worker_model_grants WHERE worker='mac-worker'").run();
    if(choice.source==="gateway")db.prepare("INSERT INTO worker_model_grants(worker,model) VALUES ('mac-worker',?)").run(choice.model);
    db.prepare("INSERT OR REPLACE INTO kv(key,value,updated_at) VALUES ('ssh.desktop-model',?,datetime('now'))").run(JSON.stringify(choice));
  }).immediate();
}

export function workerModel(db:Db,id:string):string|undefined {
  return (db.prepare("SELECT model FROM worker_model_grants WHERE worker=?").get(id) as {model:string}|undefined)?.model;
}

export function authorizeInference(db:Db,key:string,token:string,consume:boolean):string|undefined {
  if (!/^[a-f0-9]{64}$/.test(token)) return;
  const row=db.prepare(`SELECT s.model FROM execution_segments s
    JOIN segment_model_grants g ON g.segment=s.id
    JOIN worker_model_grants w ON w.worker=s.worker AND w.model=s.model
    JOIN runs r ON r.id=s.run_id JOIN items i ON r.item_id=i.id
    WHERE s.id=? AND g.token_hash=? AND g.calls<64 AND g.expires_at>?
    AND NOT EXISTS (SELECT 1 FROM segment_cancellations WHERE segment=s.id)
    AND s.state IN ('assigned','running') AND r.state='paused' AND i.stage='active'
    AND (i.token_budget IS NULL OR i.total_tokens<i.token_budget)
    AND (i.cost_budget_usd IS NULL OR i.total_cost_usd<i.cost_budget_usd)`).get(key,hash(token),Date.now()) as {model:string}|undefined;
  if (row && consume) db.prepare("UPDATE segment_model_grants SET calls=calls+1 WHERE segment=?").run(key);
  return row?.model;
}

export function workerForToken(db: Db, token: string | null): string | undefined {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
  return (db.prepare("SELECT id FROM worker_nodes WHERE token_hash=?").get(hash(token)) as {id:string}|undefined)?.id;
}

export function workerPresence(db: Db, id: string, capabilities?: WorkerCapabilities) {
  if (capabilities && !validWorkerCapabilities(capabilities)) throw new Error("Invalid capabilities");
  const encoded = capabilities ? JSON.stringify({
    runtime: capabilities.runtime, model: capabilities.model, ready: capabilities.ready,
    platform: capabilities.platform, arch: capabilities.arch, capacity: capabilities.capacity, steering: capabilities.steering,
  }) : null;
  if (!db.prepare("UPDATE worker_nodes SET seen_at=?, capabilities=COALESCE(?,capabilities) WHERE id=?")
      .run(Date.now(), encoded, id).changes) throw new Error("Unknown worker");
}

export function workerNodes(db: Db) {
  return (db.prepare("SELECT id,capabilities,seen_at FROM worker_nodes ORDER BY id").all() as WorkerRow[]).map(row => {
    const capabilities = row.capabilities ? JSON.parse(row.capabilities) as WorkerCapabilities : undefined;
    const online = !!row.seen_at && Date.now() - row.seen_at < 30000 && Date.now() >= row.seen_at;
    return {target:row.id, managed:!!workerModel(db,row.id), transport:"worker" as const, ready:online && !!capabilities?.ready, online, capabilities};
  });
}

export function revokeWorker(db: Db, id: string) {
  if (db.prepare("SELECT 1 FROM execution_segments WHERE worker=? AND state!='returned'").get(id)) throw new Error("busy");
  db.prepare("DELETE FROM worker_nodes WHERE id=?").run(id);
  if(id==="mac-worker")db.prepare("DELETE FROM kv WHERE key='ssh.desktop-model'").run();
}

function currentRun(db: Db, item: number, run: number) {
  return db.prepare(`SELECT r.runtime,r.model FROM runs r JOIN items i ON r.item_id=i.id
    WHERE r.id=? AND r.item_id=? AND r.role='executor' AND r.purpose='execution' AND i.stage='active'
      AND r.state IN ('running','paused') AND NOT EXISTS(SELECT 1 FROM runs WHERE item_id=? AND id>?)`)
    .get(run,item,item,run) as {runtime:string;model:string|null} | undefined;
}

export function matchWorker(db: Db, worker: string, item: number, run: number) {
  const node = workerNodes(db).find(row => row.target === worker);
  const original = currentRun(db,item,run);
  if (!original || !node?.ready || !node.capabilities) throw new Error("runtime");
  const caps = node.capabilities;
  const grant=workerModel(db,worker);
  if (grant && grant!==caps.model) throw new Error("model");
  const choice=worker==="mac-worker" && desktopModel(db);
  if (original.runtime !== caps.runtime || (choice ? choice.model!==caps.model : original.model && original.model !== caps.model)) throw new Error("model");
  const {n} = db.prepare("SELECT count(*) n FROM execution_segments WHERE worker=? AND state IN ('queued','assigned','running')")
    .get(worker) as {n:number};
  if (n >= caps.capacity) throw new Error("busy");
  return {runtime:caps.runtime,model:caps.model,...(choice?{source:choice.source}:{})};
}

// Called in the same immediate transaction that fences local dispatch. No
// assignment can be visible to a worker before the checkout is durable.
export function queueSegment(db: Db, worker: string, id: string, task: PortableTask) {
  if (!db.inTransaction) throw new Error("Missing checkout transaction");
  const {item,run} = task.checkpoint;
  const {runtime,model} = matchWorker(db,worker,item,run);
  const row = db.prepare(`SELECT 1 FROM kv JOIN runs ON runs.id=? WHERE key=? AND json_extract(value,'$.key')=?
    AND runs.state='paused' AND json_extract(value,'$.target')=?`).get(run, "ssh.job."+item,id,worker);
  if (!row || task.ticket.id !== item) throw new Error("stale");
  const {epoch} = db.prepare("SELECT COALESCE(MAX(epoch),0)+1 epoch FROM execution_segments WHERE run_id=?").get(run) as {epoch:number};
  const data = JSON.stringify(task);
  if (Buffer.byteLength(data) > WORKER_FRAME_LIMIT-2048) throw new Error("size");
  db.prepare(`INSERT INTO execution_segments(id,run_id,epoch,worker,runtime,model,state,input,created_at)
    VALUES(?,?,?,?,?,?,'queued',?,?)`).run(id,run,epoch,worker,runtime,model,data,Date.now());
  return epoch;
}

export function nextAssignment(db: Db, worker: string, route?:Omit<NonNullable<Assignment["inference"]>,"token">): Assignment | undefined {
  return db.transaction(() => {
    const caps = workerNodes(db).find(row=>row.target===worker && row.ready)?.capabilities;
    if (!caps) return;
    const row = db.prepare(`SELECT s.* FROM execution_segments s JOIN runs r ON r.id=s.run_id
      JOIN items i ON i.id=r.item_id JOIN kv k ON k.key='ssh.job.' || i.id
      WHERE s.worker=? AND s.state IN ('queued','assigned') AND i.stage='active' AND r.state='paused'
      AND json_extract(k.value,'$.key')=s.id AND s.runtime=? AND s.model IS ?
      ORDER BY s.created_at LIMIT 1`).get(worker,caps.runtime,caps.model) as Segment|undefined;
    if (!row) return;
    const grant=workerModel(db,worker);
    if (grant && (!route || row.model!==grant)) throw new Error("Missing model");
    const cancelled=!!db.prepare("SELECT 1 FROM segment_cancellations WHERE segment=?").get(row.id);
    const inference=grant && route && !cancelled ? {...route,token:randomBytes(32).toString("hex")} : undefined;
    if (inference) db.prepare(`INSERT INTO segment_model_grants(segment,token_hash,expires_at)
      VALUES(?,?,?) ON CONFLICT(segment) DO UPDATE SET token_hash=excluded.token_hash`)
      .run(row.id,hash(inference.token),Date.now()+24*60*60*1000);
    db.prepare("UPDATE execution_segments SET state='assigned' WHERE id=?").run(row.id);
    return {type:"run.assign" as const, inference, key:row.id, run:row.run_id, epoch:row.epoch, runtime:row.runtime,
      model:row.model, cancelled, payload:JSON.parse(row.input!) as PortableTask};
  }).immediate();
}

// Never unlock a dispatched segment on a timeout. The worker must report exit.
export function cancelSegment(db:Db,key:string) {
  db.transaction(()=>{
    if (db.prepare("UPDATE execution_segments SET state='failed',input=NULL,output=? WHERE id=? AND state='queued'")
      .run(JSON.stringify({summary:"Cancelled before dispatch",changes:{}}),key).changes) return;
    db.prepare("INSERT OR IGNORE INTO segment_cancellations SELECT id FROM execution_segments WHERE id=? AND state IN ('assigned','running')").run(key);
  }).immediate();
}

export function pendingInterrupts(db:Db,worker:string) {
  return db.prepare(`SELECT id AS key,run_id AS run,epoch FROM execution_segments
    JOIN segment_cancellations ON segment=id WHERE worker=? AND state IN ('assigned','running')`).all(worker) as SegmentIdentity[];
}

// Advance the same run cursor that local attach/resume uses. Its audit mirror
// will be reconciled from SQLite. A new segment starts a fresh cumulative meter.
function meter(db:Db,row:Segment,usage?:SegmentUsage) {
  const run=getRun(db,row.run_id)!;
  const seq=Number(run.event_cursor ?? 0)+1;
  const occurredAt=new Date().toISOString();
  const base={runId:row.run_id,seq,occurredAt};
  if (usage && (!["delta","cumulative"].includes(usage.mode) ||
    ![usage.inputTokens,usage.outputTokens,usage.totalTokens,usage.cacheReadTokens??0,usage.cacheWriteTokens??0]
      .every(v=>Number.isSafeInteger(v) && v>=0 && v<=1e10) ||
    (usage.costUsd!==null && !(Number.isFinite(usage.costUsd) && usage.costUsd>=0 && usage.costUsd<=1e6)))) throw new Error("Invalid usage");
  const event=usage ? {...base,type:"usage.updated",mode:usage.mode,totalTokens:usage.totalTokens,inputTokens:usage.inputTokens,
    outputTokens:usage.outputTokens,cacheReadTokens:usage.cacheReadTokens,cacheWriteTokens:usage.cacheWriteTokens,costUsd:usage.costUsd}
    : {...base,type:"run.started",runtime:row.runtime,model:row.model};
  const before=(usage && runUsageBreakdown(db,row.run_id)) ?? emptyRunUsage();
  db.prepare("INSERT INTO runtime_events(run_id,seq,event_type,payload,occurred_at) VALUES(?,?,?,?,?)")
    .run(row.run_id,seq,event.type,JSON.stringify(event),occurredAt);
  updateRun(db,row.run_id,{eventCursor:String(seq),eventLogDirty:true,...(usage?.costUsd!=null?{costKnown:true}:{})});
  if (!usage) return;
  const after=runUsageBreakdown(db,row.run_id)!;
  db.prepare(`UPDATE items SET total_tokens=total_tokens+?,total_cost_usd=total_cost_usd+?,
    uncached_input_tokens=uncached_input_tokens+?,cache_write_tokens=cache_write_tokens+?,
    cache_read_tokens=cache_read_tokens+?,output_tokens=output_tokens+? WHERE id=?`)
    .run(after.tokens-before.tokens,after.costUsd-before.costUsd,after.uncachedInputTokens-before.uncachedInputTokens,
      after.cacheWriteTokens-before.cacheWriteTokens,after.cacheReadTokens-before.cacheReadTokens,after.outputTokens-before.outputTokens,run.item_id);
  if (db.prepare(`SELECT 1 FROM items WHERE id=? AND (total_tokens>=token_budget OR total_cost_usd>=cost_budget_usd)`).get(run.item_id))
    cancelSegment(db,row.id);
}

type Report = Extract<WorkerMessage,{type:"run.report"}>;
export function acceptSegmentEvent(db: Db, worker: string, report: Report) {
  const {key,run,epoch,seq,event} = report;
  if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isSafeInteger(epoch) || !Number.isSafeInteger(run) ||
      typeof key !== "string" || !event || typeof event.type !== "string") throw new Error("Invalid report");
  const digest = hash(JSON.stringify(event));
  return db.transaction(() => {
    const row = db.prepare("SELECT * FROM execution_segments WHERE worker=? AND id=? AND run_id=? AND epoch=?")
      .get(worker,key,run,epoch) as Segment|undefined;
    if (!row) throw new Error("Not assigned");
    if (seq <= row.last_seq) {
      if (!db.prepare("SELECT 1 FROM execution_segment_events WHERE segment=? AND seq=? AND digest=?").get(key,seq,digest))
        throw new Error("Conflicting event");
      return seq;
    }
    if (seq !== row.last_seq + 1 || !["assigned","running"].includes(row.state)) throw new Error("Stale or out of order");
    const summary = "summary" in event ? redactSecretText(String(event.summary).slice(0,3000)) : "";
    let state = row.state, output: string | null = null;
    switch (event.type) {
      case "run.started":
        if (row.state !== "assigned") throw new Error("Duplicate start");
        meter(db,row);
        state = "running";
        break;
      case "run.event":
        if (row.state !== "running" || typeof event.kind !== "string" || !/^[a-z._]{1,48}$/.test(event.kind)) throw new Error("Invalid event");
        if (event.kind==="usage.updated" && event.usage) meter(db,row,event.usage);
        break;
      case "run.completed":
      case "run.failed": {
        if (row.state !== "running" && event.type !== "run.failed") throw new Error("Not started");
        const changes = event.changes;
        if (!changes || typeof changes !== "object" || Array.isArray(changes)) throw new Error("Invalid patch");
        const files = (JSON.parse(row.input!) as PortableTask).files;
        let bytes = 0;
        for (const [path,text] of Object.entries(changes)) {
          if (!Object.hasOwn(files,path) || typeof text !== "string" || text.includes("\0") || Buffer.byteLength(text)>524288 ||
            (bytes += Buffer.byteLength(text))>5242880) throw new Error("Invalid patch");
        }
        state = event.type === "run.completed" ? "succeeded" : "failed";
        output = JSON.stringify({summary,changes});
        break;
      }
      default: throw new Error("Invalid event type");
    }
    if (output) db.prepare("DELETE FROM segment_cancellations WHERE segment=?").run(key);
    if (output) db.prepare("DELETE FROM segment_model_grants WHERE segment=?").run(key);
    db.prepare("INSERT INTO execution_segment_events(segment,seq,digest,kind,summary,created_at) VALUES(?,?,?,?,?,?)")
      .run(key,seq,digest,event.type === "run.event" ? event.kind : event.type,summary,Date.now());
    db.prepare("UPDATE execution_segments SET state=?,last_seq=?,output=?,input=CASE WHEN ? IS NULL THEN input END WHERE id=?")
      .run(state,seq,output,output,key);
    return seq;
  }).immediate();
}

export function segmentStatus(db: Db, key: string): Record<string,unknown> {
  const row = db.prepare("SELECT state,output,worker FROM execution_segments WHERE id=?").get(key) as Segment|undefined;
  if (!row || row.state === "returned") throw new Error("stale");
  if (row.output) return {phase:row.state,...JSON.parse(row.output)};
  const cancelling=!!db.prepare("SELECT 1 FROM segment_cancellations WHERE segment=?").get(key);
  if (!workerNodes(db).some(n => n.target===row.worker && n.online)) return {phase:"offline",cancelling};
  return {cancelling,phase:row.state === "running" ? "running" : "starting"};
}

export function returnSegment(db: Db, key: string) {
  if (!db.prepare("UPDATE execution_segments SET state='returned',output=NULL WHERE id=? AND state IN ('succeeded','failed')")
      .run(key).changes) throw new Error("busy");
}
