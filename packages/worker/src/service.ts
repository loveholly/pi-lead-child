import { validWorkerId } from "@pi-lead-child/protocol";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket } from "ws";
import { WORKER_FRAME_LIMIT, WORKER_PROTOCOL, validWorkerCapabilities,
  type Assignment, type GatewayMessage, type WorkerCapabilities, type WorkerMessage } from "@pi-lead-child/protocol";
import { findRuntimeAdapter, type AgentRuntime, type RuntimeHandle } from "@pi-lead-child/runtime";
import { EventJournal } from "./journal.js";
import { executeSegment } from "./execute.js";
import { RunManager } from "./run-manager.js";

interface WorkerConfig {
  endpoint:string; id:string; token:string; runtime:string; model:string|null; directory?:string;
  socket?:string;
  options?:Record<string,unknown>;
  managed?:boolean;
}

class WorkerService {
  private active?:Promise<void>;
  private process?:RuntimeHandle;
  private connection?:WebSocket;
  private stopping=false;
  private cancelled=false;
  private capabilities:WorkerCapabilities;

  constructor(private config:WorkerConfig,private runtime:AgentRuntime,private directory:string,private journal:EventJournal) {
    this.capabilities={platform:process.platform,arch:process.arch,runtime:runtime.id,model:config.model,
      capacity:1,steering:false,ready:false};
    if (!validWorkerCapabilities(this.capabilities)) throw new Error("Invalid worker runtime or model");
  }

  private async execute(job:Assignment) {
    if ((!job.cancelled && !!this.config.managed !== !!job.inference) || !this.capabilities.ready || job.runtime!==this.runtime.id || job.model!==this.config.model)
      throw new Error("Incompatible execution assignment");
    this.journal.reserve(job);
    if (job.cancelled) {
      this.journal.append(job,{type:"run.failed",summary:"Cancelled before launch",changes:{}});
      return;
    }
    this.cancelled=false;
    try {
      await executeSegment(this.directory,this.runtime,job,this.config.endpoint,this.config.socket,event=>{
        if (event.type==="run.completed" && this.cancelled) throw new Error("Interrupted");
        this.journal.append(job,event);
      }, handle=>{
        this.process=handle;
        if (handle && (this.stopping||this.cancelled)) void handle.interrupt("Worker stopping").catch(()=>{});
      });
    } catch {
      // A process whose exit cannot be established must keep the local reservation.
      if (this.process) throw new Error("Unconfirmed worker process exit");
      this.journal.append(job,{type:"run.failed",summary:"Worker execution failed. Inspect the segment directory.",changes:{}});
    }
  }

  private async connect() {
    const url=new URL("/v2/worker/connect",this.config.endpoint);
    url.protocol=url.protocol==="http:" ? "ws:" : "wss:";
    const socket=this.connection=new WebSocket(this.config.socket ? "ws+unix://"+this.config.socket+":/v2/worker/connect" : url,{
      headers:{authorization:"Bearer "+this.config.token},followRedirects:false,
      handshakeTimeout:12000,maxPayload:WORKER_FRAME_LIMIT,perMessageDeflate:false,
    });
    let registered=false, waiting=false, lastReply=Date.now(), lastHeartbeat=0;
    const send=(packet:WorkerMessage)=>socket.send(JSON.stringify(packet));
    const pump=()=>{
      if (!registered || socket.readyState!==WebSocket.OPEN || this.stopping) return;
      if (Date.now()-lastReply>30000) return socket.terminate();
      if (Date.now()-lastHeartbeat>7000) {
        lastHeartbeat=Date.now();
        send({type:"worker.heartbeat"});
      }
      if (waiting) return;
      const report=this.journal.pending();
      if (report) {waiting=true;send(report);}
      else if (!this.active && !this.journal.unfinished() && this.capabilities.ready) {
        waiting=true;
        send({type:"worker.next"});
      }
    };
    const timer=setInterval(pump,500);
    try {
      await new Promise<void>(resolve=>{
        socket.on("error",()=>socket.terminate());
        socket.once("close",()=>resolve());
        socket.once("open",()=>send({type:"worker.register",version:WORKER_PROTOCOL,worker:this.config.id,capabilities:this.capabilities}));
        socket.on("message",data=>{
          if (this.stopping) return;
          try {
            const packet=JSON.parse(data.toString()) as GatewayMessage;
            lastReply=Date.now();
            if (!registered) {
              if (packet.type!=="worker.registered" || packet.version!==WORKER_PROTOCOL) throw new Error();
              registered=true;
              pump();
              return;
            }
            if (packet.type==="worker.heartbeat") return;
            if (packet.type==="run.cancel") {
              const job=this.journal.unfinished();
              if (job && packet.key===job.key && packet.run===job.run && packet.epoch===job.epoch && this.active && !this.cancelled) {
                this.cancelled=true;
                void this.process?.interrupt("Cancelled by Gateway").catch(()=>{this.cancelled=false;});
              }
              return;
            }
            if (!waiting) throw new Error();
            waiting=false;
            if (packet.type==="worker.idle") return;
            if (packet.type==="event.ack") {
              this.journal.acknowledge(packet);
              pump();
              return;
            }
            if (packet.type!=="run.assign" || this.active) throw new Error();
            this.active=this.execute(packet).catch(()=>{
              this.capabilities.ready=false;
              socket.terminate();
            }).finally(()=>{this.active=undefined;});
          } catch {socket.terminate();}
        });
      });
    } finally {clearInterval(timer);this.connection=undefined;}
  }

