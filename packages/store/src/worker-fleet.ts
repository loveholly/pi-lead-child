import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { redactSecretText } from "@pi-lead-child/protocol";
import type { Db } from "./db.js";
import { workerHandoff, readTransfer, hasSshHandoff, hasWorkerHandoff } from "./worker-handoff.js";

// A pair is installed once by the operator. Heartbeats may advertise availability,
// never change the workspace, the command, the topology or the Git trust anchor.
interface Node { id: string; sha256: string }
interface Pair { workspace: string; base: string; local: Node; cloud: Node }
interface Current { run: number; item: number; state: string; workspace: string; pid: number | null }
interface Order { fleet: string; id: string; run: number; epoch: number; expires: number; from: string; to: string }
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const pairId = (p: Pair) => hash(JSON.stringify([p.workspace, p.base, p.local.id, p.cloud.id])).slice(0, 24);
const orderKey = (item: number) => "worker.order." + item;
function registry(): Pair[] {
  if (!process.env.PLC_WORKER_FLEET) return [];
  try {
    const entries: Pair[] = JSON.parse(readFileSync(process.env.PLC_WORKER_FLEET, "utf8"));
    const seen = new Set<string>();
    if (!Array.isArray(entries) || !entries.every(p => {
      if (!p || typeof p.workspace !== "string" || !isAbsolute(p.workspace) || seen.has(p.workspace) ||
          typeof p.base !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p.base)) return false;
      seen.add(p.workspace);
      return [p.local, p.cloud].every(n => {
        if (!n || typeof n.id !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(n.id) ||
            typeof n.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(n.sha256) || seen.has(n.sha256)) return false;
        seen.add(n.sha256);
        return true;
      }) && p.local.id !== p.cloud.id;
    })) return [];
    return entries;
  } catch { return []; }
}

export function fleetIdentity(token: string | null) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
  const digest = hash(token);
  for (const pair of registry()) {
    const node = [pair.local, pair.cloud].find(n => n.sha256 === digest);
    if (node) return { node, pair };
  }
}

function read<T>(db: Db, key: string): T | undefined {
  const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  return row && JSON.parse(row.value);
}
function set(db: Db, key: string, value: unknown) {
  db.prepare("INSERT OR REPLACE INTO kv(key,value,updated_at) VALUES(?,?,datetime('now'))").run(key, JSON.stringify(value));
}
function current(db: Db, pair: Pair) {
  return db.prepare(`SELECT i.id item, r.id run, r.pid, r.state, COALESCE(w.path,i.workdir) workspace
    FROM runs r JOIN items i ON i.id=r.item_id LEFT JOIN workspaces w ON w.id=r.workspace_id
    WHERE i.stage='active' AND r.state IN ('running','paused') AND r.role='executor' AND r.purpose='execution'
    AND COALESCE(w.path,i.workdir)=? AND NOT EXISTS
    (SELECT 1 FROM runs newer WHERE newer.item_id=i.id AND newer.id>r.id) ORDER BY r.id`).all(pair.workspace) as Current[];
}
const presence = (node: Node) => "worker.online." + node.sha256;
function view(db: Db, pair: Pair, run: Current) {
  const saved = readTransfer(db, run.item);
  const t = saved?.run === run.run ? saved : undefined;
  const epoch = t?.epoch ?? 0;
  const order = read<Order>(db, orderKey(run.item));
  const waiting = order && order.fleet === pairId(pair) && order.run === run.run && order.epoch === epoch && order.expires > Date.now() ? order : undefined;
  const here = t && t.phase !== "returned" ? t.target : pair.local.id;
  const local = here === pair.local.id;
  const there = local ? pair.cloud.id : pair.local.id;
  const online = (n: Node) => {
    const stamp = read<number>(db, presence(n)) ?? 0;
    return stamp <= Date.now() && stamp > Date.now() - 30000;
  };
  const phase = waiting ? "preparing" : t?.phase === "claimed" ? t.result ?? "executing" :
    t?.phase === "ready" ? "ready" : run.state;
  const enrolled = !t || t.phase === "returned" || t.fleet === pairId(pair);
  const available = enrolled && online(pair.local) && online(pair.cloud);
  const busy = hasSshHandoff(db, run.item) || current(db, pair).some(other => other.run !== run.run && hasWorkerHandoff(db, other.item));
  const movable = ["running","paused","succeeded","failed"].includes(phase);
  return { id: [pairId(pair), run.run, epoch, waiting?.id ?? phase].join("-"), item: run.item, run: run.run,
    epoch, phase, here, there, local, busy, online: available, canMove: available && !busy && movable,
    canRelease: enrolled && local && !!t?.result && t.phase === "claimed" && !waiting };
}
export type FleetView = ReturnType<typeof view>;
export function fleetViews(db: Db) {
  return registry().flatMap(pair => current(db, pair).map(run => view(db, pair, run)));
}

