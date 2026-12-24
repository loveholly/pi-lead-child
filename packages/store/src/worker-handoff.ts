import { createHash, randomUUID } from "node:crypto";
import type { Db } from "./db.js";

// A portable segment runs while the native runner is paused. The sealed gate also
// covers dispatch by timers, retries, Lead, and recovery after a daemon restart.
interface Transfer {
  run: number;
  epoch: number;
  target: string;
  phase: "ready" | "claimed" | "returned";
  digest: string;
  result?: "succeeded" | "failed";
  fleet?: string;
  receipt: string;
  request: string;
  owner: string;
}
const key = (item: number) => "worker.handoff." + item;
export function readTransfer(db: Db, item: number): Transfer | undefined {
  const row = db.prepare("SELECT value FROM kv WHERE key=?").get(key(item)) as { value: string } | undefined;
  return row && JSON.parse(row.value);
}
export function hasSshHandoff(db: Db, item: number): boolean {
  return !!db.prepare("SELECT 1 FROM kv WHERE key=?").get("ssh.job." + item);
}
export function hasWorkerHandoff(db: Db, item: number): boolean {
  if (hasSshHandoff(db, item)) return true;
  const pending = db.prepare("SELECT value FROM kv WHERE key=?").get("worker.order." + item) as {value:string} | undefined;
  if (pending && JSON.parse(pending.value).expires > Date.now()) return true;
  const transfer = readTransfer(db, item);
  return !!transfer && transfer.phase !== "returned";
}
export interface TransferOffer {
  id: string; item: number; run: number; epoch: number; source: string; destination: string;
  digest: string; expires: number; accepted: boolean;
}

export function transferOffers(db: Db): TransferOffer[] {
  const rows = db.prepare(`SELECT kv.value FROM kv JOIN runs r ON r.id=CASE WHEN json_valid(kv.value) THEN json_extract(kv.value,'$.run') END
    JOIN items i ON i.id=r.item_id
    WHERE kv.key GLOB 'worker.offer.*' AND r.state='paused' AND i.stage='active'`).all() as { value: string }[];
  return rows.map(row => JSON.parse(row.value) as TransferOffer).filter(o => o.expires > Date.now());
}

export function approveTransfer(db: Db, id: string) {
  return db.transaction(() => {
    const offer = transferOffers(db).find(o => o.id === id);
    if (!offer || offer.accepted) throw new Error("Expired or already approved");
    db.prepare("UPDATE kv SET value=?,updated_at=datetime('now') WHERE key=?")
      .run(JSON.stringify({ ...offer, accepted: true }), "worker.offer." + offer.item);
    return { approved: true };
  })();
}

export function transferStatus(db: Db) {
  const rows = db.prepare(`SELECT kv.value, r.item_id AS item FROM kv JOIN runs r ON r.id=CASE WHEN json_valid(kv.value) THEN json_extract(kv.value,'$.run') END
    JOIN items i ON i.id=r.item_id
    WHERE kv.key GLOB 'worker.handoff.*' AND r.state='paused' AND i.stage='active'`).all() as { value: string; item: number }[];
  return rows.map(row => {
    const { target, phase, epoch, result } = JSON.parse(row.value) as Transfer;
    return { item: row.item, target, phase, epoch, result };
  }).filter(r => r.phase !== "returned");
}

export interface WorkerGrant { id: string; run: number; publish: boolean; requireApproval?: boolean; fleet?: string }

