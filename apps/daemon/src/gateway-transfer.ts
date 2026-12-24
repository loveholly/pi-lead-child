import { spawn } from "node:child_process";
import { createHash,randomBytes } from "node:crypto";
import { createReadStream,existsSync,mkdtempSync,readFileSync,readdirSync,renameSync,statSync,writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname,join,resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { removeTree } from "@pi-lead-child/core";
import { defaultKeySource } from "@pi-lead-child/connections";
import { validWorkerId,WORKER_PROTOCOL } from "@pi-lead-child/protocol";
import { LATEST_SCHEMA_VERSION } from "@pi-lead-child/store";
import { exportHostState,restoreHostState } from "@pi-lead-child/supervisor";

const protocol="gateway/1/"+LATEST_SCHEMA_VERSION+"/"+WORKER_PROTOCOL;
const hash=(s:string)=>createHash("sha256").update(s).digest("hex");
type Op="plan"|"stage"|"activate";
type Body=AsyncIterable<Buffer>|Iterable<Buffer>;
export type Transport=(op:Op,body:Body)=>Promise<string>;

// The Worker installer is independent from the Gateway release. Report the
// first missing prerequisite without exposing SSH output to the desktop.
const prerequisites = {
  gatewayPackage: "Install the matching Gateway release in /opt/plc or check read access",
  gatewayNode: "Node must be on the non-interactive SSH PATH",
  gatewayData: "The destination ~/data exists. Choose an unused service account",
};
const checkRemote = 'if [ ! -r /opt/plc/apps/daemon/dist/ops.mjs ]; then echo gatewayPackage; ' +
  'elif ! command -v node >/dev/null 2>&1; then echo gatewayNode; ' +
  'elif [ -e "$HOME/data" ] || [ -L "$HOME/data" ]; then echo gatewayData; ' +
  'else cd /opt/plc && exec node apps/daemon/dist/ops.mjs gateway-receive plan; fi';

export function remote(target:string,slot?:string):Transport {
  if (!validWorkerId(target) || (slot!==undefined && !/^[a-f0-9]{24}$/.test(slot))) throw new Error("target");
  return async(op,body)=>{
    const child=spawn("/usr/bin/ssh",["-T","-oBatchMode=yes","-oStrictHostKeyChecking=yes","-oConnectTimeout=12",
      "-oForwardAgent=no","-oForwardX11=no","-oClearAllForwardings=yes","-oPermitLocalCommand=no","-S","none",
      "--",target,slot ? "cd .local/share/plc/gateways/"+slot+" && exec ./node apps/daemon/dist/ops.mjs gateway-receive "+op+" --managed" : op==="plan" ? checkRemote : "cd /opt/plc && exec node apps/daemon/dist/ops.mjs gateway-receive "+op],
      {stdio:["pipe","pipe","ignore"],timeout:30*60*1000});
    let reply="";
    child.stdout.on("data",b=>{reply+=b.toString();if(reply.length>512)child.kill();});
    const closed=new Promise<void>((resolve,reject)=>{
      child.once("error",reject);
      child.once("close",code=>code===0?resolve():reject(new Error("Check SSH, /opt/plc, Node and the empty remote data directory")));
    });
    await Promise.all([closed,pipeline(Readable.from(body),child.stdin)]);
    return reply.trim();
  };
}

// Binary frames carry a private key, activation digest and encrypted files.
// No arbitrary names, shell arguments, temporary world-readable archives or tar extraction.
async function* frames(dir:string,key:Buffer,digest:string){
  yield key;yield Buffer.from(digest,"hex");
  const count=readdirSync(dir).length;
  for(let i=0;i<count;i++){
    const file=join(dir,i===0?"manifest":String(i-1));
    const size=Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(statSync(file).size));
    yield size;
    yield* createReadStream(file) as AsyncIterable<Buffer>;
  }
}

