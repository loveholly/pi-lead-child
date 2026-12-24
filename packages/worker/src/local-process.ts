import { fork } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { distDir } from "@pi-lead-child/core";
import { ExecutionStream, type ExecutionTarget } from "@pi-lead-child/execution";
import {
  AsyncEventQueue, createDefaultRuntimeRegistry, outputCursorOf, reattachLauncher, RuntimeRegistry,
  runtimeAdapter, tagOutputCursor, type AgentRuntime, type LauncherIdentity, type OutputCursor,
  type RuntimeAttachRequest, type RuntimeEvent, type RuntimeExit, type RuntimeHandle, type RuntimeProcess,
  type RuntimeStartRequest,
} from "@pi-lead-child/runtime";

// Private fork IPC for a trusted local adapter. Never deserialize this protocol on a network port.
// The launcher identity, not the temporary IPC process PID, stays in the run ledger.
type Start={op:"start";request:RuntimeStartRequest}|{op:"attach";request:Omit<RuntimeAttachRequest,"launch">;identity:LauncherIdentity};
type Control={op:"send"|"steer"|"interrupt";value:string}|{op:"setProfile";value:{model?:string;effort?:string}}
  |{op:"kill";value:NodeJS.Signals};
type Command=(Start & {runtime:AgentRuntime["id"];options?:unknown})|(Control & {id:number});
type Reply={type:"ready";pid:number|null;launcher?:LauncherIdentity;send:boolean;steer:boolean;profile:boolean}
  |{type:"event";event:RuntimeEvent;cursor?:OutputCursor}|{type:"end"}|{type:"result";exit:RuntimeExit}
  |{type:"process-ended";records:RuntimeProcess["endedProcesses"];omitted:number}
  |{type:"ack";id:number;error?:string}|{type:"error";message:string};
const errorText=(e:unknown)=>e instanceof Error ? e.message : String(e);

export function localRegistry() {
  const defaults=createDefaultRuntimeRegistry();
  const entry=join(distDir(),"worker.mjs");
  if(process.env.PLC_DEV || process.env.PLC_EMBEDDED_WORKER==="1" || !existsSync(entry)) return defaults;
  const target=new LocalProcessTarget(entry);
  return new RuntimeRegistry(defaults.list().map(runtime=>target.bind(runtime)));
}

export class LocalProcessTarget implements ExecutionTarget {
  readonly workerId="local";
  constructor(private readonly entry:string,private readonly options?:unknown) {}
  bind(runtime:AgentRuntime):AgentRuntime {
    return {
      id:runtime.id,profile:runtime.profile,capabilities:runtime.capabilities,
      probe:runtime.probe?.bind(runtime),preflight:runtime.preflight?.bind(runtime),
      start:request=>this.open(runtime.id,{op:"start",request}),
      attach:runtime.attach && (async ({launch,...request})=>{
        try {return await this.open(runtime.id,{op:"attach",request,identity:launch.identity});}
        finally {if(launch.state==="alive") launch.control.close();}
      }),
    };
  }
  private open(runtime:AgentRuntime["id"],start:Start):Promise<RuntimeHandle> {
    return new Promise((resolve,reject)=>{
      const child=fork(this.entry,["--local-ipc"],{execArgv:this.entry.endsWith(".ts")?["--import","tsx"]:[],
        stdio:["ignore","ignore","inherit","ipc"],serialization:"advanced"});
      const queue=new AsyncEventQueue<RuntimeEvent>();
      let finish!:(exit:RuntimeExit)=>void;
      const result=new Promise<RuntimeExit>(resolve=>{finish=resolve;});
      let detached=false,ended=false,requestId=0;
      const pending=new Map<number,{resolve:()=>void;reject:(e:Error)=>void}>();
      const send=(message:Command)=>child.send(message,error=>{if(error)fail(error);});
      function fail(error:Error) {
        reject(error);
        if(!detached && !ended)queue.fail(error);
        finish({ok:false,exitCode:null,signal:null,externalSessionId:null,errorCode:"worker_exit",errorMessage:error.message});
        for(const p of pending.values())p.reject(error);
        pending.clear();
        if(child.connected)child.disconnect();
      }
      function command(control:Control) {
        return new Promise<void>((resolve,reject)=>{
          if(!child.connected) return control.op==="interrupt"?resolve():reject(new Error("Worker disconnected"));
          pending.set(++requestId,{resolve,reject});
          send({...control,id:requestId});
        });
      }
      const proc=Object.assign(new EventEmitter(),{
        pid:undefined as number|undefined, launcher:undefined as LauncherIdentity|undefined,
        endedProcesses:undefined as RuntimeProcess["endedProcesses"],endedProcessesOmitted:0,
        exitCode:null as number|null,signalCode:null as NodeJS.Signals|null,killed:false,
        kill(signal:NodeJS.Signals="SIGTERM"){
          if(!child.connected)return false;
          this.killed=true;
          void command({op:"kill",value:signal}).catch(()=>{});
          return true;
        },
        detach(){
          detached=true;
          if(child.connected)child.disconnect();
        },
      }) satisfies RuntimeProcess;
      const timeout=setTimeout(()=>fail(new Error("Local worker startup timed out")),60000);
      child.on("error",fail);
      child.on("exit",(code,signal)=>{
        clearTimeout(timeout);
        proc.exitCode=code;proc.signalCode=signal;
        proc.emit("exit",code,signal);
        fail(new Error("Local worker exited"));
      });
      child.on("message",(msg:Reply)=>{
        if(detached)return;
        switch(msg.type){
          case "ready":
            clearTimeout(timeout);
            proc.pid=msg.pid??undefined;proc.launcher=msg.launcher;
            resolve({pid:msg.pid,process:proc,events:queue,wait:()=>result,
              interrupt:value=>command({op:"interrupt",value}),
              send:msg.send?value=>command({op:"send",value}):undefined,
              steer:msg.steer?value=>command({op:"steer",value}):undefined,
              setProfile:msg.profile?value=>command({op:"setProfile",value}):undefined});
            break;
          case "event":
            if(msg.cursor)tagOutputCursor(msg.event,msg.cursor);
            queue.push(msg.event);break;
          case "ack":{
            const p=pending.get(msg.id);
            pending.delete(msg.id);
            if(msg.error)p?.reject(new Error(msg.error));else p?.resolve();
            break;
          }
          case "end":ended=true;queue.end();break;
          case "result":finish(msg.exit);break;
          case "process-ended":
            proc.endedProcesses=msg.records;
            proc.endedProcessesOmitted=msg.omitted;
            break;
          case "error":fail(new Error(msg.message));break;
        }
      });
      send({...start,runtime,options:this.options});
    });
  }
}

