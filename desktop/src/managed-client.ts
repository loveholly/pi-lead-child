import { request } from "node:http";
import { once } from "node:events";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { serveInstalledClient } from "./client-only.js";
import { readShellPairingKey, SHELL_PAIRING_HEADER } from "./shell-pairing.js";

export interface GatewayPaths { root:string; data:string; node:string }
export function managedReceipt(data:string) {
  try {
    const {slot,target}=JSON.parse(readFileSync(join(data,"primary.retired"),"utf8"));
    return typeof slot==="string" && /^[0-9a-f]{24}$/.test(slot) && typeof target==="string" ? target : null;
  } catch {return null;}
}
export async function gatewayCommand(paths:GatewayPaths, command:"gateway-worker-models"|"gateway-activate"|"gateway-resume", ...args:string[]) {
  const {stdout}=await promisify(execFile)(paths.node,[join(paths.root,"apps/daemon/dist/ops.mjs"),command,...args],{
    cwd:paths.root,env:{...process.env,PLC_DATA_DIR:paths.data,PATH:join(paths.root,"bin")+":"+process.env.PATH},maxBuffer:262144,
  });
  return JSON.parse(stdout.trim().split("\n").at(-1)!);
}

type Choice={source:"local"|"gateway";model:string};
type Catalog={models:string[];selected?:Choice};
type Discovery={models:string[];preferred:string|null;routes:Record<string,{api:string;baseUrl:string}>};
export function defaultDesktopModel(local:string[],preferred:string|null,grant:Choice,saved?:Choice):Choice {
  if(saved)return saved;
  return local.length ? {source:"local",model:preferred&&local.includes(preferred)?preferred:local[0]} : grant;
}

function modelRequest(socketPath:string,origin:string,key:string,token:string,choice?:Choice):Promise<Catalog>{
  return new Promise((resolve,reject)=>{
    const req=request({socketPath,path:"/v1/local/ssh",method:"POST",headers:{
      origin,[SHELL_PAIRING_HEADER]:key,authorization:"Bearer "+token,"content-type":"application/json",
    }},res=>{
      let data="";
      res.setEncoding("utf8");
      res.on("error",reject).on("data",s=>{
        data+=s;
        if(data.length>1048576)res.destroy(new Error("catalog"));
      }).on("end",()=>{
        try{
          const {desktopModels,error}=JSON.parse(data);
          if(res.statusCode!==200||!Array.isArray(desktopModels?.models))throw new Error(error==="busy"?"busy":"catalog");
          resolve(desktopModels);
        }catch(e){reject(e);}
      });
    });
    req.on("error",reject).setTimeout(15000,()=>req.destroy(new Error("timeout")));
    req.end(JSON.stringify(choice?{op:"desktop-model",model:choice.model,
      gatewayModel:choice.source==="gateway"?choice.model:undefined}:{op:"desktop-models"}));
  });
}

