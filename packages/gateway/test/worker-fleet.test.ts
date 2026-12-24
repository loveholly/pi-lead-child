import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createLoopbackBinding, createItem, createRun, openDb, resumeRun, transition, updateRun, type FleetView } from "@pi-lead-child/store";
import { createControlPlaneService } from "../src/control-plane.js";
import { startPairedServer } from "../src/paired-server.js";

it("registers once per workspace, pauses safely, transfers in both directions and fences duplicate commands", async () => {
  const dir = tempDir("plc-fleet-");
  const db = openDb(join(dir, "plc.db"));
  const runtime = () => ({ model: "stub", sessionId: "session", busy: false, runningItemIds: [], aish: null });
  const server = await startPairedServer({
    db, controlPlane: createControlPlaneService(db, { runtime }), hello: runtime,
    chat: () => "started", addClient: () => () => {}, log: () => {},
  }, { port: 0 });
  try {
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
    writeFileSync(join(repo, "file"), "working");
    const itemId = createItem(db, { title: "test", brief: "test", workdir: repo, createdBy: "user" });
    transition(db, { itemId, to: "active", actor: "system", reason: "started" });
    const run = createRun(db, { itemId });
    updateRun(db, run, { state: "running" });
    const endpoint = "http://127.0.0.1:" + server.port;
    const headers = { authorization: "Bearer " + createLoopbackBinding(db, { name: "operator" }).accessToken };
    const host = async () => (await (await fetch(endpoint + "/v1/host", { headers })).json()) as {fleet?:FleetView[]};
    expect((await host()).fleet).toBeUndefined();
    const ssh = (auth: string) => fetch(endpoint + "/v1/local/ssh", {
      method:"POST",headers:{authorization:auth,"content-type":"application/json"},body:JSON.stringify({op:"list"}),
    });
    expect((await ssh(headers.authorization)).status).toBe(403);
    expect((await ssh("Bearer " + server.issueAdminToken().accessToken)).status).toBe(200);
    const enroll = (id: string) => {
      const keyFile = join(dir, id + ".key");
      const token = randomBytes(32).toString("hex");
      writeFileSync(keyFile, token, { mode: 0o600 });
      const command = [process.execPath, "-e", "const fs=require('node:fs');fs.appendFileSync('file',process.argv[1]);fs.writeFileSync(require('node:path').join(require('node:path').dirname(process.env.PLC_CHECKPOINT),'checkpoint.next.txt'),'done')", id];
      writeFileSync(join(dir, id + ".json"), JSON.stringify({ endpoint, keyFile, base, command, mergeFiles: ["file"],
        repo: id === "mac" ? repo : join(dir, "clone"), directory: join(dir, id), id }));
      return { id, sha256: createHash("sha256").update(token).digest("hex") };
    };
    const file = join(dir, "grant.json");
    const local = enroll("mac"), cloud = enroll("arm");
    writeFileSync(file, JSON.stringify([{ workspace: repo, local, cloud, base }]));
    vi.stubEnv("PLC_WORKER_FLEET", file);
    const view = async () => (await host()).fleet![0]!;
    const tick = (id: string) => promisify(execFile)(process.execPath, ["deploy/linux/agent.mjs", join(dir, id + ".json"), "--once"]);
    const action = (v: FleetView, op = "move") => fetch(endpoint + "/v1/actions/worker_route/" + v.id + "/" + op, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: "{}",
    });
    expect((await fetch(endpoint + "/v1/worker/agent", { method: "POST" })).status).toBe(403);
    await tick("mac");
    expect((await view()).canMove).toBe(false);
    await tick("arm");
    const other = createItem(db, { title: "second", brief: "same workspace", workdir: repo, createdBy: "user" });
    transition(db, { itemId: other, to: "active", actor: "system", reason: "started" });
    updateRun(db, createRun(db, { itemId: other }), { state: "running" });
    const v = await view();
    expect(v.canMove).toBe(true);
    const result = await action(v);
    expect(result.status, await result.text()).toBe(200);
    expect((await action(v)).ok).toBe(false);
    const blocked = (await host()).fleet![1]!;
    expect(blocked.busy).toBe(true);
    expect((await action(blocked)).ok).toBe(false);
    expect(() => resumeRun(db, run)).toThrow("worker");
    await tick("mac");
    expect((await view()).phase).toBe("ready");
    await tick("arm");
    await tick("arm");
    const received = await view();
    expect(received).toMatchObject({ phase: "succeeded", local: false });
    expect((await action(received)).status).toBe(200);
    await tick("arm");
    await tick("mac");
    const root = join(dir, "mac", "run-" + run);
    const state = JSON.parse(readFileSync(join(root, "state.json"), "utf8"));
    expect(readFileSync(join(state.path, "file"), "utf8")).toBe("workingarmmac");
    expect(readFileSync(join(repo, "file"), "utf8")).toBe("working");
    expect(JSON.parse(readFileSync(join(root, "step-2/checkpoint.txt"), "utf8"))).toMatchObject({ previousSummary: "done" });
    const review = (...args: string[]) => promisify(execFile)(process.execPath, [
      "deploy/linux/review.mjs", join(dir, "mac.json"), String(run), ...args,
    ]);
    const preview = (await review()).stdout;
    expect(preview).toContain("+workingarmmac");
    const hash = preview.match(/Review SHA256 ([a-f0-9]{64})/)![1]!;
    expect(readFileSync(join(repo, "file"), "utf8")).toBe("working");
    writeFileSync(join(repo, "file"), "unrelated edit");
    await expect(review("--apply", hash)).rejects.toThrow("Original checkout changed");
    expect(readFileSync(join(repo, "file"), "utf8")).toBe("unrelated edit");
    writeFileSync(join(repo, "file"), "working");
    writeFileSync(join(state.path, "file"), "tampered");
    await expect(review("--apply", hash)).rejects.toThrow("Returned checkout changed");
    writeFileSync(join(state.path, "file"), "workingarmmac");
    await expect(review("--apply", "0".repeat(64))).rejects.toThrow("Review digest mismatch");
    await review("--apply", hash);
    expect(readFileSync(join(repo, "file"), "utf8")).toBe("workingarmmac");
    expect(git("diff", "--cached")).toBe("");
    await expect(review("--apply", hash)).rejects.toThrow("Original checkout changed");
    const back = await view();
    expect(back.canRelease).toBe(true);
    expect((await action(back, "release")).status).toBe(200);
    expect((await action(back, "release")).ok).toBe(false);
    resumeRun(db, run);
    expect((await view()).phase).toBe("running");
    writeFileSync(file, "[]");
    expect((await host()).fleet).toEqual([]);
    await expect(tick("arm")).rejects.toThrow("403");
  } finally {
    vi.unstubAllEnvs();
    await server.close();
    db.close();
  }
}, 45000);