export async function receiveGateway(dest:string,op:Op,body:Body) {
  if(op==="plan"){
    if(existsSync(dest)) throw new Error("Gateway destination already exists");
    return protocol;
  }
  const input=Readable.from(body)[Symbol.asyncIterator]();
  let buffer:Buffer=Buffer.alloc(0);
  async function take(size:number,eof=false) {
    while(buffer.length<size){
      const next=await input.next();
      if(next.done){
        if(eof && !buffer.length)return Buffer.alloc(0);
        throw new Error("Truncated transfer");
      }
      buffer=Buffer.concat([buffer,next.value]);
    }
    const result=buffer.subarray(0,size);
    buffer=buffer.subarray(size);
    return result;
  }
  if(op==="activate"){
    const secret=(await take(32)).toString("hex");
    const pending=join(dest,"primary.import-pending"),accepted=join(dest,"primary.import-complete");
    const path=existsSync(pending)?pending:accepted;
    if(readFileSync(path,"utf8")!==hash(secret))throw new Error("Wrong activation receipt");
    if(path===pending) renameSync(pending,accepted);
    return hash(secret);
  }
  if(op!=="stage"||existsSync(dest))throw new Error("Invalid destination or stage");
  const pack=mkdtempSync(join(dirname(dest),".plc-incoming-"));
  try{
    const key=await take(32),digest=(await take(32)).toString("hex");
    for(let i=0;;i++){
      const size=await take(8,true);
      if(!size.length)break;
      let bytes=Number(size.readBigUInt64BE());
      if(!Number.isSafeInteger(bytes)||bytes>2**40||i>1e6)throw new Error("Invalid file size");
      const file=await open(join(pack,i===0?"manifest":String(i-1)),"wx",0o600);
      try{
        while(bytes){
          const block=await take(Math.min(bytes,65536));
          await file.writeFile(block);
          bytes-=block.length;
        }
      }finally{await file.close();}
    }
    await restoreHostState(pack,dest,key,{},digest);
    return digest;
  } finally {await removeTree(pack);}
}

export async function transferGateway(options:{
  slot?:string; supervised?:boolean; validateStage?:()=>Promise<void>;
  source:string;target:string;confirm?:string;dump?:string;transport?:Transport;vault?:()=>Promise<Buffer|undefined>;
}){
  const {target,confirm,dump}=options;
  const source=resolve(options.source);
  if(!validWorkerId(target) || !existsSync(join(source,"plc.db")))throw new Error("Check SSH target and source database");
  const transport=options.transport??remote(target);
  const digest=hash(JSON.stringify([source,target,protocol,...(options.slot?[options.slot]:[])])).slice(0,24);
  if(confirm!==undefined&&confirm!==digest)throw new Error("Recheck target and confirmation digest");
  const retired=join(source,"primary.retired");
  if(!existsSync(retired)){
    const reply=await transport("plan",[]);
    if (Object.hasOwn(prerequisites,reply)) {
      throw Object.assign(new Error(prerequisites[reply as keyof typeof prerequisites]),{code:reply});
    }
    if (reply!==protocol) throw Object.assign(new Error("Incompatible Gateway version"),{code:"gatewayVersion"});
    if(!confirm)return {op:"plan",target,digest,protocol,memory:existsSync(join(source,"hindsight/service.json"))};
    if(dump){
      const pg=await open(dump,"r");
      try {
        const header=Buffer.alloc(5);
        await pg.read(header,0,5,0);
        if(header.toString()!=="PGDMP") throw new Error("Use a PostgreSQL custom format dump (-Fc)");
      } finally {await pg.close();}
    }
    const file=join(source,"connections.key");
    const vault=defaultKeySource(file);
    const vaultKey=options.vault ? await options.vault() : vault.read ? await vault.read()??undefined : existsSync(file)?vault.load():undefined;
    const dir=mkdtempSync(join(dirname(source),".plc-backup-"));
    const pack=join(dir,"archive"),key=randomBytes(32),secret=randomBytes(32).toString("hex");
    writeFileSync(join(dir,"key"),key,{mode:0o600,flag:"wx"});
    let sent=false;
    try {
      await exportHostState(source,pack,key,{vaultKey,postgresDump:dump,retire:true,supervised:options.supervised,stageRemote:async()=>{
        sent=true;
        if(await transport("stage",frames(pack,key,hash(secret)))!==hash(secret))throw new Error("Invalid staging receipt");
        await options.validateStage?.();
        return JSON.stringify({secret,target,digest,backup:dir,slot:options.slot});
      }});
    }catch(error){
      if(!sent)await removeTree(dir);
      throw error;
    }
  }
  const receipt=JSON.parse(readFileSync(retired,"utf8"));
  if(receipt.slot!==options.slot||!confirm||receipt.target!==target||receipt.digest!==digest||!/^[0-9a-f]{64}$/.test(receipt.secret))throw new Error("Invalid retired primary");
  if(await transport("activate",[Buffer.from(receipt.secret,"hex")])!==hash(receipt.secret))throw new Error("Retry activation with the same confirmation");
  return {op:"activated",target,digest,backup:receipt.backup,memory:existsSync(join(source,"hindsight/service.json"))};
}