export function workerHandoff(db: Db, grant: WorkerGrant, input: Record<string, unknown>, targets: string[]) {
  const { action, request, epoch, target, snapshot, digest, claim } = input;
  if (input.version !== 1) throw new Error("Unsupported worker protocol");
  return db.transaction(() => {
    const run = db.prepare(`SELECT r.item_id AS item, r.state, r.role, r.purpose, i.stage, i.title, i.brief
      FROM runs r JOIN items i ON r.item_id=i.id WHERE r.id=?`).get(grant.run) as {
        item: number; state: string; role: string; purpose: string; stage: string; title: string; brief: string;
      } | undefined;
    if (!run || run.state !== "paused" || run.stage !== "active" || run.role !== "executor" || run.purpose !== "execution" ||
        db.prepare("SELECT 1 FROM runs WHERE item_id=? AND (state IN ('starting','running') OR id>?)").get(run.item, grant.run)) {
      throw new Error("Requires the current paused execution of an active ticket");
    }
    if (hasSshHandoff(db, run.item)) throw new Error("SSH transfer active");
    const saved = readTransfer(db, run.item);
    if (saved && saved.run !== grant.run && saved.phase !== "returned") throw new Error("Busy");
    const previous = saved?.run === grant.run ? saved : undefined;
    if (previous && previous.phase !== "returned" && previous.fleet !== grant.fleet) throw new Error("Different worker enrollment");
    if (!grant.fleet) {
      const queued = db.prepare("SELECT value FROM kv WHERE key=?").get("worker.order." + run.item) as {value:string} | undefined;
      if (queued && JSON.parse(queued.value).expires > Date.now()) throw new Error("Transfer already scheduled");
    }
    const version = previous?.epoch ?? 0;
    const payloadKey = "worker.snapshot." + run.item;
    const describe = (state: Transfer) => ({
      version: 1, phase: state.phase, target: state.target, epoch: state.epoch, digest: state.digest, result: state.result,
      ...(state.phase === "claimed" && state.owner === grant.id && action === "claim" && request === state.request
        ? { claim: state.receipt } : {}),
    });
    if (action === "status") return previous ? describe(previous) : { version: 1, phase: "idle", epoch: 0 };
    if (action === "fetch") {
      if (previous?.target !== grant.id || previous.phase !== "ready") throw new Error("Not assigned");
      const row = db.prepare("SELECT value FROM kv WHERE key=?").get(payloadKey) as { value: string };
      return { ...describe(previous), snapshot: row.value, ticket: { id: run.item, title: run.title, brief: run.brief } };
    }
    if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request)) throw new Error("Invalid request ID");
    if (action === "report") {
      if (previous?.phase !== "claimed" || previous.owner !== grant.id || previous.receipt !== claim ||
          previous.epoch !== epoch || (input.result !== "succeeded" && input.result !== "failed") ||
          (previous.result && previous.result !== input.result)) throw new Error("Invalid worker report");
      const reported = { ...previous, result: input.result } as Transfer;
      db.prepare("UPDATE kv SET value=?,updated_at=datetime('now') WHERE key=?").run(JSON.stringify(reported), key(run.item));
      return describe(reported);
    }
    const offerKey = "worker.offer." + run.item;
    if (action === "offer" || action === "check") {
      const canPublish = !previous || previous.phase === "returned" ? grant.publish :
        previous.phase === "claimed" && previous.owner === grant.id && previous.receipt === claim;
      if (!canPublish || version !== epoch || typeof target !== "string" || target === grant.id || !targets.includes(target) ||
          typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid worker offer");
      const active = transferOffers(db).find(o => o.item === run.item);
      if (active) {
        if (active.id !== request || active.source !== grant.id || active.destination !== target || active.digest !== digest) {
          throw new Error("Worker offer changed");
        }
        return { version: 1, accepted: active.accepted };
      }
      if (action === "check") throw new Error("Expired worker offer");
      const offer: TransferOffer = { id: request, item: run.item, run: grant.run, epoch: version, source: grant.id,
        destination: target, digest, expires: Date.now() + 600000, accepted: false };
      db.prepare("INSERT OR REPLACE INTO kv(key,value,updated_at) VALUES (?,?,datetime('now'))").run(offerKey, JSON.stringify(offer));
      return { version: 1, accepted: false };
    }
    if (previous?.request === request && previous.owner === grant.id) return describe(previous);
    if (epoch !== version) throw new Error("Stale worker epoch");
    const put = db.prepare("INSERT INTO kv(key,value,updated_at) VALUES(?,?,datetime('now')) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at");
    let next: Transfer;
    if (action === "claim") {
      if (previous?.phase !== "ready" || previous.target !== grant.id || previous.digest !== digest) throw new Error("Cannot claim");
      next = { ...previous, phase: "claimed", owner: grant.id, request, receipt: randomUUID() };
    } else {
      if (previous && previous.phase !== "returned") {
        if (previous.phase !== "claimed" || previous.owner !== grant.id || previous.receipt !== claim) throw new Error("Not the owner");
      } else if (!grant.publish || action !== "publish") throw new Error("Initial publisher required");
      if (action === "return" && grant.publish && previous?.phase === "claimed") {
        next = { ...previous, phase: "returned", epoch: version + 1, request, receipt: "" };
      } else if (action === "publish" && typeof target === "string" && targets.includes(target) && target !== grant.id &&
          typeof snapshot === "string" && snapshot.length > 0 && snapshot.length <= 8 * 1024 * 1024 &&
          createHash("sha256").update(snapshot).digest("hex") === digest) {
        if (grant.requireApproval || input.offer !== undefined) {
          const signed = transferOffers(db).find(o => o.item === run.item && o.id === input.offer);
          if (!signed?.accepted || signed.digest !== digest || signed.source !== grant.id || signed.destination !== target ||
              signed.epoch !== epoch || signed.run !== grant.run) throw new Error("Transfer approval required");
        }
        put.run(payloadKey, snapshot);
        next = { run: grant.run, ...(grant.fleet ? { fleet: grant.fleet } : {}), phase: "ready", target, owner: grant.id, epoch: version + 1, digest, receipt: "", request };
      } else throw new Error("Invalid transfer");
    }
    db.prepare("DELETE FROM kv WHERE key=?").run(offerKey);
    if (next.phase === "returned") db.prepare("DELETE FROM kv WHERE key=?").run(payloadKey);
    put.run(key(run.item), JSON.stringify(next));
    return describe(next);
  }).immediate();
}
