// Bench-only logging forwarder: listens on <port>, forwards every request to VibeProxy (127.0.0.1:8317)
// unchanged and streams the response back. For each chat request it writes the body to <dir>/req-NNN.json
// and appends one summary line to <dir>/tap.log (message hashes show where a prefix diverges).
import http from "node:http";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
const [port, dir] = process.argv.slice(2);
mkdirSync(dir, { recursive: true });
let n = 0;
const h = (v) => createHash("sha1").update(JSON.stringify(v)).digest("hex").slice(0, 8);
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    if (req.method === "POST" && req.url.includes("chat/completions")) {
      const id = String(++n).padStart(3, "0");
      writeFileSync(`${dir}/req-${id}.json`, body);
      try {
        const j = JSON.parse(body.toString("utf8"));
        const msgs = j.messages ?? [];
        appendFileSync(`${dir}/tap.log`, JSON.stringify({
          id, at: new Date().toISOString(), model: j.model, prompt_cache_key: j.prompt_cache_key ?? null,
          prompt_cache_retention: j.prompt_cache_retention ?? null, tools: j.tools ? h(j.tools) : null,
          roles: msgs.map((m) => m.role[0]).join(""), hashes: msgs.map(h),
          chars: body.length,
        }) + "\n");
      } catch {}
    }
    const up = http.request({ host: "127.0.0.1", port: 8317, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on("error", (e) => { res.writeHead(502); res.end(String(e)); });
    up.end(body);
  });
}).listen(Number(port), "127.0.0.1", () => console.log(`tap on ${port} -> 8317, logging to ${dir}`));
