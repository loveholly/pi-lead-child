import { createServer, request as httpRequest, type Server } from "node:http";
import { once } from "node:events";
import { mkdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { redactSecretText, WORKER_FRAME_LIMIT, type Assignment, type SegmentEvent } from "@pi-lead-child/protocol";
import type { AgentRuntime, RuntimeHandle } from "@pi-lead-child/runtime";
import { resolveRuntimeModel } from "@pi-lead-child/runtime";
import { ExecutionStream } from "@pi-lead-child/execution";
import { SegmentWorkspace } from "./workspace.js";

// Gateway-controlled fields cannot choose a binary, a host path or environment.
export async function executeSegment(
  directory:string, runtime:AgentRuntime, job:Assignment, endpoint:string, socket:string|undefined, emit:(event:SegmentEvent)=>void,
  onHandle:(handle:RuntimeHandle|undefined)=>void,
) {
  const {ticket,checkpoint,files}=job.payload;
  if (job.runtime!==runtime.id || job.run!==checkpoint.run || ticket.id!==checkpoint.item)
    throw new Error("Invalid job");
  const dir=join(directory,job.key);
  await mkdir(dir,{mode:0o700});
  const workspace=await SegmentWorkspace.create(join(dir,"work"),files);
  const env:Record<string,string>={};
  let credentials:string|undefined;
  let relay:Server|undefined;
  try {
  if (job.inference) {
    const {api,token,model}=job.inference;
    const provider=job.model?.split("/")[0];
    if (!provider || job.model!==provider+"/"+model || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Mismatched route");
    const agentDir=join(dir,"agent");
    await mkdir(agentDir,{mode:0o700});
    credentials=join(agentDir,"models.json");
    if (socket) {
      const prefix="/v2/worker/model/"+job.key+"/";
      relay=createServer((req,res)=>{
        if (req.method!=="POST" || !req.url?.startsWith(prefix) || req.headers.origin ||
            (req.headers.authorization!=="Bearer "+token && req.headers["x-api-key"]!==token)) {
          res.writeHead(403).end();return;
        }
        const upstream=httpRequest({socketPath:socket,path:req.url,method:"POST",
          headers:{authorization:"Bearer "+token,"content-type":"application/json"}},reply=>{
          res.writeHead(reply.statusCode??502,{"content-type":reply.headers["content-type"]??"application/json"});
          reply.pipe(res);
        });
        upstream.on("error",()=>res.destroy());
        res.once("close",()=>upstream.destroy());
        req.pipe(upstream);
      });
      relay.listen(0,"127.0.0.1");
      await once(relay,"listening");
      endpoint="http://127.0.0.1:"+(relay.address() as {port:number}).port;
    }
    const route={api,baseUrl:endpoint+"/v2/worker/model/"+job.key,apiKey:token,models:[{id:model,name:model}]};
    await writeFile(credentials,JSON.stringify({providers:{[provider]:route}}),{flag:"wx",mode:0o600});
    env.PI_CODING_AGENT_DIR=agentDir;
    env.PI_OFFLINE="1";
    env.PI_SKIP_VERSION_CHECK="1";
  }
  const handle=await runtime.start({
    itemId:ticket.id,runId:job.run,role:"executor",purpose:"execution",
    workdir:workspace.root,sessionDir:join(dir,"sessions"),launchDir:join(dir,"launch"),
    model:resolveRuntimeModel(runtime.id,job.model),env,
    prompt:"Continue this task in the current workspace. Edit only the selected files. Preserve existing edits. " +
      "Keep completed steps. Never replay external actions or assume an approval. Summarize the result.\n"+
      JSON.stringify({ticket,checkpoint}),
  });
  const stream=new ExecutionStream(handle);
  onHandle(handle);
  let started=false, completed=false, summary="";
  try {
    for (;;) {
      const next=await stream.next();
      if (next==="detached" || next.done) break;
      const event=next.value;
      if (event.runId!==job.run) throw new Error("Wrong run");
      if (event.type==="run.started") {
        if (!started) emit({type:"run.started"});
        started=true;
      } else if (event.type==="run.completed" || event.type==="run.failed") {
        completed=event.type==="run.completed" && event.exitCode===0;
        if (event.type==="run.failed") summary=event.failure.code;
        break;
      } else if (started && ["message.completed","tool.started","tool.completed","tool.failed","usage.updated"].includes(event.type)) {
        if (event.type==="message.completed") summary=redactSecretText(event.text.slice(-3000));
        // Never forward raw tool arguments or output, session handles or environment.
        const usage=event.type==="usage.updated" ? {mode:event.mode,totalTokens:event.totalTokens,inputTokens:event.inputTokens,
          outputTokens:event.outputTokens,cacheReadTokens:event.cacheReadTokens,cacheWriteTokens:event.cacheWriteTokens,costUsd:event.costUsd} : undefined;
        emit({type:"run.event",kind:event.type,usage,summary:event.type==="message.completed" ? summary : ""});
      }
    }
    const exit=await handle.wait();
    completed=completed && exit.ok && started;
  } finally {
    await handle.interrupt("segment ended");
    await stream.processDone;
    onHandle(undefined);
  }
  const changes=completed ? await workspace.changes() : {};
  if (Buffer.byteLength(JSON.stringify(changes))>WORKER_FRAME_LIMIT-32000) throw new Error("Output too large");
  emit({type:completed?"run.completed":"run.failed",summary,changes});
  } finally {
    relay?.close();relay?.closeAllConnections();
    if (credentials) await unlink(credentials).catch(()=>{});
  }
}
