// Drives a running dev daemon: pairs through its DB, sends a fixed list of Lead messages over the
// paired WebSocket, waits for each turn to finish, then waits for an idle compaction.
// Usage: tsx driver.mts <worktree> <dataDir> <port> <workDir> <phase: main|after>
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [W, dataDir, port, work, phase = "main"] = process.argv.slice(2);
const store = await import(join(W, "packages/store/src/index.ts"));
const { default: WebSocket } = await import(join(W, "node_modules/ws/index.js"));

const db = store.openDb(join(dataDir, "plc.db"));
const issued = store.redeemPairing(db, store.createPairing(db, { name: "bench", kind: "companion", scopes: ["chat", "tickets:view"] }).code);
const token = issued.accessToken as string;

const events: any[] = [];
const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/paired/events?token=${token}&protocol=2&after_seq=-1`);
ws.on("message", (raw: unknown) => events.push(JSON.parse(String(raw))));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms: number, what: string) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(250);
  }
}
await until(() => events.some((e) => e.type === "hello.v2"), 30_000, "hello");
ws.send(JSON.stringify({ type: "presence.set", id: "presence", protocolVersion: 2, attended: true }));

async function turns() {
  const r = await fetch(`http://127.0.0.1:${port}/v1/conversation/turns`, { headers: { authorization: `Bearer ${token}` } });
  return (await r.json() as { items: Array<{ id: string; state: string; assistantText: string; error: string | null }> }).items;
}

let n = 0;
async function send(message: string) {
  const id = `cmd-${++n}`;
  const t0 = Date.now();
  ws.send(JSON.stringify({ type: "chat.send", id, protocolVersion: 2, message }));
  await until(() => events.some((e) => e.type === "command.result" && e.id === id), 30_000, "command.result");
  const result = events.find((e) => e.type === "command.result" && e.id === id);
  if (!result.success) throw new Error(`send failed: ${JSON.stringify(result.error)}`);
  const turnId = result.data.turnId as string;
  let turn: any;
  const end = Date.now() + 10 * 60_000;
  for (;;) {
    turn = (await turns()).find((t) => t.id === turnId);
    if (turn && ["completed", "failed", "steered"].includes(turn.state)) break;
    if (Date.now() > end) throw new Error(`turn ${turnId} did not finish`);
    await sleep(1000);
  }
  console.log(JSON.stringify({ at: new Date().toISOString(), n, secs: Math.round((Date.now() - t0) / 1000), state: turn.state, error: turn.error, reply: String(turn.assistantText).slice(0, 160) }));
}

function compactions(): number {
  const dir = join(dataDir, "lead-sessions");
  let count = 0;
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(dir, f), "utf8").split("\n")) if (line.includes('"type":"compaction"')) count++;
  }
  return count;
}

const noTool = "这一轮不要调用任何工具，只凭对话里已有的内容回答，一句话即可。";
if (phase === "main") {
  await send(`请用 read 工具读取 \`${work}/big1.log\` 的完整内容（只调用一次 read，不要用 bash，不要传 offset/limit）。读完只回复一句：这个文件一共有多少行。`);
  await send(`${noTool} big1.log 里 id=0042 那一行的 status 是什么？`);
  await send(`${noTool} big1.log 里 id=0077 那一行的 status 是什么？`);
  await send(`${noTool} big1.log 里 id=0120 那一行的 status 是什么？`);
  await send(`请用 read 工具读取 \`${work}/big2.log\` 的完整内容（只调用一次 read，不要用 bash，不要传 offset/limit）。读完只回复一句：这个文件一共有多少行。`);
  await send(`${noTool} big2.log 里 id=0011 那一行的 status 是什么？`);
  await send(`${noTool} big2.log 里 id=0150 那一行的 status 是什么？`);
  await send(`${noTool} big2.log 里 id=0200 那一行的 status 是什么？`);
  // Leave Lead idle so the idle lane writes a summary (grace and ratio come from the daemon env).
  const before = compactions();
  const t0 = Date.now();
  try {
    await until(() => compactions() > before, 6 * 60_000, "compaction");
    console.log(JSON.stringify({ compacted: true, secs: Math.round((Date.now() - t0) / 1000) }));
  } catch {
    console.log(JSON.stringify({ compacted: false }));
  }
  await sleep(5000);
  await send(`${noTool} 我们刚才读过哪两个文件？`);
  await send(`${noTool} big1.log 一共有多少行？`);
}
ws.close();
db.close();
process.exit(0);
