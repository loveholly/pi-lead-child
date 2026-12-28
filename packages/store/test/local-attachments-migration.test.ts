// v70: ticket_attachments.origin_kind also accepts 'local' (ticket #933). Three paths: a new database, a v69 database upgrade,
// and a reopen.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  addTicketAttachment, createItem, LATEST_SCHEMA_VERSION, listTicketAttachments, openDb, SCHEMA_MIGRATION_VERSIONS, transition, type Db,
} from "../src/index.js";
import { ticketAttachmentsTableSql } from "../src/schema.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const version = (db: Db) => db.prepare("SELECT name FROM schema_migrations WHERE version = 70").get();
const attachLocal = (db: Db, dataDir: string, itemId: number) => addTicketAttachment(db, dataDir, {
  itemId, name: "after.png", mimeType: "image/png", data: PNG, sourceRef: "file:abc",
  origin: { kind: "local", source: "executor" }, addedBy: "executor",
});

describe("the v70 local attachments migration", () => {
  it("accepts a local file in a new database, and records the version", async () => {
    const dir = tempDir("plc-v70-fresh-");
    const db = openDb(join(dir, "plc.db"));
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "user" });
    const { attachment } = await attachLocal(db, dir, itemId);
    expect(attachment.origin).toEqual({ kind: "local", source: "executor" });
    expect(version(db)).toEqual({ name: "local-attachments-v1" });
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(70);
    expect(SCHEMA_MIGRATION_VERSIONS).toContain(70);
    db.close();
  });

  it("upgrades a v69 database, keeps every attachment and item, then reopens unchanged", async () => {
    const dir = tempDir("plc-v70-legacy-");
    const path = join(dir, "plc.db");
    const legacy = openDb(path);
    const itemId = createItem(legacy, { title: "done", brief: "b", createdBy: "user" });
    transition(legacy, { itemId, to: "active", actor: "system", reason: "spawn" });
    transition(legacy, { itemId, to: "review", actor: "system", reason: "delivered" });
    transition(legacy, { itemId, to: "done", actor: "user", reason: "accepted" });
    // Back to the v69 shape: the old CHECK and no v70 record.
    legacy.exec(`DROP TABLE ticket_attachments; ${ticketAttachmentsTableSql().replace(", 'local'", "")}`);
    legacy.exec("CREATE INDEX ticket_attachments_item ON ticket_attachments(item_id, created_at)");
    legacy.prepare("DELETE FROM schema_migrations WHERE version = 70").run();
    const now = new Date("2026-11-04T08:00:00.000Z");
    await addTicketAttachment(legacy, dir, {
      itemId, name: "b.png", mimeType: "image/png", data: PNG, sourceRef: "slack:F0123", addedBy: "lead", now,
      origin: { kind: "external", source: "slack", conversation: "#returns", message: "1", sender: "Ethan" },
    });
    await addTicketAttachment(legacy, dir, {
      itemId, name: "a.png", mimeType: "image/png", data: PNG, sourceRef: "img_a", addedBy: "lead", now, origin: { kind: "user", source: "chat" },
    });
    await expect(attachLocal(legacy, dir, itemId)).rejects.toThrow("CHECK constraint failed");
    const rows = legacy.prepare("SELECT rowid, * FROM ticket_attachments ORDER BY rowid").all();
    const items = legacy.prepare("SELECT * FROM items ORDER BY id").all();
    legacy.close();

    const upgraded = openDb(path);
    expect(upgraded.prepare("SELECT rowid, * FROM ticket_attachments ORDER BY rowid").all()).toEqual(rows);
    expect(upgraded.prepare("SELECT * FROM items ORDER BY id").all()).toEqual(items);
    expect(version(upgraded)).toEqual({ name: "local-attachments-v1" });
    expect(upgraded.prepare("SELECT 1 AS n FROM sqlite_master WHERE type = 'index' AND name = 'ticket_attachments_item'").get()).toEqual({ n: 1 });
    await attachLocal(upgraded, dir, itemId);
    const listed = listTicketAttachments(upgraded, itemId);
    expect(listed.map((attachment) => attachment.name)).toEqual(["b.png", "a.png", "after.png"]);
    upgraded.close();

    const reopened = openDb(path);
    expect(listTicketAttachments(reopened, itemId)).toEqual(listed);
    reopened.close();
  });
});
