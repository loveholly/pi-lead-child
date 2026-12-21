// The Linux end-to-end check's minimal task (.github/workflows/release-linux.yml, job install-ubuntu). Run it with the installed bundle's Node
// after scripts/linux/install.sh has started the service and pi points at fake-model.mjs:
//
//   ~/.local/share/bytezard-lead/runtime/current/bin/lead-agent scripts/linux/e2e/minimal-task.mjs [--timeout 600]
//
// It goes the way a user does, through plc: create a ticket, confirm it, start it. Then it waits until the executor
// (pi, driven by the fake model) has written e2e-proof.txt in the work directory inside the sandbox and moved the
// ticket to review. It reads the ledger read-only for the stage and the runs, and prints them as evidence.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

function flag(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const home = homedir();
const xdg = process.env.XDG_DATA_HOME?.startsWith("/") ? process.env.XDG_DATA_HOME : join(home, ".local", "share");
const dataDir = process.env.PLC_DATA_DIR ?? join(xdg, "bytezard-lead");
const runtimeRoot = flag("--runtime-root", join(dataDir, "runtime", "current"));
const plc = flag("--plc", join(home, ".local", "bin", "plc"));
const timeoutMs = Number(flag("--timeout", "600")) * 1000;
const proofFile = "e2e-proof.txt";

const require = createRequire(join(runtimeRoot, "package.json"));
const Database = require("better-sqlite3");

function sh(args, { allowFail = false } = {}) {
  console.log(`$ plc ${args.join(" ")}`);
  try {
    const out = execFileSync(plc, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    if (out.trim()) console.log(out.trim());
    return out;
  } catch (error) {
    const text = `${error.stdout ?? ""}${error.stderr ?? ""}`.trim();
    if (text) console.log(text);
    if (allowFail) return null;
    throw new Error(`plc ${args.join(" ")} failed: ${text || error.message}`);
  }
}

function ledger(itemId) {
  const db = new Database(join(dataDir, "plc.db"), { readonly: true, fileMustExist: true });
  try {
    const item = db.prepare("SELECT id, stage, title FROM items WHERE id = ?").get(itemId);
    const runs = db.prepare(
      "SELECT id, role, runtime, state, error_code, substr(coalesce(error_message, ''), 1, 300) AS error FROM runs WHERE item_id = ? ORDER BY id",
    ).all(itemId);
    return { item, runs };
  } finally {
    db.close();
  }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const workdir = mkdtempSync(join(tmpdir(), "plc-e2e-work-"));
sh(["daemon", "status"], { allowFail: true });
sh(["recheck", "pi"], { allowFail: true });
const created = sh(["create", "Linux minimal task", "--brief", `Write ${proofFile} in the work directory, then move the ticket to review.`, "--workdir", workdir]);
const id = Number(/#(\d+)/.exec(created)?.[1]);
if (!id) throw new Error(`could not read the ticket number from: ${created}`);
sh(["item", "confirm", String(id)], { allowFail: true });
sh(["item", "start", String(id)], { allowFail: true });

const started = Date.now();
let last = "";
let state = ledger(id);
for (;;) {
  state = ledger(id);
  const line = `stage=${state.item?.stage} runs=${state.runs.map((run) => `${run.role}:${run.runtime}:${run.state}`).join(",")}`;
  if (line !== last) {
    console.log(`[${Math.round((Date.now() - started) / 1000)}s] ${line}`);
    last = line;
  }
  const executorDone = state.runs.some((run) => run.role === "executor" && run.state === "finished");
  if (["review", "done"].includes(state.item?.stage) && executorDone) break;
  const failed = state.runs.filter((run) => run.state === "failed");
  if (failed.length >= 3 || ["cancelled", "blocked"].includes(state.item?.stage)) break;
  if (Date.now() - started > timeoutMs) break;
  await delay(3_000);
}

console.log(JSON.stringify(state, null, 2));
sh(["show", String(id)], { allowFail: true });
const proof = join(workdir, proofFile);
const proofText = existsSync(proof) ? readFileSync(proof, "utf8").trim() : null;
console.log(`proof file: ${proofText === null ? "missing" : JSON.stringify(proofText)}`);
const ok = ["review", "done"].includes(state.item?.stage) && proofText !== null
  && state.runs.some((run) => run.role === "executor" && run.runtime === "pi" && run.state === "finished");
if (!ok) {
  console.error(`minimal task did not finish: stage=${state.item?.stage}, proof ${proofText === null ? "missing" : "present"}`);
  process.exit(1);
}
console.log(`minimal task finished: ticket #${id} is in ${state.item.stage}, the executor wrote ${proofFile} in the sandbox`);
