import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { ModelService } from "@pi-lead-child/model-service";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { enrollWorker, acceptSegmentEvent, createItem, createRun, nextAssignment, openDb, transition, updateRun, workerNodes, workerPresence } from "@pi-lead-child/store";
import { sshHosts } from "@pi-lead-child/engine";
import { createControlPlaneService } from "../src/control-plane.js";
import { startPairedServer } from "../src/paired-server.js";

it.each(["native","managed","denied","cancel"])("runs an outbound worker, managed inference = %s",async mode=>{
  const managed=mode==="managed" || mode==="denied";
  const requests:{url:string;auth?:string;body:string}[]=[];
  const provider=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];
    for await (const data of req) chunks.push(data);
    requests.push({url:req.url!,auth:req.headers.authorization,body:Buffer.concat(chunks).toString()});
    res.writeHead(200,{"content-type":"text/event-stream"});
    const send=(delta:unknown,finish_reason:string|null=null)=>res.write("data: "+JSON.stringify({
      id:"fixture",object:"chat.completion.chunk",model:"test",created:1,
      choices:[{index:0,delta,finish_reason}],
    })+"\n\n");
    send({role:"assistant"});
    if(requests.length===1){
      send({tool_calls:[{index:0,type:"function",id:"call_1",function:{name:"edit",
        arguments:JSON.stringify({path:"source",oldText:"base plus edit",newText:"base plus edit!"})}}]});
      send({},"tool_calls");
    }else{
      send({content:"Changed source"});
      send({},"stop");
    }
    res.end("data: [DONE]\n\n");
  });
  provider.listen(0,"127.0.0.1");
  await once(provider,"listening");
  const providerPort=(provider.address() as {port:number}).port;
  const model=managed?"fixture/test":null;
  const apiKey=randomBytes(32).toString("hex");
  const workerModels=new ModelService(spec=>spec==="fixture/test" ? {
    api:"openai-completions",baseUrl:"http://127.0.0.1:"+providerPort+"/v1",model:"test",apiKey,
  }:undefined);
  const dir=tempDir("plc-ws-worker-"),repo=join(dir,"repo"),file=join(repo,"source");
  mkdirSync(repo);
  const git=(...args:string[])=>execFileSync("git",["-c","user.name=Test","-c","user.email=test@example.com",
    "-c","core.hooksPath=/dev/null","-c","commit.gpgSign=false",...args],{cwd:repo});
  git("init","-q");writeFileSync(file,"base");git("add","source");git("commit","-qm","test");
  writeFileSync(file,"base plus edit");
  const db=openDb(join(dir,"plc.db"));
  const runtime=()=>({model:"stub",sessionId:"test",busy:false,runningItemIds:[],aish:null});
  const listen=(port:number)=>startPairedServer({
    db,controlPlane:createControlPlaneService(db,{runtime}),hello:runtime,chat:()=>"started",
    addClient:()=>()=>{},log:()=>{},
  },{port,workerModels});
  let server=await listen(0);
  const port=server.port,endpoint="http://127.0.0.1:"+port;
  const target="builder",token=randomBytes(32).toString("hex"),config=join(dir,"worker.json");
  const item=createItem(db,{title:"test",brief:"update",workdir:repo,createdBy:"user"});
  transition(db,{itemId:item,to:"active",actor:"system",reason:"test"});
  const run=createRun(db,{itemId:item,model:model??undefined});
  updateRun(db,run,{state:"running"});
  const enrollment={op:"enroll" as const,target,gatewayModel:model??undefined,digest:createHash("sha256").update(token).digest("hex")};
  if (mode==="denied") {
    const response=await fetch(endpoint+"/v1/local/ssh",{
      method:"POST",headers:{authorization:"Bearer "+server.issueAdminToken().accessToken,"content-type":"application/json"},
      body:JSON.stringify(enrollment),
    });
    if (response.status!==200){ provider.close();await server.close();db.close(); }
    expect(response.status).toBe(200);
  } else await sshHosts(db,enrollment);
  if(mode==="denied") {
    try {
      workerPresence(db,target,{runtime:"pi",model,ready:true,capacity:1,steering:false,platform:"linux",arch:"arm64"});
      const {preview}=await sshHosts(db,{op:"preview",target,item});
      await sshHosts(db,{op:"send",target,item,digest:preview!.digest});
      const job=nextAssignment(db,target,workerModels.describe(model!))!;
      const grant=job.inference!.token;
      const request=(key:string,name:string)=>fetch(endpoint+"/v2/worker/model/"+job.key+"/chat/completions",{
        method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json"},
        body:JSON.stringify({model:name,messages:[]}),
      });
      expect((await request(token,"test")).status).toBe(403);
      expect((await request(grant,"different")).ok).toBe(false);
      acceptSegmentEvent(db,target,{type:"run.report",key:job.key,run,epoch:job.epoch,seq:1,
        event:{type:"run.failed",summary:"stopped",changes:{}}});
      expect((await request(grant,"test")).status).toBe(403);
      expect(requests).toEqual([]);
    } finally {provider.close();await server.close();db.close();}
    return;
  }
  const fake=join(dir,"fixture.ts");
  writeFileSync(fake, readFileSync("packages/runtime/testing/fake-pi.ts","utf8")
    .replace("@pi-lead-child/core/testing",fileURLToPath(import.meta.resolve("@pi-lead-child/core/testing")))
    .replace('if (scenario === "slow") { setTimeout(() => finish(cmd), 1500); return; }',
      `if (scenario === "slow") { appendFileSync("source","!");setTimeout(() => finish(cmd), ${mode==="cancel"?25000:2800});return; }`));
  writeFileSync(config,JSON.stringify({id:target,endpoint,token,runtime:"pi",model,managed,
    options:managed?{bin:resolve("node_modules/.bin/pi")}:{bin:resolve("node_modules/.bin/tsx"),prefixArgs:[fake],env:{FAKE_SCENARIO:"slow"}}}),{mode:0o600});
  if(process.env.PLC_TEST_WORKER_BUNDLE) {
    for (const name of ["worker.mjs","launcher-shim.mjs","launcher-warden.mjs"]) copyFileSync(resolve("apps/daemon/dist",name),join(dir,name));
  }
  const args=process.env.PLC_TEST_WORKER_BUNDLE ? [join(dir,"worker.mjs")] : ["--import","tsx","apps/worker-service/src/main.ts"];
  const worker=spawn(process.execPath,[...args,config],{stdio:["ignore","ignore","pipe"]});
  let errors="";
  worker.stderr.on("data",b=>{errors+=b.toString().slice(-400);});
  const stopped=once(worker,"exit");
  async function until(predicate:()=>boolean){
    for(let i=0;i<180;i++){
      if (worker.exitCode!==null) throw new Error("Worker exited: "+errors);
      if (predicate()) return;
      await delay(100);
    }
    throw new Error(JSON.stringify({workers:workerNodes(db),state:db.prepare("SELECT state,last_seq FROM execution_segments").all(),errors}));
  }
  try {
    await until(()=>!!workerNodes(db)[0]?.ready);
    const preview=await sshHosts(db,{op:"preview",target,item});
    const sent=await sshHosts(db,{op:"send",target,item,digest:preview.preview!.digest});
    expect(sent.task?.phase).toBe("starting");
    const state=()=> (db.prepare("SELECT state FROM execution_segments").get() as {state:string}).state;
    if(!managed){
      await until(()=>state()==="running");
      if(mode==="cancel"){
        const interrupted=await sshHosts(db,{op:"cancel",item,digest:sent.task!.key});
        expect(interrupted.task?.cancelling).toBe(true);
        await until(()=>state()==="failed");
        await sshHosts(db,{op:"release",item,digest:sent.task!.key});
        expect(state()).toBe("returned");
        expect(readFileSync(file,"utf8")).toBe("base plus edit");
        return;
      }
      await server.close();
      await delay(3200);
      server=await listen(port);
    }
    await until(()=>state()==="succeeded");
    if(managed) {
      expect(requests).toHaveLength(2);
      for(const request of requests){
        expect(request.auth).toBe("Bearer "+apiKey);
        expect(request.url).toBe("/v1/chat/completions");
        expect(JSON.parse(request.body).model).toBe("test");
        expect(request.body).not.toContain(apiKey);
      }
      expect(db.prepare("SELECT COUNT(*) n FROM segment_model_grants").get()).toEqual({n:0});
    }
    const status=await sshHosts(db,{op:"status",item});
    expect(status.task?.patch).toContain("+base plus edit!");
    await sshHosts(db,{op:"apply",item,digest:status.task!.digest});
    expect(readFileSync(file,"utf8")).toEqual("base plus edit!");
    expect(db.prepare("SELECT COUNT(*) n FROM execution_segment_events WHERE kind='run.started'").get()).toEqual({n:1});
    expect(db.prepare("SELECT count(*) n FROM runs").get()).toEqual({n:1});
  } finally {
    provider.close();worker.kill();await stopped;
    await server.close().catch(()=>{});
    db.close();
  }
},50000);

