// v69: the standing_approvals table (tickets #621 and #634). Three paths: a new database, a v68 database upgrade, and a
// reopen. The upgrade does not touch items. The table keeps a revoked row, refuses an unknown kind, and finds a rule by kind
// and match key whatever the key order of the match was.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  createItem, findStandingApprovals, getItem, insertStandingApproval, LATEST_SCHEMA_VERSION, openDb, revokeStandingApproval,
  SCHEMA_MIGRATION_VERSIONS, standingApprovalMatchKey, transition,
} from "../src/index.js";

const NOW = new Date("2026-12-09T10:00:00.000Z");
const rule = { kind: "connection_write" as const, summary: "Notion 的 update_page 写入", sourceCard: "cfm_abcdefgh", bindingId: 1, createdBy: "user", now: NOW };

describe("the v69 standing approvals migration", () => {
  it("has the table and the version in a new database", () => {
    const db = openDb(join(tempDir("plc-v69-fresh-"), "plc.db"));
    expect(db.prepare("SELECT name FROM schema_migrations WHERE version = 69").get()).toEqual({ name: "standing-approvals-v1" });
    expect(LATEST_SCHEMA_VERSION).toBeGreaterThanOrEqual(69);
    expect(SCHEMA_MIGRATION_VERSIONS).toContain(69);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'standing_approvals'").get()).toBeTruthy();
    db.close();
  });

  it("upgrades a v68 database without touching items, then reopens", () => {
    const path = join(tempDir("plc-v69-legacy-"), "plc.db");
    const legacy = openDb(path);
    const reminder = createItem(legacy, { kind: "reminder", title: "r", brief: "", createdBy: "user", remindAt: "2026-12-09T10:00:00.000Z" });
    transition(legacy, { itemId: reminder, to: "fired", actor: "system", reason: "remind_at reached" });
    legacy.exec("DROP TABLE standing_approvals");
    legacy.prepare("DELETE FROM schema_migrations WHERE version = 69").run();
    const before = legacy.prepare("SELECT * FROM items ORDER BY id").all();
    legacy.close();

    const upgraded = openDb(path);
    expect(upgraded.prepare("SELECT name FROM schema_migrations WHERE version = 69").get()).toEqual({ name: "standing-approvals-v1" });
    expect(upgraded.prepare("SELECT * FROM items ORDER BY id").all()).toEqual(before);
    expect(getItem(upgraded, reminder)!.stage).toBe("fired");
    insertStandingApproval(upgraded, { ...rule, match: { connection: "notion", tool: "update_page" } });
    upgraded.close();

    const reopened = openDb(path);
    expect(reopened.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 69").get()).toEqual({ n: 1 });
    expect(reopened.prepare("SELECT COUNT(*) AS n FROM standing_approvals").get()).toEqual({ n: 1 });
    expect(reopened.prepare("SELECT * FROM items ORDER BY id").all()).toEqual(before);
    reopened.close();
  });

  it("keeps one active rule per kind and match, keeps revoked rows, and refuses an unknown kind", () => {
    const db = openDb(join(tempDir("plc-v69-rows-"), "plc.db"));
    const first = insertStandingApproval(db, { ...rule, match: { connection: "notion", tool: "update_page" } });
    const again = insertStandingApproval(db, { ...rule, match: { tool: "update_page", connection: "notion" } });
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, row: { id: first.row.id } });
    expect(findStandingApprovals(db, "connection_write", [standingApprovalMatchKey({ tool: "update_page", connection: "notion" })]))
      .toHaveLength(1);
    expect(revokeStandingApproval(db, first.row.id, "lead", NOW)).toBe(1);
    expect(findStandingApprovals(db, "connection_write", [first.row.match_key])).toEqual([]);
    expect(db.prepare("SELECT revoked_by FROM standing_approvals WHERE id = ?").get(first.row.id)).toEqual({ revoked_by: "lead" });
    expect(() => db.prepare(
      "INSERT INTO standing_approvals (kind, match_json, match_key, summary, source_card, created_by, created_at) VALUES ('everything', '{}', '{}', 's', 'c', 'u', 'now')",
    ).run()).toThrow(/CHECK/);
    db.close();
  });
});