export function serveLocalWorker() {
  if(!process.send) throw new Error("Expected private IPC channel");
  let handle:RuntimeHandle|undefined,started=false,done=false;
  const controls=new Set<Promise<void>>();
  const send=(reply:Reply)=>new Promise<void>((resolve,reject)=>{
    if(!process.connected)return reject(new Error("Disconnected"));
    process.send!(reply,(error:Error|null)=>error?reject(error):resolve());
  });
  function disconnect() {
    if(!done)handle?.process?.detach?.();
    if(process.connected)process.disconnect?.();
  }
  process.once("disconnect",()=>{disconnect();process.exit(done?0:1);});
  async function receive(msg:Command) {
    if("id" in msg){
      try {
        if(!handle)throw new Error("No runtime");
        if(msg.op==="kill")handle.process?.kill(msg.value);
        else if(msg.op==="setProfile")await handle.setProfile!(msg.value);
        else await handle[msg.op]!(msg.value);
        await send({type:"ack",id:msg.id});
      }catch(e){await send({type:"ack",id:msg.id,error:errorText(e)});}
      return;
    }
    if(started)throw new Error("Worker already started");
    started=true;
    const runtime=runtimeAdapter(msg.runtime).create(msg.options);
    if(msg.op==="start")handle=await runtime.start(msg.request);
    else {
      const launch=await reattachLauncher(msg.identity,msg.request.runId);
      if(launch.state==="gone")throw new Error(launch.reason);
      handle=await runtime.attach!({...msg.request,launch});
    }
    const stream=new ExecutionStream(handle);
    await send({type:"ready",pid:handle.pid,launcher:handle.process?.launcher,send:!!handle.send,steer:!!handle.steer,profile:!!handle.setProfile});
    for(;;){
      const next=await stream.next();
      if(next==="detached"||next.done)break;
      await send({type:"event",event:next.value,cursor:outputCursorOf(next.value)});
    }
    await send({type:"end"});
    const exit=await handle.wait();
    await send({type:"result",exit});
    await stream.processDone;
    await send({type:"process-ended",records:handle.process?.endedProcesses??[],omitted:handle.process?.endedProcessesOmitted??0});
    done=true;
    await Promise.allSettled(controls);
    disconnect();
  }
  process.on("message",(message:Command)=>{
    const action=receive(message).catch(async e=>{
      await send({type:"error",message:errorText(e)}).catch(()=>{});
      disconnect();
    });
    if("id" in message){controls.add(action);void action.finally(()=>controls.delete(action));}
  });
}
