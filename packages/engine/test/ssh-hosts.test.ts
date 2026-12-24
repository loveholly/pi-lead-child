import { expect, it } from "vitest";
import { gzipSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { sshRemote } from "../src/ssh-remote.js";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tempDir } from "@pi-lead-child/core/testing";
import { openDb,createItem,createRun,transition,updateRun,resumeRun,hasWorkerHandoff } from "@pi-lead-child/store";
import { liveChildren } from "../src/children/manager.js";
import { sshHosts } from "../src/ssh-hosts.js";
import { inspectFailure,sshAliases,validTarget,type Exchange } from "../src/ssh-transport.js";
import { runUiAction } from "../src/ui-actions/index.js";

it("rejects SSH options and command strings, and requires local owner authority", async () => {
  for (const s of ["-oProxyCommand=echo", "ssh://test", "user@-host", "a b", "test;pwd", "a\nb", ""]) expect(validTarget(s)).toBe(false);
  expect(validTarget("dev@build.example.com")).toBe(true);
  const db=openDb(join(tempDir("plc-ssh-owner-"),"db"));
  try {
    const request={target:{type:"ssh_host",id:"local"},action:"manage",input:{op:"add",target:"example"}} as const;
    await expect(runUiAction(db,{...request,caller:{kind:"user"}})).rejects.toThrow("Local SSH");
    const outcome=await runUiAction(db,{...request,caller:{kind:"user"},services:{localSsh:async()=>({hosts:[]})}});
    expect(outcome.forLead).toBeNull();
    expect(outcome.eventId).toBeTruthy();
  } finally {db.close();}
});

it("runs the detached remote helper exactly once after its caller exits", async () => {
  const home=tempDir("plc-remote-fixture-");
  const directory=join(home,".config/plc");
  mkdirSync(directory,{recursive:true});
  const script=join(directory,"task.mjs");
  writeFileSync(script,`
    import fs from 'node:fs';
    await new Promise(resolve=>setTimeout(resolve,150));
    fs.appendFileSync("file","!");
    fs.writeFileSync("../checkpoint.next.txt","finished");
  `);
  writeFileSync(join(directory,"ssh-worker.json"),JSON.stringify({command:[process.execPath,script]}));
  const key="d".repeat(32);
  const invoke=(op:string,id=key)=>JSON.parse(execFileSync("python3",["-c",sshRemote],{
    env:{HOME:home,PATH:process.env.PATH},timeout:8000,
    input:gzipSync(JSON.stringify({op,key:id,payload:{files:{file:"test"},ticket:{},checkpoint:{}}})),
  }).toString());
  expect(invoke("probe")).toMatchObject({ready:true});
  expect(invoke("start")).toMatchObject({phase:"running"});
  expect(invoke("start")).toMatchObject({error:"duplicate"});
  let result=invoke("status");
  for(let n=0;n<50&&result.phase==="running";n++){
    await delay(80);
    result=invoke("status");
  }
  expect(result).toMatchObject({phase:"succeeded",changes:{file:"test!"},summary:"finished"});
  const missing="f".repeat(32);
  expect(invoke("status",missing)).toMatchObject({phase:"failed"});
  expect(invoke("start",missing)).toMatchObject({error:"duplicate"});
},20000);

