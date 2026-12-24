import { createServer, request } from "node:http";
import { connect } from "node:net";
import { createReadStream, realpathSync, statSync } from "node:fs";
import { extname, join, sep } from "node:path";
import { once } from "node:events";

const mime: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css",
  ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml", ".ico": "image/x-icon",
  ".ttf": "font/ttf", ".woff": "font/woff", ".woff2": "font/woff2", ".wasm": "application/wasm",
};

// Serve only installed assets. Never give a user-supplied web origin shell IPC or an auto-pair key.
export async function serveInstalledClient(web: string, port: number, gatewaySocket?: string) {
  const root = realpathSync(web);
  if (!statSync(join(root, "settings", "hosts.html")).isFile()) throw new Error("Missing client UI");
  const server = createServer((req, res) => {
    const reject = () => { res.writeHead(404).end(); };
    if (req.headers.host !== origin.slice(7)) return reject();
    if (gatewaySocket && req.url?.startsWith("/v1/")) {
      // Only the installed UI may be a document in the shell's trusted origin.
      if (req.headers["sec-fetch-mode"]==="navigate") return reject();
      const upstream=request({ socketPath:gatewaySocket, path:req.url, method:req.method, headers:req.headers },response=>{
        res.writeHead(response.statusCode??502,{...response.headers,
          "content-security-policy":"default-src 'none'; sandbox","x-content-type-options":"nosniff"});
        response.on("error",()=>res.destroy()).pipe(res);
      });
      upstream.on("error",()=>{if (!res.headersSent) res.writeHead(502);res.end();});
      res.on("close",()=>upstream.destroy());
      req.pipe(upstream);
      return;
    }
    if (req.method !== "GET") return reject();
    try {
      const path = decodeURIComponent(new URL(req.url!, origin).pathname);
      if (path.startsWith("/v1/") || path.includes("\\") || path.split("/").includes("..")) return reject();
      const asset = /^\/ticket\/[1-9]\d*\/?$/.test(path) ? "ticket/[id].html"
        : path === "/" ? "index.html" : extname(path) ? path : path + ".html";
      const file = realpathSync(join(root, asset));
      const type = mime[extname(file)];
      if (!type || !file.startsWith(root + sep) || !statSync(file).isFile()) return reject();
      res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store" });
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
    } catch { reject(); }
  });
  if (gatewaySocket) server.on("upgrade",(req,socket,head)=>{
    if(req.headers.host!==origin.slice(7) || req.headers.origin!==origin ||
       !/^\/v1\/paired\/(events|connect)(\?|$)/.test(req.url??"")) { socket.destroy(); return; }
    const upstream=connect(gatewaySocket,()=>{
      const headers=[];
      for(let i=0;i<req.rawHeaders.length;i+=2) headers.push(req.rawHeaders[i]+": "+req.rawHeaders[i+1]);
      upstream.write("GET "+req.url+" HTTP/1.1\r\n"+headers.join("\r\n")+"\r\n\r\n");
      upstream.write(head);
      socket.pipe(upstream).pipe(socket);
    });
    upstream.on("error",()=>socket.destroy()).on("close",()=>socket.destroy());
    socket.on("error",()=>upstream.destroy()).on("close",()=>upstream.destroy());
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const info = server.address();
  if (!info || typeof info === "string") throw new Error("No local listener");
  const origin = "http://127.0.0.1:" + info.port;
  return { origin, close: () => { server.close(); server.closeAllConnections(); } };
}