  async run(signal:AbortSignal) {
    const stop=()=>{
      this.stopping=true;
      this.cancelled=true;
      this.connection?.terminate();
      void this.process?.interrupt("Worker stopping").catch(()=>{});
    };
    signal.addEventListener("abort",stop);
    try {
      let backoff=500;
      while (!signal.aborted) {
        if (!this.active) {
          const result=this.config.managed
            ? await this.runtime.preflight?.({signal})
            : await this.runtime.probe?.({model:this.config.model,signal});
          this.capabilities.ready=!this.journal.unfinished() && (!result || result.ok);
        }
        if (signal.aborted) break;
        const since=Date.now();
        await this.connect();
        if (Date.now()-since>30000) backoff=500;
        if (!signal.aborted) await delay(backoff,undefined,{signal}).catch(()=>{});
        backoff=Math.min(15000,backoff*2);
      }
      await this.active;
    } finally {signal.removeEventListener("abort",stop);}
  }
}

export async function runWorkerService(file:string,signal:AbortSignal,reviewed?:string) {
  if (!file) throw new Error("Expected a worker configuration path");
  const path=await realpath(file);
  if ((await stat(path)).mode & 0o077) throw new Error("Worker config must be private (0600)");
  const config:WorkerConfig=JSON.parse(await readFile(path,"utf8"));
  const url=new URL(config.endpoint);
  if (url.origin!==config.endpoint || !(url.protocol==="https:" || (url.protocol==="http:" && url.hostname==="127.0.0.1"))
      || !/^[a-f0-9]{64}$/.test(config.token) || !validWorkerId(config.id))
    throw new Error("Invalid worker endpoint or identity");
  if (config.socket && (!config.socket.startsWith("/") || url.origin!=="http://127.0.0.1")) throw new Error("Invalid local transport");
  const adapter=findRuntimeAdapter(config.runtime);
  if (!adapter || (config.managed && !adapter.createWorker)) throw new Error("Unsupported worker runtime");
  const directory=resolve(dirname(path),config.directory ?? join("workers",config.id));
  await mkdir(directory,{recursive:true,mode:0o700});
  if ((await stat(directory)).mode & 0o077) throw new Error("Worker directory must be private (0700)");
  const journal=new EventJournal(directory,createHash("sha256").update(JSON.stringify([url.origin,config.id,config.token])).digest("hex"));
  try {
    if (reviewed) {
      const prior=journal.unfinished();
      if (!prior || reviewed!==prior.key) throw new Error("No matching interrupted segment");
      journal.append(prior,{type:"run.failed",summary:"Execution interrupted. Exit checked by operator.",changes:{}});
    }
    const runtime=new RunManager(config.id).bind((adapter.createWorker ?? adapter.create)(config.options));
    await new WorkerService(config,runtime,directory,journal).run(signal);
  } finally {journal.close();}
}
