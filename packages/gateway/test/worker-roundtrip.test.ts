import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { execFileSync, execFile } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createLoopbackBinding, transferStatus, transferOffers, openDb, createItem, transition, createRun, updateRun, pauseRun, resumeRun } from "@pi-lead-child/store";
import { createControlPlaneService } from "../src/control-plane.js";
import { startPairedServer } from "../src/paired-server.js";

it("hands off Git and a checkpoint to a separate process and back without modifying the source", async () => {
  const dir = tempDir("plc-worker-");
  const db = openDb(join(dir, "plc.db"));
  const grants = join(dir, "grants");
  vi.stubEnv("PLC_WORKER_GRANTS", grants);
  const runtime = () => ({ model: "stub", sessionId: "session", busy: false, runningItemIds: [], aish: null });
  const server = await startPairedServer({
    db, controlPlane: createControlPlaneService(db, { runtime }), hello: runtime,
    chat: () => "started", addClient: () => () => {}, log: () => {},
  }, { port: 0 });
  try {
    const itemId = createItem(db, { title: "test", brief: "test", createdBy: "user" });
    transition(db, { itemId, to: "active", actor: "system", reason: "started" });
    const run = createRun(db, { itemId });
    updateRun(db, run, { state: "running" });
    pauseRun(db, run);
    const repo = join(dir, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=test@example.com",
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q");
    writeFileSync(join(repo, "file"), "base");
    git("add", "file");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    git("clone", "-q", repo, join(dir, "clone"));
    writeFileSync(join(repo, "file"), "commit");
    git("commit", "-qam", "work");
    writeFileSync(join(repo, "file"), "index");
    git("add", "file");
    writeFileSync(join(repo, "file"), "working");
    writeFileSync(join(repo, "new"), Buffer.from([0, 255]));
    const endpoint = "http://127.0.0.1:" + server.port;
    const workers = ["mac", "arm"].map(id => {
      const keyFile = join(dir, id + ".key");
      const key = randomBytes(32).toString("hex");
      const directory = join(dir, id);
      mkdirSync(directory);
      writeFileSync(keyFile, key);
      const command = id === "arm" ? [process.execPath, "-e", "require('node:fs').appendFileSync('file','!')"] : undefined;
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ endpoint, keyFile, base, command,
        repo: id === "mac" ? repo : join(dir, "clone"), directory, id, include: ["new"], target: id === "mac" ? "arm" : "mac" }));
      return { id, run, sha256: createHash("sha256").update(key).digest("hex"), publish: id === "mac", requireApproval: id === "mac" };
    });
    writeFileSync(grants, JSON.stringify(workers));
    writeFileSync(join(dir, "mac/checkpoint.txt"), "test context");
    const worker = (id: string, op: string) => promisify(execFile)(process.execPath, ["deploy/linux/worker.mjs", op, join(dir, id + ".json")]);
    const sending = worker("mac", "offer");
    await vi.waitFor(() => expect(transferOffers(db)).toHaveLength(1), { timeout: 5000 });
    const { accessToken } = createLoopbackBinding(db, { name: "operator" });
    const offer = transferOffers(db)[0]!;
    const request = (token: string) => fetch(endpoint + "/v1/actions/worker_transfer/" + offer.id + "/authorize", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: "{}",
    });
    expect((await request("invalid")).ok).toBe(false);
    expect((await request(accessToken)).status).toBe(200);
    expect((await request(accessToken)).ok).toBe(false);
    await sending;
    // The upload committed but the Mac lost its response. Recover even after the
    // target has replaced the publisher's request ID with its own claim.
    const uploaded = JSON.parse((db.prepare("SELECT value FROM kv WHERE key=?").get("worker.handoff." + itemId) as { value: string }).value);
    const payload = (db.prepare("SELECT value FROM kv WHERE key=?").get("worker.snapshot." + itemId) as { value: string }).value;
    const journal = join(dir, "mac/transfer.json");
    writeFileSync(journal, JSON.stringify({ path: repo, pending: { action: "publish", target: "arm", epoch: 0,
      digest: uploaded.digest, request: uploaded.request, offer: offer.id, snapshot: payload } }));
    await worker("arm", "receive");
    await worker("mac", "retry");
    expect(JSON.parse(readFileSync(journal, "utf8"))).toEqual({ epoch: 1 });
    expect(transferStatus(db)[0]?.result).toBe("succeeded");
    await worker("arm", "retry");
    expect(readFileSync(join(dir, "arm/checkpoint.txt"), "utf8")).toBe("test context");
    await worker("arm", "send");
    await worker("mac", "receive");
    const { path } = JSON.parse(readFileSync(join(dir, "mac/transfer.json"), "utf8"));
    expect(readFileSync(join(path, "file"), "utf8")).toBe("working!");
    expect(execFileSync("git", ["show", ":file"], { cwd: path, encoding: "utf8" })).toBe("index");
    expect(readFileSync(join(path, "new"))).toEqual(Buffer.from([0, 255]));
    expect(readFileSync(join(repo, "file"), "utf8")).toBe("working");
    await worker("mac", "return");
    resumeRun(db, run);
  } finally {
    vi.unstubAllEnvs();
    await server.close();
    db.close();
  }
}, 30000);
