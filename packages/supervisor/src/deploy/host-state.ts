import { openDb } from "@pi-lead-child/store";
import Database from "better-sqlite3";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  existsSync, mkdirSync, lstatSync, readdirSync, readFileSync, writeFileSync, mkdtempSync, renameSync,
  createReadStream, createWriteStream, rmSync, utimesSync, realpathSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { claimInstanceLock, daemonLockPath, supervisorLockPath } from "../instance-lock.js";
import { replaceBackup, sqliteIntegrityProblem } from "./backup.js";

const roots = ["lead-sessions", "topic-sessions", "lead-handoffs", "shadow/sessions", "attachments",
  "artifacts/blobs", "capabilities", "config.json", "hindsight/service.json", "hindsight/secrets.sealed"];
type Entry = { name: string; iv: string; tag: string; mtime: number; executable: boolean };
type Manifest = { version: 1; source: string; zone: string; files: Entry[]; hindsight: boolean };
const options = { mode: 0o600, flag: "wx" } as const;

function files(root: string, name: string): string[] {
  const path = join(root, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return [];
  if (!realpathSync(path).startsWith(realpathSync(root) + "/")) throw new Error("External path: " + name);
  if (stat.isDirectory()) return readdirSync(path).flatMap(child => files(root, name + "/" + child));
  if (!stat.isFile()) throw new Error("Only regular files can be moved: " + name);
  return [name];
}

function assertKey(key: Buffer) {
  if (key.length !== 32) throw new Error("Expected a separate 32-byte transfer key");
}

export async function exportHostState(source: string, output: string, key: Buffer,
  optionsIn: { supervised?: boolean; vaultKey?: Buffer; postgresDump?: string; retire?: boolean; stageRemote?:()=>Promise<string> } = {}) {
  assertKey(key);
  source = resolve(source);
  if (!existsSync(join(source, "plc.db"))) throw new Error("Missing PLC database");
  if (resolve(output).startsWith(source + "/")) throw new Error("Use a separate destination");
  // A live supervisor that acknowledged stop_daemon stays stopped. The
  // daemon lock spans backup through retirement. Startup checks the marker
  // after acquiring that same lock, including concurrent explicit starts.
  const supervisor = optionsIn.supervised ? null : claimInstanceLock(supervisorLockPath(source));
  if (!optionsIn.supervised && !supervisor) throw new Error("Stop supervisor before export");
  try {
    const daemon = claimInstanceLock(daemonLockPath(source));
    if (!daemon) throw new Error("Stop daemon before export");
    try {
      if (existsSync(join(source, "primary.retired"))) throw new Error("Already retired");
      const stage = mkdtempSync(join(source, ".export-"));
      try {
        const backup = join(stage, "plc.db");
        await replaceBackup(join(source, "plc.db"), backup);
        const db = new Database(backup, { readonly: true });
        let hindsight: boolean;
        try {
          if (db.prepare("SELECT 1 FROM runs WHERE state IN ('running','starting') LIMIT 1").get()) {
            throw new Error("Pause running tasks before migration");
          }
          if (db.prepare("SELECT 1 FROM kv WHERE key GLOB 'ssh.job.*' OR key GLOB 'ssh.drain.*' LIMIT 1").get()) {
            throw new Error("Return all SSH handoffs and wait for local processes before migration");
          }
          if (db.prepare("SELECT 1 FROM kv WHERE key GLOB 'worker.order.*' AND json_extract(value,'$.expires') > ? LIMIT 1").get(Date.now())) {
            throw new Error("Wait for pending worker transfers before migration");
          }
          if (db.prepare("SELECT 1 FROM kv WHERE key GLOB 'worker.handoff.*' AND json_extract(value,'$.phase') != 'returned' LIMIT 1").get()) {
            throw new Error("Return checked-out worker tickets before migration");
          }
          hindsight = !!db.prepare("SELECT 1 FROM memory_sync LIMIT 1").get() || existsSync(join(source, "hindsight/service.json"));
          if (hindsight && !optionsIn.postgresDump) throw new Error("Hindsight requires a separate pg_dump -Fc snapshot");
          const sealed = db.prepare(`SELECT 1 FROM connections WHERE secret_cipher IS NOT NULL
            UNION ALL SELECT 1 FROM oauth_clients WHERE secret_cipher IS NOT NULL
            UNION ALL SELECT 1 FROM kv WHERE key GLOB 'secret.*' OR key GLOB 'connection.settings_*' LIMIT 1`).get();
          if (!optionsIn.vaultKey && (sealed || existsSync(join(source, "hindsight/secrets.sealed")))) {
            throw new Error("Sealed data requires the original vault key");
          }
        } finally { db.close(); }
        mkdirSync(output, { mode: 0o700 });
        const manifest: Manifest = { version: 1, source, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, files: [], hindsight };
        const add = async (name: string, path: string) => {
          const stat = lstatSync(path);
          if (!stat.isFile()) throw new Error("Not a regular file");
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", key, iv);
          cipher.setAAD(Buffer.from(name));
          await pipeline(createReadStream(path), cipher,
            createWriteStream(join(output, String(manifest.files.length)), { flags: "wx", mode: 0o600 }));
          manifest.files.push({ name, iv: iv.toString("hex"), tag: cipher.getAuthTag().toString("hex"),
            mtime: stat.mtimeMs, executable: !!(stat.mode & 0o100) });
        };
        await add("plc.db", backup);
        if (optionsIn.vaultKey) {
          assertKey(optionsIn.vaultKey);
          const tempKey = join(stage, "vault");
          writeFileSync(tempKey, optionsIn.vaultKey.toString("hex"), options);
          await add("connections.key", tempKey);
        }
        if (hindsight) await add("hindsight/restore.dump", optionsIn.postgresDump!);
        for (const name of roots.flatMap(root => files(source, root))) await add(name, join(source, name));
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        cipher.setAAD(Buffer.from("plc-host-v1"));
        const data = Buffer.concat([cipher.update(JSON.stringify(manifest)), cipher.final()]);
        writeFileSync(join(output, "manifest"), Buffer.concat([iv, cipher.getAuthTag(), data]), options);
        if (optionsIn.retire) {
          const marker=optionsIn.stageRemote ? await optionsIn.stageRemote() : new Date().toISOString();
          writeFileSync(join(source,"primary.retired"),marker,options);
        }
        return { files: manifest.files.length, hindsight };
      } finally { rmSync(stage, { recursive: true, force: true }); }
    } finally { daemon.release(); }
  } finally { supervisor?.release(); }
}

// Only restore into a new, private staging directory. Publish after authenticating every file.
export async function restoreHostState(input: string, destination: string, key: Buffer, mappings: Record<string, string> = {}, activation?:string) {
  assertKey(key);
  destination = resolve(destination);
  if (existsSync(destination)) throw new Error("Target already exists");
  const buf = readFileSync(join(input, "manifest"));
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  decipher.setAAD(Buffer.from("plc-host-v1"));
  const manifest = JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString()) as Manifest;
  if (manifest.version !== 1 || !manifest.files.length) throw new Error("Unsupported backup");
  const stage = mkdtempSync(join(dirname(destination), "." + basename(destination) + "-"));
  try {
    for (const [i, file] of manifest.files.entries()) {
      const path = resolve(stage, file.name);
      if (!path.startsWith(stage + "/")) throw new Error("Invalid archive path");
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const decode = createDecipheriv("aes-256-gcm", key, Buffer.from(file.iv, "hex"));
      decode.setAuthTag(Buffer.from(file.tag, "hex"));
      decode.setAAD(Buffer.from(file.name));
      await pipeline(createReadStream(join(input, String(i))), decode,
        createWriteStream(path, { flags: "wx", mode: file.executable ? 0o700 : 0o600 }));
      utimesSync(path, file.mtime / 1000, file.mtime / 1000);
    }
    const path = join(stage, "plc.db");
    if (!existsSync(path) || sqliteIntegrityProblem(path)) throw new Error("Invalid database");
    const db = openDb(path);
    try {
      const remap = Object.entries({ ...mappings, [manifest.source]: destination }).sort(([a], [b]) => b.length - a.length);
      db.function("relocate", (value: unknown) => {
        if (typeof value !== "string") return null;
        const match = remap.find(([from]) => value === from || value.startsWith(from + "/"));
        return match ? resolve(match[1]) + value.slice(match[0].length) : value;
      });
      db.transaction(() => {
        db.exec(`UPDATE runs SET pid=NULL, session_path=relocate(session_path);
          UPDATE workspaces SET path=relocate(path), repo_root=relocate(repo_root);
          UPDATE items SET workdir=relocate(workdir) WHERE workdir IS NOT NULL;
          UPDATE project_repositories SET repo_root=relocate(repo_root);
          UPDATE capabilities SET asset_path=relocate(asset_path), evaluator_path=relocate(evaluator_path);
          UPDATE bindings SET status='revoked', token_hash=NULL WHERE kind IN ('desktop','cli','companion');
          UPDATE pairings SET status='revoked' WHERE status='pending';
          DELETE FROM kv WHERE key='gateway_x25519_secret_v1' OR key GLOB 'ssh.*';
          DELETE FROM segment_model_grants;
          DELETE FROM worker_nodes;`);
        for (const table of ["triggers", "watches"]) {
          db.prepare("UPDATE " + table + " SET cron_tz=? WHERE cron_expr IS NOT NULL AND cron_tz IS NULL").run(manifest.zone);
        }
      })();
      if (db.prepare("PRAGMA foreign_key_check").get()) throw new Error("Foreign key check failed");
    } finally { db.close(); }
    if (activation) writeFileSync(join(stage,"primary.import-pending"),activation,options);
    if (manifest.hindsight) writeFileSync(join(stage, "memory.restore-pending"), "Check Hindsight before startup", options);
    if (existsSync(destination)) throw new Error("Destination changed during restore");
    renameSync(stage, destination);
    return { files: manifest.files.length, hindsight: manifest.hindsight };
  } finally { rmSync(stage, { force: true, recursive: true }); }
}