it("requires both shell and managed worker credentials to switch model sources",async()=>{
  const db=openDb(join(tempDir("plc-desk-server-"),"plc.db"));
  const runtime=()=>({model:"stub",sessionId:"test",busy:false,runningItemIds:[],aish:null});
  const worker=randomBytes(32).toString("hex"),key=randomBytes(32).toString("hex");
  enrollWorker(db,"mac-worker",createHash("sha256").update(worker).digest("hex"),"fixture/test");
  const workerModels=new ModelService(()=>({api:"openai-completions",baseUrl:"http://127.0.0.1/v1",model:"test",apiKey:"private-value"}));
  const server=await startPairedServer({
    db,controlPlane:createControlPlaneService(db,{runtime}),hello:runtime,chat:()=>"started",
    addClient:()=>()=>{},log:()=>{},
    uiActionServices:{leadModels:{catalog:async()=>({models:[{model:"fixture/test"}]})} as never},
  },{port:0,webRoot:tempDir("plc-static-"),sshShellKey:key,workerModels});
  try{
    const origin="http://127.0.0.1:"+server.port;
    const call=(body:object,shell=key,token=worker)=>fetch(origin+"/v1/local/ssh",{method:"POST",headers:{
      origin,"x-bytezard-shell-pairing":shell,authorization:"Bearer "+token,"content-type":"application/json",
    },body:JSON.stringify(body)});
    const read={op:"desktop-models"};
    expect((await call(read,"")).status).toBe(403);
    expect((await call(read,key,"")).ok).toBe(false);
    expect(await (await call(read)).json()).toEqual({hosts:[],desktopModels:{models:["fixture/test"]}});
    expect((await call({op:"desktop-model",model:"local/test"})).status).toBe(200);
    expect((await call({op:"desktop-model",model:"fixture/unlisted",gatewayModel:"fixture/unlisted"})).ok).toBe(false);
    expect((await call({op:"desktop-model",model:"fixture/test",gatewayModel:"fixture/test"})).status).toBe(200);
    expect(await (await call(read)).json()).toMatchObject({desktopModels:{selected:{source:"gateway",model:"fixture/test"}}});
  }finally{await server.close();db.close();}
});
