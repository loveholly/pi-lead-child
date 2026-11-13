// Bench-only logging forwarder: listens on <port> and forwards each request to <upstream> (the gateway's origin,
// for example https://llm-gateway.example.com). It sets the Authorization header from the environment variable
// named by KEY_ENV (default GATEWAY_API_KEY), so the daemon config holds only a placeholder and never sees the key.
// Run it with NODE_USE_ENV_PROXY=1 inside the sandbox so fetch goes through the sandbox proxy.
// For each chat request it writes the body to <dir>/req-NNN.json and one summary line to <dir>/tap.log:
// message hashes (they show where a prefix diverges), the HTTP status, the raw usage from the stream, and the
// gateway's remaining quota (any response header whose name has both "quota" and "remaining").
// Error bodies go to <dir>/err-NNN.txt.
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";

const [port, dir, upstream] = process.argv.slice(2);
const keyEnv = process.env.KEY_ENV || "GATEWAY_API_KEY";
const key = process.env[keyEnv];
if (!key) throw new Error(`${keyEnv} is not set`);
mkdirSync(dir, { recursive: true });
let n = 0;
const h = (v) => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 8);
const DROP_REQ = new Set(["host", "authorization", "content-length", "connection", "accept-encoding"]);
const DROP_RES = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"]);

http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", async () => {
    const body = Buffer.concat(chunks);
    const chat = req.method === "POST" && req.url.includes("chat/completions");
    const id = chat ? String(++n).padStart(3, "0") : null;
    const summary = { id, at: new Date().toISOString() };
    if (chat) {
      writeFileSync(`${dir}/req-${id}.json`, body);
      try {
        const j = JSON.parse(body.toString("utf8"));
        const msgs = j.messages ?? [];
        Object.assign(summary, {
          model: j.model, prompt_cache_key: j.prompt_cache_key ?? null, prompt_cache_retention: j.prompt_cache_retention ?? null,
          tools: j.tools ? h(j.tools) : null, roles: msgs.map((m) => m.role[0]).join(""), hashes: msgs.map(h), chars: body.length,
        });
      } catch {}
    }
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) if (!DROP_REQ.has(k)) headers[k] = v;
    headers.authorization = `Bearer ${key}`;
    let up;
    try {
      up = await fetch(upstream + req.url, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
    } catch (e) {
      res.writeHead(502); res.end(String(e));
      if (chat) appendFileSync(`${dir}/tap.log`, JSON.stringify({ ...summary, status: 502, error: String(e) }) + "\n");
      return;
    }
    const out = {};
    up.headers.forEach((v, k) => { if (!DROP_RES.has(k)) out[k] = v; });
    res.writeHead(up.status, out);
    let text = "";
    const reader = up.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      res.write(value);
      if (chat) text += Buffer.from(value).toString("utf8");
    }
    res.end();
    if (!chat) return;
    let usage = null;
    for (const line of text.split("\n")) {
      const data = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
      if (!data.startsWith("{")) continue;
      try { const j = JSON.parse(data); if (j.usage) usage = j.usage; } catch {}
    }
    if (up.status !== 200) writeFileSync(`${dir}/err-${id}.txt`, text);
    appendFileSync(`${dir}/tap.log`, JSON.stringify({
      ...summary, status: up.status,
      prompt_tokens: usage?.prompt_tokens ?? null, cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? null,
      completion_tokens: usage?.completion_tokens ?? null,
      quota_left_usd: [...up.headers].find(([k]) => /quota/.test(k) && /remaining/.test(k))?.[1] ?? null,
      error: up.status !== 200 ? text.slice(0, 300) : undefined,
    }) + "\n");
  });
}).listen(Number(port), "127.0.0.1", () => console.log(`tap on ${port} -> ${upstream}, logging to ${dir}`));
