import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { LOCAL_RUNTIME_ID } from "@pi-lead-child/runtime";
import { distDir } from "@pi-lead-child/core";
import { runSshHelper, nodeToolchain } from "@pi-lead-child/engine";
import { validWorkerId } from "@pi-lead-child/protocol";
import { claimInstanceLock, supervisorRequest } from "@pi-lead-child/supervisor";
import { discoverOpenAICompatibleModels, type LeadModelConfig, loadLeadModelConfig, selectedLeadModelSpec } from "@pi-lead-child/lead";
import { managedDependencies, managedSandbox, stageSandbox, checkSandbox } from "./managed-runtime.js";
import { remote, transferGateway } from "./gateway-transfer.js";

const hash=(text:string)=>createHash("sha256").update(text).digest("hex");
const slotPattern=/^[0-9a-f]{24}$/;
// Discover only opted-in, credential-free loopback routes in the retired local
// profile. URLs stay in the desktop main process, never in the remote catalog.
export async function desktopRoutes(local:LeadModelConfig,fetchImpl:typeof fetch=fetch) {
  const providers=await Promise.all(Object.entries(local.providers).map(async ([name,p])=>{
    if(!URL.canParse(p.baseUrl)||p.apiKey||Object.keys(p.headers??{}).length)return [];
    const u=new URL(p.baseUrl);
    if(!["http:","https:"].includes(u.protocol)||!["127.0.0.1","localhost","[::1]"].includes(u.hostname)
      ||u.username||u.password||u.search||u.hash)return [];
    const found=p.discover===true ? await discoverOpenAICompatibleModels(p.baseUrl,undefined,
      (input,options)=>fetchImpl(input,{...options,redirect:"error",signal:AbortSignal.timeout(3000)})).catch(()=>[]) : [];
    const ids=[...local.models.filter(id=>id.startsWith(name+"/")),...(p.models??[]).map(m=>name+"/"+m.id),
      ...found.map(id=>name+"/"+id)];
    return ids.map(id=>[id,{baseUrl:p.baseUrl,api:p.api??"openai-completions"}] as const);
  }));
  return Object.fromEntries(providers.flat());
}

export function inspectSource(source:string) {
  const db=new Database(join(source,"plc.db"),{readonly:true});
  try {
    const busy=!!db.prepare(`SELECT 1 FROM runs WHERE state IN ('running','starting')
      UNION ALL SELECT 1 FROM kv WHERE key GLOB 'ssh.job.*' OR key GLOB 'ssh.drain.*'
      OR (key GLOB 'worker.order.*' AND json_extract(value,'$.expires')>?)
      OR (key GLOB 'worker.handoff.*' AND json_extract(value,'$.phase')!='returned') LIMIT 1`).get(Date.now());
    const memory=existsSync(join(source,"hindsight/service.json")) || !!db.prepare("SELECT 1 FROM memory_sync LIMIT 1").get();
    return {busy,memory};
  } finally {db.close();}
}

type Checks={busy:boolean;memory:boolean;modelReady:boolean};
export async function cutover<T>(checks:Checks, pause:()=>Promise<unknown>, move:()=>Promise<T>,
  resume:()=>Promise<unknown>, retired:()=>boolean) {
  if (checks.busy) throw new Error("busy");
  if (checks.memory) throw new Error("memory");
  if (!checks.modelReady) throw new Error("model");
  await pause();
  try {return await move();}
  catch(error) {
    if (!retired()) await resume();
    throw error;
  }
}

// Only immutable build outputs go to the target before confirmation.
// Never copy the checkout, the macOS native modules or the user's home.
function releaseFiles() {
  const files:Record<string,string>={};
  function add(dir:string) {
    for(const entry of readdirSync(join(distDir(),dir),{withFileTypes:true})) {
      const name=join(dir,entry.name);
      if(entry.isDirectory() && (dir || name==="assets" || name==="web")) add(name);
      if(entry.isFile() && (dir || name.endsWith(".mjs")) && !name.endsWith(".map"))
        files[name]=readFileSync(join(distDir(),name)).toString("base64");
    }
  }
  add("");
  if(!files["ops.mjs"]||!files["web/index.html"]) throw new Error("gatewayPackage");
  return files;
}

