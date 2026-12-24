import { spawn } from "node:child_process";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { sshRemote } from "./ssh-remote.js";

export function validTarget(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 &&
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
}

// Only explicit Host names. Never run ssh -G (Match exec) to populate the picker.
export function sshAliases(config:string):string[] {
  const names = new Map<string,string>();
  for (const line of config.split(/\r?\n/)) {
    const row = /^\s*Host(?:\s*=\s*|\s+)([^#]*)/i.exec(line);
    if (!row) continue;
    for (const token of row[1]!.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []) {
      const name = token.replace(/^(["'])(.*)\1$/, "$2");
      if (validTarget(name) && !name.includes("@") && !names.has(name.toLowerCase())) names.set(name.toLowerCase(),name);
    }
  }
  return [...names.values()];
}

export function inspectFailure(stderr:string) {
  if (/host key verification failed|remote host identification has changed/i.test(stderr)) return "hostKey";
  if (/permission denied|too many authentication failures|signing failed/i.test(stderr)) return "auth";
  if (/python3: (?:command )?not found|python3: no such file/i.test(stderr)) return "python";
  if (/could not resolve hostname|connection (timed out|refused)|network is unreachable|no route to host/i.test(stderr)) return "network";
  return "ssh";
}

export type Packet = { op: "inspect" | "probe" | "start" | "status"; key?: string; payload?: unknown };
export type Exchange = (target: string, req: Packet) => Promise<Record<string, unknown>>;
export const exchange: Exchange = (target,req)=>runSshHelper(target,sshRemote,req,req.op==="start"?180000:35000);

export async function runSshHelper(target:string,program:string,req:object,timeout:number):Promise<Record<string,unknown>> {
  if (!validTarget(target)) throw new Error("target");
  const payload=await promisify(gzip)(JSON.stringify(req));
  const script = Buffer.from(program).toString("base64");
  const args = ["-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oConnectTimeout=12",
    "-oForwardAgent=no", "-oForwardX11=no", "-oClearAllForwardings=yes", "-oPermitLocalCommand=no",
    "-oControlMaster=no", "-S", "none", "--", target, "python3 -c \"import base64;exec(base64.b64decode('" + script + "'))\""];
  return new Promise((resolve, reject) => {
    const inspecting = "op" in req && req.op==="inspect";
    const child = spawn("/usr/bin/ssh", args, { stdio: ["pipe", "pipe", "pipe"], timeout });
    let diagnostic = "";
    child.stderr.on("data",(chunk:Buffer)=>{
      if (inspecting) diagnostic=(diagnostic+chunk.toString()).slice(-4096);
    });
    const data: Buffer[] = [];
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 16 * 1024 * 1024) child.kill();
      else data.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.once("error", () => reject(new Error("ssh")));
    child.once("close", code => {
      if (code !== 0 || bytes > 16 * 1024 * 1024) return reject(new Error(inspectFailure(diagnostic)));
      try {
        const value = JSON.parse(Buffer.concat(data).toString("utf8"));
        if (value.version !== 1 || value.error) throw new Error();
        resolve(value);
      } catch { reject(new Error("protocol")); }
    });
    child.stdin.end(payload);
  });
};
