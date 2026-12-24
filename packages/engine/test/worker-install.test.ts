import { execFileSync } from "node:child_process";
import { existsSync,mkdirSync,writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { expect,it } from "vitest";
import { shortTempDir } from "@pi-lead-child/core/testing";
import { installScript, workerBundle } from "../src/ssh-install.js";
import { createHash } from "node:crypto";

it("ships the launcher and its process warden in the checksum of each SSH worker",async()=>{
  const dir=shortTempDir("plc-ship-");
  const write=(name:string,content:string)=>writeFileSync(join(dir,name+".mjs"),content);
  write("worker","entry");
  write("launcher-shim","shim");
  write("launcher-warden","guard");
  const bundle=await workerBundle(dir);
  expect(Buffer.from(bundle.warden,"base64").toString()).toBe("guard");
  expect(bundle.release).toBe(createHash("sha256").update("entryshimguard").digest("hex"));
  expect(installScript).toContain("launcher-warden.mjs");
});

it("can rebind a stale SSH stream socket without unlinking a live listener or a regular file",async()=>{
  const home=shortTempDir("plc-w-"),deployment="b".repeat(24);
  const root=join(home,".local/share/plc/worker-v2",deployment);
  mkdirSync(root,{recursive:true,mode:0o700});
  const socket=join(root,"gateway.sock");
  const env={HOME:home,PATH:process.env.PATH};
  const prepare=()=>execFileSync("python3",["-c",installScript],{
    input:gzipSync(JSON.stringify({op:"prepare",deployment})),env,stdio:["pipe","pipe","pipe"],
  });
  execFileSync("python3",["-c","import socket,sys;s=socket.socket(socket.AF_UNIX);s.bind(sys.argv[1]);s.close()",socket],{env});
  expect(existsSync(socket)).toBe(true);
  prepare();
  expect(existsSync(socket)).toBe(false);
  const server=createServer(s=>s.destroy());
  server.listen(socket);
  await once(server,"listening");
  try {
    expect(()=>prepare()).toThrow();
    expect(existsSync(socket)).toBe(true);
  } finally {server.close();await once(server,"close");}
  writeFileSync(socket,"keep");
  expect(()=>prepare()).toThrow();
  expect(existsSync(socket)).toBe(true);
});