const common=String.raw`
import os,sys,re,gzip,json,hashlib,base64,shutil,platform,fcntl,subprocess,tempfile,time,urllib.request,socket
from pathlib import Path as P
os.umask(0o077)
req=json.loads(gzip.decompress(sys.stdin.buffer.read()))
home=P.home().resolve()
slot=req['slot']
if not re.fullmatch('[0-9a-f]{24}',slot):raise ValueError('slot')
root=home/'.local/share/plc/gateways'/slot
def respond(**kw):
    print(json.dumps(dict(version=1,**kw)),flush=True)
    sys.exit(0)
def private(folder):
    if folder.resolve()!=folder or folder.stat().st_uid!=os.getuid() or folder.stat().st_mode&0o077:raise ValueError('unsafe')
data=root/'data'
`;
export const managedInstall=common+String.raw`
if sys.version_info<(3,9) or platform.system()!='Linux':respond(problem='runtime')
root.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
private(root.parent)
if root.exists():
    private(root)
    if (data/'primary.import-pending').is_file():respond(staged=True)
    if data.exists() or (root/'release').read_text()!=req['release']:respond(problem='gatewayData')
    respond(installed=True)
`+nodeToolchain+String.raw`
with tempfile.TemporaryDirectory(dir=root.parent) as temporary:
    tmp=P(temporary)
    dist=tmp/'apps/daemon/dist'
    dist.mkdir(parents=True)
    for name,encoded in req['files'].items():
        rel=P(name)
        if rel.is_absolute() or '..' in rel.parts:raise ValueError('invalid release')
        file=dist/rel
        file.parent.mkdir(parents=True,exist_ok=True)
        file.write_bytes(base64.b64decode(encoded,validate=True))
    (tmp/'node').symlink_to(node)
    (dist.parent/'package.json').write_text('{"type":"module"}')
    (tmp/'package.json').write_text(json.dumps(dict(name='plc-gateway',private=True,type='module',workspaces=[],dependencies=req['deps'])))
    (tmp/'gateway-runtime.json').write_text('{}')
    (tmp/'release').write_text(req['release'])
    with (tmp/'install.log').open('wb') as log:
        def run(args):
            return subprocess.run(args,cwd=tmp,stdout=log,stderr=log,timeout=420).returncode==0
        if not run(['npm','install','--no-audit','--no-fund','--omit=dev','--ignore-scripts']):respond(problem='dependencies')
        payload=req['sandbox']
        try:
${stageSandbox.split("\n").map(line=>"            "+line).join("\n")}
        except (ValueError,OSError):respond(problem='gatewayPackage')
        if not run([node,'--input-type=module','-e',${JSON.stringify(checkSandbox)}]):respond(problem='gatewayPackage')
        if not run([node,'node_modules/.bin/pi','--version']):respond(problem='dependencies')
        if not run(['npm','rebuild','better-sqlite3']):respond(problem='sqlite')
        if not run([node,'-e',"new (require('better-sqlite3'))(':memory:').close()"]):respond(problem='sqlite')
        if not run([node,'apps/daemon/dist/ops.mjs','gateway-receive','plan','--managed']):respond(problem='gatewayPackage')
    tmp.rename(root)
respond(installed=True)
`;

