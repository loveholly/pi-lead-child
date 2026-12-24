import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  openDb, createItem, createRun, updateRun, pauseRun, resumeRun, transition, workerHandoff,
} from "../src/index.js";

it("moves a paused ticket twice, fencing replays and native runners across restart", () => {
  const file = join(tempDir("plc-workers-"), "plc.db");
  let db = openDb(file);
  const itemId = createItem(db, { title: "test", brief: "test", createdBy: "user" });
  transition(db, { itemId, to: "active", actor: "system", reason: "started" });
  const run = createRun(db, { itemId });
  updateRun(db, run, { state: "running" });
  const call = (id: string, data: object) => workerHandoff(db, { id, run, publish: id === "mac" },
    { version: 1, request: randomUUID(), ...data }, ["mac","arm"]) as Record<string, unknown>;
  const snapshot = "test";
  const digest = createHash("sha256").update(snapshot).digest("hex");
  const send = { action: "publish", request: randomUUID(), target: "arm", epoch: 0, digest, snapshot };
  expect(() => call("mac", send)).toThrow();
  pauseRun(db, run);
  expect(() => call("arm", send)).toThrow();
  expect(() => workerHandoff(db, { id: "mac", run, publish: true, requireApproval: true },
    { ...send, version: 1 }, ["mac", "arm"])).toThrow("approval");
  const result = call("mac", send);
  expect(call("mac", send)).toEqual(result);
  expect(() => resumeRun(db, run)).toThrow("worker");
  expect(() => createRun(db, { itemId })).toThrow("worker");
  db.close();
  db = openDb(file);
  expect(call("arm", { action: "fetch" }).snapshot).toBe(snapshot);
  const take = { action: "claim", epoch: 1, digest, request: randomUUID() };
  const receipt = call("arm", take);
  expect(call("arm", take)).toEqual(receipt);
  expect(() => call("arm", { ...take, request: randomUUID() })).toThrow();
  expect(() => call("mac", send)).toThrow();
  const failure = { action: "report", epoch: 1, claim: receipt.claim, result: "failed" };
  expect(() => call("mac", failure)).toThrow();
  expect(call("arm", failure).result).toBe("failed");
  expect(() => call("arm", { ...failure, result: "succeeded" })).toThrow();
  call("arm", { ...send, epoch: 1, target: "mac", claim: receipt.claim });
  expect(() => call("arm", take)).toThrow();
  const final = call("mac", { ...take, epoch: 2 });
  call("mac", { action: "return", epoch: 2, claim: final.claim });
  resumeRun(db, run);
  db.close();
});