it("pins an exact preview, pauses an active ticket and recovers a lost receipt without replay across restart",async()=>{
  const dir=tempDir("plc-ssh-run-"), repo=join(dir,"work"), file=join(repo,"example");
  mkdirSync(repo);
  const git=(...args:string[])=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.com",
    "-c","core.hooksPath=/dev/null","-c","commit.gpgSign=false",...args],{cwd:repo,encoding:"utf8"}).trim();
  git("init","-q");
  writeFileSync(file,"base");
  writeFileSync(join(repo,".env"),"private");
  symlinkSync(file,join(repo,"link"));
  git("add","-f","example",".env","link");
  git("commit","-qm","baseline");
  writeFileSync(file,"staged");git("add","example");
  writeFileSync(file,"working");
  writeFileSync(join(repo,"untracked"),"private");
  const path=join(dir,"plc.db");
  let db=openDb(path);
  try {
    const item=createItem(db,{title:"test",brief:"repair example",workdir:repo,createdBy:"user"});
    transition(db,{itemId:item,to:"active",actor:"system",reason:"test"});
    const run=createRun(db,{itemId:item});
    updateRun(db,run,{state:"running"});
    const target="builder";
    let starts=0,online=false;
    const rpc:Exchange=async(_target,req)=>{
      if(req.op==="probe")return {ready:true};
      if(req.op==="start"){
        starts++;
        expect(req.payload).toMatchObject({files:{example:"working"},checkpoint:{item,run}});
        throw new Error("lost");
      }
      if(!online)throw new Error("offline");
      return {phase:"succeeded",summary:"ready",changes:{example:"after"}};
    };
    await sshHosts(db,{op:"add",target},rpc);
    const preview=(await sshHosts(db,{op:"preview",target,item},rpc)).preview!;
    expect(preview.files).toEqual(["example"]);
    await expect(sshHosts(db,{op:"preview",target,item,files:[".env"]},rpc)).rejects.toThrow("scope");
    const send={op:"send",target,item,digest:preview.digest} as const;
    const delayed:Exchange=async(t,p)=>{
      if(p.op==="start"){
        await expect(sshHosts(db,{op:"release",item,digest:p.key!},rpc)).rejects.toThrow("busy");
        expect((await sshHosts(db,{op:"status",item},rpc)).task?.phase).toBe("starting");
      }
      return rpc(t,p);
    };
    writeFileSync(file,"other");
    await expect(sshHosts(db,send,rpc)).rejects.toThrow("stale");
    writeFileSync(file,"working");
    await expect(sshHosts(db,send,delayed)).rejects.toThrow("lost");
    db.close();db=openDb(path);
    expect(hasWorkerHandoff(db,item)).toBe(true);
    expect(()=>resumeRun(db,run)).toThrow();
    await expect(sshHosts(db,send,rpc)).rejects.toThrow("stale");
    await expect(sshHosts(db,{op:"remove",target},rpc)).rejects.toThrow("busy");
    expect(starts).toBe(1);
    const status=async()=> (await sshHosts(db,{op:"status",item},rpc)).task!;
    expect((await status()).phase).toBe("offline");
    online=true;
    const job=await status();
    expect(job.patch).toContain("+after");
    const apply={op:"apply",item,digest:job.digest!} as const;
    await expect(sshHosts(db,{...apply,digest:"bad"},rpc)).rejects.toThrow("stale");
    writeFileSync(file,"local edit");
    expect((await status()).conflict).toBe(true);
    await expect(sshHosts(db,apply,rpc)).rejects.toThrow("stale");
    expect(readFileSync(file,"utf8")).toBe("local edit");
    writeFileSync(file,"working");
    await sshHosts(db,apply,rpc);
    expect(readFileSync(file,"utf8")).toBe("after");
    expect(git("show",":example")).toBe("staged");
    await expect(sshHosts(db,apply,rpc)).rejects.toThrow("stale");
    resumeRun(db,run);

    // pauseRun clears the PID before interruption. A failed interrupt must not turn
    // the next send into a second execution, even after reopening the database.
    updateRun(db,run,{pid:process.pid});
    const retry = {...send,digest:(await sshHosts(db,{op:"preview",target,item},rpc)).preview!.digest};
    liveChildren().set(item,{runId:run,streaming:true,proc:{kill(){throw new Error("interrupt failed");}} as never});
    try {
      await expect(sshHosts(db,retry,rpc)).rejects.toThrow("interrupt failed");
    } finally { liveChildren().delete(item); }
    db.close();db=openDb(path);
    await expect(sshHosts(db,retry,rpc)).rejects.toThrow("busy");
    expect(starts).toBe(1);
    expect((await sshHosts(db,{op:"remove",target},rpc)).hosts).toEqual([]);
  } finally {db.close();}
},30000);

it("maps SSH failures to actionable codes without returning raw diagnostics",()=>{
  expect(inspectFailure("Host key verification failed.")).toBe("hostKey");
  expect(inspectFailure("Permission denied (publickey).")).toBe("auth");
  expect(inspectFailure("sh: python3: command not found")).toBe("python");
  expect(inspectFailure("Could not resolve hostname build-box")).toBe("network");
  expect(inspectFailure("unexpected diagnostic")).toBe("ssh");
});

it("only lists concrete aliases, never directives, globs or command options",()=>{
  expect(sshAliases('Host build-box *.dev !skip\n HostName private.example.com\nHOST="other" BUILD-BOX # note\nHost * -bad\nMatch exec "echo no"')).toEqual(["build-box","other"]);
});

it("inspects without registering a host or creating a job directory", async () => {
  const home=tempDir("plc-env-");
  const db=openDb(join(home,"database"));
  try {
    const result=await sshHosts(db,{op:"inspect",target:"build-box"},async (_,packet)=>{
      const out=execFileSync("python3",["-c",sshRemote],{env:{...process.env,HOME:home},input:gzipSync(JSON.stringify(packet))});
      return JSON.parse(out.toString());
    });
    expect(result.environment?.python).toMatch(/^\d+\.\d+$/);
    expect((await sshHosts(db,{op:"list"})).hosts).toEqual([]);
    expect((await import("node:fs")).existsSync(join(home,".local/share/plc"))).toBe(false);
  } finally { db.close(); }
});