const control=common+String.raw`
private(root)
os.chdir(root)
node=str(root/'node')
port=req['port']
if not isinstance(port,int) or not 1024<=port<=65535:raise ValueError('port')
os.environ.update(PLC_DATA_DIR=str(data),PLC_GATEWAY_PORT=str(port),PLC_GATEWAY_HOST='127.0.0.1',
    PLC_ALLOW_LOOPBACK_AUTO_PAIR='shell',PLC_VAULT_KEY_SOURCE='file',PLC_EXTENSION_SYNC='off',
    PLC_DESKTOP_NOTIFY='off',PLC_OPEN_FILES='off',PLC_PI_BIN=str(root/'node_modules/.bin/pi'),
    PATH=str(root/'node_modules/.bin')+':'+str(P(node).resolve().parent)+':'+os.environ.get('PATH','/usr/bin:/bin'))
if req['op']=='probe':
    with socket.socket() as s:
        try:s.bind(('127.0.0.1',port))
        except OSError:respond(problem='gatewayPort')
    ok=False
    if req.get('url'):
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req['url'],timeout=8) as r:
                models=json.loads(r.read(4194304)).get('data',[])
                ok=any(m.get('id')==req['model'] for m in models)
        except Exception:pass
    respond(modelReady=ok)
if req['op']=='validate':
    if not (data/'primary.import-pending').is_file():raise ValueError('not staged')
    result=subprocess.run([node,'apps/daemon/dist/ops.mjs','gateway-validate'],input=json.dumps(req['grant']).encode(),stdout=subprocess.DEVNULL,timeout=45)
    respond(verified=result.returncode==0)
if req['op']!='start' or not (data/'primary.import-complete').is_file():raise ValueError('not activated')
def healthy():
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open('http://127.0.0.1:'+str(port)+'/v1/health',timeout=2) as res:
            return json.loads(res.read(8192)).get('ok')==True
    except Exception:return False
def owns():
    if not (data/'plc.sock').exists():return False
    try:
        with socket.socket(socket.AF_UNIX) as s:
            s.settimeout(3)
            s.connect(str(data/'plc.sock'))
            s.sendall(b'{"type":"status"}\n')
            msg=json.loads(s.makefile().readline(1048576))
            return msg['data']['gatewayUrl'].rstrip('/')=='http://127.0.0.1:'+str(port)
    except Exception:return False
lock=(root/'start.lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX)
if not owns():
    if healthy():respond(problem='gatewayPort')
    with (root/'service.log').open('ab') as log:
        proc=subprocess.Popen([node,'apps/daemon/dist/supervisor.mjs'],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True)
    for _ in range(100):
        if healthy() and owns():break
        time.sleep(.4)
if not owns() or not healthy():respond(problem='gatewayStart')
respond(ready=True,key=(data/'shell-pairing.key').read_text().strip())
`;

type Deployment={slot:string;target:string;port:number;model:string;release:string;digest?:string};
const deploymentFile=(source:string,target:string)=>join(source,"gateway-"+hash(target).slice(0,20)+".json");
function readDeployment(source:string,target:string):Deployment {
  const info:Deployment=JSON.parse(readFileSync(deploymentFile(source,target),"utf8"));
  if(!validWorkerId(target)||info.target!==target||!slotPattern.test(info.slot)||!Number.isInteger(info.port)||info.port<1024||info.port>65535)throw new Error("target");
  return info;
}
function save(source:string,d:Deployment) {
  const path=deploymentFile(source,d.target);
  const tmp=path+"."+randomBytes(6).toString("hex");
  writeFileSync(tmp,JSON.stringify(d),{mode:0o600,flag:"wx"});
  renameSync(tmp,path);
}
async function call(d:Deployment,op:string,args:object={}) {
  const reply=await runSshHelper(d.target,op==="install"?managedInstall:control,{op,slot:d.slot,port:d.port,...args},op==="install"?900000:70000);
  if (typeof reply.problem==="string") throw new Error(reply.problem);
  return reply;
}
function modelInfo() {
  const config=loadLeadModelConfig();
  const spec=selectedLeadModelSpec(config)??"";
  const index=spec.indexOf("/");
  const provider=config.providers[spec.slice(0,index)];
  const url=provider?.baseUrl ? new URL(provider.baseUrl.replace(/\/+$/,"")+"/models") : null;
  if (url && (url.username || url.password || url.search || url.hash || !["http:","https:"].includes(url.protocol))) throw new Error("model");
  return {spec,url:url?.href,model:spec.slice(index+1)};
}
async function probe(source:string,d:Deployment) {
  const {spec,url,model}=modelInfo();
  if(spec!==d.model) throw new Error("stale");
  const {modelReady}=await call(d,"probe",{url,model});
  return {...inspectSource(source),modelReady:modelReady===true};
}

