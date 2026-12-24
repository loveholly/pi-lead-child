import { validWorkerId } from "@pi-lead-child/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer,type Server } from "node:http";
import { once } from "node:events";
import { ensureWorker, prepareTunnel, sshDeployments, type SshDeployment } from "@pi-lead-child/engine";
import { workerNodes, type Db } from "@pi-lead-child/store";

// Never forward the actual loopback gateway. The SSH account receives a private
// Unix socket serving only worker registration and segment-scoped inference.
export class WorkerTunnels {
  private relay?:Server;
  private readonly processes=new Map<string,ChildProcess>();
  private readonly dialing=new Set<string>();
  private readonly retries=new Map<string,NodeJS.Timeout>();
  private closed=false;
  private syncing:Promise<void>=Promise.resolve();

  private monitor?:NodeJS.Timeout;
  constructor(private db:Db,private server:Server) {}

  private ensureServices() {
    if(this.closed||!this.db.open)return;
    const nodes=workerNodes(this.db);
    for(const host of sshDeployments(this.db)) {
      if(this.processes.has(host.deployment) && nodes.some(h=>h.target===host.target&&!h.online))
        void ensureWorker(host).catch(()=>{});
    }
  }

  sync() {
    this.syncing=this.syncing.catch(()=>{}).then(()=>this.reconcile());
    return this.syncing;
  }

  private async reconcile() {
    if(this.closed) return;
    const hosts=sshDeployments(this.db);
    for(const [name,child] of this.processes) {
      if(!hosts.some(h=>h.deployment===name)){
        this.processes.delete(name);
        child.kill();
      }
    }
    if(!hosts.length) {
      clearInterval(this.monitor);
      this.monitor=undefined;
      return;
    }
    this.monitor??=setInterval(()=>this.ensureServices(),30000).unref();
    if(!this.relay){
      const relay=createServer((req,res)=>{
        if(req.method==="POST" && /^\/v2\/worker\/model\/[a-f0-9]{32}\/(chat\/completions|responses|v1\/messages)$/.test(req.url??""))
          this.server.emit("request",req,res);
        else res.writeHead(404).end();
      });
      relay.on("upgrade",(req,socket,head)=>{
        if(req.url!=="/v2/worker/connect") return socket.destroy();
        this.server.emit("upgrade",req,socket,head);
      });
      relay.listen(0,"127.0.0.1");
      await once(relay,"listening");
      if(this.closed){relay.close();return;}
      this.relay=relay;
    }
    const port=(this.relay.address() as {port:number}).port;
    for(const host of hosts)if(!this.processes.has(host.deployment) && !this.retries.has(host.deployment))this.connect(host,port);
  }

  private connect({target,deployment,socket}:SshDeployment,port:number) {
    if(!/^[a-f0-9]{24}$/.test(deployment) || !validWorkerId(target)
        || !/^\/[a-zA-Z0-9_./-]+$/.test(socket) || socket.includes("/../")
        || !socket.endsWith("/.local/share/plc/worker-v2/"+deployment+"/gateway.sock"))return;
    void this.dial(target,deployment,socket,port);
  }

  private async dial(target:string,deployment:string,socket:string,port:number) {
    if (this.dialing.has(deployment)) return;
    this.dialing.add(deployment);
    try {await prepareTunnel(target,deployment,socket);}
    catch {this.retry(deployment);return;}
    finally {this.dialing.delete(deployment);}
    if (this.closed || !this.db.open || !sshDeployments(this.db).some(h=>h.deployment===deployment))return;
    const child=spawn("/usr/bin/ssh",["-NT","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oConnectTimeout=12",
      "-oServerAliveInterval=12","-oServerAliveCountMax=2","-oForwardAgent=no","-oForwardX11=no","-oPermitLocalCommand=no",
      "-oExitOnForwardFailure=yes","-oStreamLocalBindUnlink=yes","-oControlMaster=no","-S","none",
      "-R",socket+":127.0.0.1:"+port,"--",target],{stdio:"ignore"});
    this.processes.set(deployment,child);
    child.once("error",()=>{});
    child.once("close",()=>{
      if (this.closed || this.processes.get(deployment)!==child) return;
      this.processes.delete(deployment);
      this.retry(deployment);
    });
  }

  private retry(deployment:string) {
    if(this.closed) return;
    this.retries.set(deployment,setTimeout(()=>{
      this.retries.delete(deployment);
      void this.sync().catch(()=>{});
    },5000));
  }

  close() {
    this.closed=true;
    clearInterval(this.monitor);
    this.relay?.close();
    this.relay?.closeAllConnections();
    for(const child of this.processes.values())child.kill();
    for(const timer of this.retries.values())clearTimeout(timer);
    this.processes.clear();
    this.retries.clear();
  }
}
