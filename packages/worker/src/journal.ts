import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { SegmentEvent, SegmentIdentity, WorkerMessage } from "@pi-lead-child/protocol";

type Report = Extract<WorkerMessage,{type:"run.report"}>;

// This file contains only local execution receipts and unacknowledged messages.
// Take a separate process lock: never hold a transaction open on the outbox.
export class EventJournal {
  private readonly lock: DatabaseSync;
  private readonly db: DatabaseSync;
  constructor(directory: string, owner: string) {
    this.lock = new DatabaseSync(join(directory,"worker.lock"));
    this.lock.exec("BEGIN EXCLUSIVE");
    this.db = new DatabaseSync(join(directory,"journal.db"));
    this.db.exec(`
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY CHECK(id=1), owner TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS attempts (
        id TEXT PRIMARY KEY, run INTEGER NOT NULL, epoch INTEGER NOT NULL,
        seq INTEGER NOT NULL DEFAULT 0, ended INTEGER NOT NULL DEFAULT 0, UNIQUE(run,epoch)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT NOT NULL, seq INTEGER NOT NULL, message TEXT NOT NULL, PRIMARY KEY(id,seq)
      );`);
    this.db.prepare("INSERT OR IGNORE INTO binding(id,owner) VALUES(1,?)").run(owner);
    if (!this.db.prepare("SELECT 1 FROM binding WHERE owner=?").get(owner)) {
      this.close();
      throw new Error("Worker journal belongs to a different gateway or enrollment");
    }
  }

  reserve(segment: SegmentIdentity): void {
    const {key,run,epoch}=segment;
    if (!/^[a-f0-9]{32}$/.test(key) || !Number.isSafeInteger(run) || run<1 || !Number.isSafeInteger(epoch) || epoch<1)
      throw new Error("Invalid worker assignment");
    if (this.unfinished() || this.pending()) throw new Error("Previous execution must be reconciled");
    this.db.prepare("INSERT INTO attempts(id,run,epoch) VALUES(?,?,?)").run(key,run,epoch);
  }

  unfinished() {
    return this.db.prepare("SELECT id AS key,run,epoch FROM attempts WHERE ended=0 LIMIT 1").get() as SegmentIdentity|undefined;
  }

  append({key,run,epoch}:SegmentIdentity,event:SegmentEvent) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const end = event.type==="run.completed" || event.type==="run.failed";
      const row = this.db.prepare("UPDATE attempts SET seq=seq+1,ended=? WHERE id=? AND run=? AND epoch=? AND ended=0 RETURNING seq")
        .get(Number(end),key,run,epoch);
      if (!row) throw new Error("Unknown or finished segment");
      const report:Report={type:"run.report",key,run,epoch,seq:Number(row.seq),event};
      this.db.prepare("INSERT INTO outbox(id,seq,message) VALUES(?,?,?)").run(key,report.seq,JSON.stringify(report));
      this.db.exec("COMMIT");
    } catch(e) {this.db.exec("ROLLBACK");throw e;}
  }

  pending():Report|undefined {
    const row=this.db.prepare("SELECT message FROM outbox ORDER BY rowid LIMIT 1").get();
    return row ? JSON.parse(String(row.message)) as Report : undefined;
  }

  acknowledge(receipt: SegmentIdentity & {seq:number}) {
    const next=this.pending();
    if (!next || next.key!==receipt.key || next.run!==receipt.run || next.epoch!==receipt.epoch || next.seq!==receipt.seq)
      throw new Error("Unexpected acknowledgment");
    this.db.prepare("DELETE FROM outbox WHERE id=? AND seq=?").run(next.key,next.seq);
  }

  close() { this.db.close(); this.lock.close(); }
}