// The daemon and the standalone CLI both update the same receipt and worker grant.
export async function exclusiveMigration<T>(source:string,action:()=>Promise<T>) {
  const lock=claimInstanceLock(join(source,"gateway-migration.lock"));
  if(!lock)throw new Error("busy");
  try {return await action();} finally {lock.release();}
}

export function prepareManaged(source:string,target:string) {
  return exclusiveMigration(source,()=>prepare(source,target));
}

async function prepare(source:string,target:string) {
  if(!validWorkerId(target)||existsSync(join(source,"primary.retired")))throw new Error("target");
  const files=releaseFiles();
  const deps=managedDependencies;
  const sandbox=managedSandbox();
  const release=hash(JSON.stringify([files,deps,hash(sandbox)]));
  const prior=existsSync(deploymentFile(source,target))?readDeployment(source,target):null;
  const model=modelInfo().spec;
  const d:Deployment=prior?.release===release?{...prior,model}:
    {slot:randomBytes(12).toString("hex"),target,port:20000+randomBytes(2).readUInt16BE()%30000,model,release};
  save(source,d);
  let result=await call(d,"install",{files,deps,sandbox,release});
  if(result.staged && prior) {
    // Leave an interrupted, uncommitted import fenced. Never overwrite its contents.
    d.slot=randomBytes(12).toString("hex");
    delete d.digest;
    save(source,d);
    result=await call(d,"install",{files,deps,sandbox,release});
  }
  if(!result.installed)throw new Error("gatewayPackage");
  const {digest}=await transferGateway({source,target,slot:d.slot,transport:remote(target,d.slot)});
  d.digest=digest;
  save(source,d);
  return {target,digest,model,...await probe(source,d)};
}

export function migrateManaged(source:string,target:string,digest:string) {
  return exclusiveMigration(source,()=>migrate(source,target,digest));
}

async function migrate(source:string,target:string,digest:string) {
  const d=readDeployment(source,target);
  const marker=join(source,"primary.retired");
  const retired=()=>existsSync(marker);
  if(!digest||d.digest!==digest)throw new Error("stale");
  const transport=remote(target,d.slot);
  const options={source,target,slot:d.slot,transport,confirm:digest};
  if(retired()) return transferGateway(options);
  const checks=await probe(source,d);
  const token=randomBytes(32).toString("hex");
  const workerFile=join(source,"gateway-worker.key");
  const config={token,id:"mac-worker",runtime:LOCAL_RUNTIME_ID,model:d.model,managed:true,endpoint:"http://127.0.0.1"};
  const tmp=workerFile+"."+randomBytes(6).toString("hex");
  writeFileSync(tmp,JSON.stringify(config),{mode:0o600,flag:"wx"});
  renameSync(tmp,workerFile);
  const request={dataDir:source,timeoutMs:45000};
  return cutover(checks,
    ()=>supervisorRequest({type:"stop_daemon"},request),
    ()=>transferGateway({...options,supervised:true,validateStage:async()=>{
      const result=await call(d,"validate",{grant:{model:d.model,digest:hash(token)}});
      if(!result.verified)throw new Error("gatewayValidate");
    }}),
    ()=>supervisorRequest({type:"ensure_running"},request),retired);
}

export async function resumeManaged(source:string) {
  const receipt=JSON.parse(readFileSync(join(source,"primary.retired"),"utf8"));
  const d=readDeployment(source,receipt.target);
  if(receipt.slot!==d.slot||!d.digest||receipt.digest!==d.digest)throw new Error("stale");
  // Replaying the receipt is idempotent. Never bring up the source on an ambiguous activation.
  await migrateManaged(source,d.target,d.digest);
  const {ready,key}=await call(d,"start");
  if(!ready||typeof key!=="string"||!/^[0-9a-f]{64}$/.test(key))throw new Error("gatewayStart");
  const file=join(source,"remote-shell.key");
  const temp=file+"."+randomBytes(6).toString("hex");
  writeFileSync(temp,key,{mode:0o600,flag:"wx"});
  renameSync(temp,file);
  return {target:d.target,port:d.port};
}