export async function connectManaged(paths:GatewayPaths) {
  const {target,port}=await gatewayCommand(paths,"gateway-resume");
  if(!Number.isInteger(port)||port<1024||port>65535||typeof target!=="string"||
      target!==managedReceipt(paths.data)||!/^(?:[\w][\w.-]*@)?[a-zA-Z0-9][\w.-]*$/.test(target))throw new Error("target");
  const key=readShellPairingKey(join(paths.data,"remote-shell.key"));
  if(!key)throw new Error("shell");
  // A private socket keeps the SSH forward out of the local TCP port space.
  const dir=mkdtempSync("/tmp/plc-link-");
  const socket=join(dir,"gateway");
  const config=join(dir,"worker.key");
  const worker=JSON.parse(readFileSync(join(paths.data,"gateway-worker.key"),"utf8"));
  const discovery:Promise<Discovery>=gatewayCommand(paths,"gateway-worker-models")
    .catch(()=>({models:[],preferred:null,routes:{}}));
  let agent:ReturnType<typeof spawn>|undefined;
  let closed=false;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let tunnel:ReturnType<typeof spawn>|undefined;
  function dial(){
    if(closed)return;
    const child=tunnel=spawn("/usr/bin/ssh",["-NT","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oConnectTimeout=12",
      "-oServerAliveInterval=12","-oServerAliveCountMax=2","-oForwardAgent=no","-oForwardX11=no",
      "-oPermitLocalCommand=no","-oStreamLocalBindUnlink=yes","-oExitOnForwardFailure=yes","-S","none",
      "-L",socket+":127.0.0.1:"+port,"--",target],{stdio:"ignore"});
    child.on("error",()=>{});
    child.once("close",()=>{if(!closed)timer=setTimeout(dial,3000);});
  }
  const clean=()=>{
    closed=true; clearTimeout(timer);agent?.kill();tunnel?.kill();
    rmSync(dir,{recursive:true,force:true});
  };
  try {
    dial();
    for(let i=0;i<160&&!existsSync(socket);i++)await delay(125);
    if(!existsSync(socket))throw new Error("tunnel");
    const client=await serveInstalledClient(join(paths.root,"apps/daemon/dist/web"),port,socket);
    const remote=(choice?:Choice)=>modelRequest(socket,client.origin,key,worker.token,choice);
    const [found,initial]=await Promise.all([discovery,remote().catch(()=>undefined)]);
    const local=found.models.filter(m=>/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_][a-zA-Z0-9_.:/+-]{0,180}$/.test(m));
    const grant:Choice={source:"gateway",model:worker.model};
    let selected=initial?.selected??grant;
    let gateway=initial?.models??[];
    let changing=false;
    function startAgent(choice:Choice){
      if(closed)return;
      const managed=choice.source==="gateway";
      // Never substitute a different account when an explicitly chosen local model disappears.
      if(!managed&&!local.includes(choice.model))return;
      const route=!managed&&found.routes[choice.model];
      if(route){
        const provider=choice.model.split("/")[0];
        const id=choice.model.slice(provider.length+1);
        writeFileSync(join(dir,"models.json"),JSON.stringify({providers:{[provider]:{
          ...route,apiKey:"local",authHeader:false,models:[{id,name:id}],
        }}}),{mode:0o600});
      }
      writeFileSync(config,JSON.stringify({...worker,socket,directory:join(paths.data,"gateway-work"),managed,model:choice.model}),{mode:0o600});
      agent=spawn(paths.node,[join(paths.root,"apps/daemon/dist/worker.mjs"),config],{
        cwd:paths.root,stdio:"ignore",env:{...process.env,PLC_DATA_DIR:paths.data,
          ...(route?{PI_CODING_AGENT_DIR:dir}:{}),
          PATH:join(paths.root,"bin")+":"+join(paths.root,"node_modules/.bin")+":"+process.env.PATH},
      });
      agent.on("error",()=>{});
    }
    const preferred=defaultDesktopModel(local,found.preferred,grant,initial?.selected);
    if(initial&&!initial.selected&&preferred.source==="local"){
      const applied=await remote(preferred).catch(()=>undefined);
      selected=applied?.selected??grant;
    }
    startAgent(selected);
    const snapshot=()=>({local,gateway,selected});
    async function models(){
      gateway=(await remote()).models;
      return snapshot();
    }
    async function selectModel(choice:Choice){
      if(closed||changing)return {error:"busy"};
      if(!(choice.source==="local"?local:gateway).includes(choice.model))return {error:"model"};
      changing=true;
      try{
        const next=await remote(choice);
        if(!next.selected)throw new Error("model");
        if(agent&&agent.exitCode===null&&agent.signalCode===null){
          const exit=once(agent,"exit");
          agent.kill();
          await exit;
        }
        selected=next.selected;
        gateway=next.models;
        startAgent(selected);
        return snapshot();
      }catch(e){return {error:e instanceof Error&&e.message==="busy"?"busy":"model"};}
      finally{changing=false;}
    }
    return {origin:client.origin,key,target,models,selectModel,close:()=>{client.close();clean();}};
  } catch(e) {clean();throw e;}
}