// pauseItemRun records the pause before interrupting the process. Keep the same
// run/epoch and wait for the process to exit before allowing a snapshot.
export async function queueMove(db: Db, expected: FleetView, pause: (run: number) => Promise<void>) {
  if (!expected.canMove) throw new Error("Unavailable");
  if (expected.phase === "running") {
    const pid = (db.prepare("SELECT pid FROM runs WHERE id=? AND state='running'").get(expected.run) as {pid:number|null} | undefined)?.pid;
    await pause(expected.run);
    if (pid && pid > 1) {
      for (let i = 0; ; i++) {
        try { process.kill(pid, 0); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") break; throw e; }
        if (i === 100) throw new Error("Executor still stopping");
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
  }
  return db.transaction(() => {
    const id = expected.phase === "running" ? expected.id.replace(/-running$/, "-paused") : expected.id;
    const v = fleetViews(db).find(x => x.id === id && x.canMove);
    if (!v) throw new Error("Worker or run changed");
    const order: Order = { fleet: v.id.split("-")[0]!, id: randomUUID(), run: v.run, epoch: v.epoch, expires: Date.now()+120000, from: v.here, to: v.there };
    set(db, orderKey(v.item), order);
    return { queued: true };
  }).immediate();
}

export function releaseMove(db: Db, expected: FleetView) {
  return db.transaction(() => {
    const v = fleetViews(db).find(x => x.id === expected.id && x.canRelease);
    if (!v) throw new Error("Not a completed local checkout");
    const claim = readTransfer(db, v.item)!.receipt;
    workerHandoff(db, { run: v.run, id: v.here, publish: true, fleet: v.id.split('-')[0]! },
      { action: "return", request: randomUUID(), claim, epoch: v.epoch, version: 1 }, [v.there]);
    return { released: true };
  }).immediate();
}

export function workerCheckpoint(db: Db, run: Pick<Current, "run" | "item">) {
  // Deliberately omit chat history, tool inputs, raw stdout, session IDs and secrets.
  const rows = db.prepare(`SELECT kind,payload FROM activities WHERE item_id=? AND run_id=? AND kind IN ('milestone','decision')
    ORDER BY id DESC LIMIT 6`).all(run.item, run.run) as {kind:string; payload:string}[];
  const progress = rows.reverse().map(row => {
    try {
      const p = JSON.parse(row.payload);
      const note = p.summary ?? p.title ?? p.decision;
      return typeof note === "string" ? redactSecretText(note).slice(0,400) : "";
    } catch { return ""; }
  }).filter(Boolean);
  return { item: run.item, run: run.run, progress };
}

export function fleetRequest(db: Db, identity: NonNullable<ReturnType<typeof fleetIdentity>>, input: Record<string, unknown>) {
  const { node, pair } = identity;
  if (input.version !== 1 || input.base !== pair.base || input.id !== node.id) throw new Error("Wrong worker");
  return db.transaction(() => {
    const poll = input.action === "poll";
    if (poll || input.action === "heartbeat") set(db, presence(node), Date.now());
    if (input.action === "heartbeat") return { online: true };
    for (const run of current(db, pair)) {
      if (run.state !== "paused" || (!poll && input.run !== run.run)) continue;
      const v = view(db, pair, run);
      if (v.here !== node.id) continue;
      const saved = readTransfer(db, run.item);
      if (saved && saved.phase !== "returned" && saved.fleet !== pairId(pair)) continue;
      const grant = { fleet: pairId(pair), id: node.id, run: run.run, publish: node.id === pair.local.id };
      const call = (action: string, data: object = {}) => workerHandoff(db, grant,
        { version: 1, action, epoch: v.epoch, ...data }, [v.there]);
      const order = read<Order>(db, orderKey(run.item));
      const job = { run: run.run, item: run.item, epoch: v.epoch };
      if (poll) {
        if (v.phase === "preparing" && order?.from === node.id && order.to === v.there) {
          return { job: { ...job, action: "publish", order: order.id,
            initial: !v.epoch || saved?.phase === "returned", context: workerCheckpoint(db, run) } };
        }
        if (v.phase === "ready") return { job: { ...job, action: "receive", ...call("fetch") } };
        if (v.phase === "executing") return { job: { ...job, action: "recover" } };
        continue;
      }
      if (input.epoch !== v.epoch) break;
      if (input.action === "publish" && v.phase === "preparing" && order && order.id === input.order &&
          node.id === order.from && order.to === v.there && typeof input.snapshot === "string") {
        if (JSON.parse(input.snapshot).base !== pair.base) throw new Error("Wrong base");
        const result = call("publish", { snapshot: input.snapshot, digest: hash(input.snapshot), target: order.to,
          request: order.id, claim: input.claim });
        db.prepare("DELETE FROM kv WHERE key=?").run(orderKey(run.item));
        return result;
      }
      if (input.action === "claim" && ["ready","executing"].includes(v.phase)) {
        return call("claim", { request: input.request, digest: input.digest });
      }
      if (input.action === "report" && v.phase === "executing") {
        return call("report", { request: input.request, result: input.result, claim: input.claim });
      }
      break;
    }
    if (poll) return { job: null };
    throw new Error("Stale job");
  }).immediate();
}
