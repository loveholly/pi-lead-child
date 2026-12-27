import { createHash,randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { distDir } from "@pi-lead-child/core";
import { isRuntimeId, LOCAL_RUNTIME_ID, runtimeAdapter } from "@pi-lead-child/runtime";
import { runSshHelper,validTarget } from "./ssh-transport.js";
import type { SshRequest } from "@pi-lead-child/protocol";

export const SSH_PI_VERSION = "1.12.0";

export const nodeToolchain=String.raw`overrides=home/'.config/plc/worker-runtime.json'
paths=json.loads(overrides.read_text()) if overrides.is_file() else {}
base=home/'.local/share/plc/toolchain'
base.mkdir(mode=0o700,parents=True,exist_ok=True)
toolLock=(base/'lock').open('a')
fcntl.flock(toolLock,fcntl.LOCK_EX)
def usable(path):
    if not path or not os.path.isabs(path) or not os.access(path,os.X_OK):return False
    try:return subprocess.run([path,'-e','require("node:sqlite");if (+process.versions.node.split(".")[0]<24) process.exit(1)'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=10).returncode==0
    except OSError:return False
node=paths.get('node') or shutil.which('node')
version='24.22.2'
arch={'x86_64':'x64','aarch64':'arm64'}.get(platform.machine())
if not arch: raise ValueError('Unsupported architecture')
name='node-v'+version+'-linux-'+arch
prefix=base/name
if not usable(node):
    node=str(prefix/'bin/node')
    if not usable(node):
        url='https://nodejs.org/dist/v'+version+'/'
        filename=name+'.tar.gz'
        with tempfile.TemporaryDirectory(dir=base) as tmp:
            with urllib.request.urlopen(url+'SHASUMS256.txt',timeout=25) as reply:
                checksum=next(line.split()[0] for line in reply.read().decode().splitlines() if line.split()[-1]==filename)
            archive=P(tmp)/filename
            with urllib.request.urlopen(url+filename,timeout=90) as source,archive.open('wb') as target:shutil.copyfileobj(source,target)
            if hashlib.sha256(archive.read_bytes()).hexdigest()!=checksum: raise ValueError('Node checksum')
            subprocess.run(['tar','-xzf',str(archive),'-C',tmp],check=True)
            (P(tmp)/name).rename(prefix)
    if not usable(node):raise ValueError('Node unavailable')
os.environ['PATH']=str(P(node).parent)+':'+os.environ.get('PATH','/usr/bin:/bin')
`;

// Installer input is JSON on stdin, never part of an SSH command line. The
// remote account can specify nonstandard paths without handing keys to PLC.
export const installScript=String.raw`
import base64,fcntl,gzip,hashlib,json,os,pathlib,platform,re,secrets,shutil,subprocess,sys,tempfile,time,urllib.request
P=pathlib.Path
os.umask(0o077)
req=json.loads(gzip.decompress(sys.stdin.buffer.read()))
def respond(**fields):
    print(json.dumps(dict(version=1,**fields)),flush=True)
    sys.exit(0)
if sys.version_info<(3,9): raise ValueError('Unsupported host')
key=req['deployment']
if not re.fullmatch('[0-9a-f]{24}',key): raise ValueError('Invalid deployment')
home=P.home().resolve()
root=home/'.local/share/plc/worker-v2'/key
root.mkdir(mode=0o700,parents=True,exist_ok=True)
if root.resolve()!=root or root.stat().st_uid!=os.getuid() or root.stat().st_mode&0o077: raise ValueError('Unsafe destination')
lock=(root/'install.lock').open('a')
fcntl.flock(lock,fcntl.LOCK_EX)
socket=str(root/'gateway.sock')
if len(socket.encode())>100 or not re.fullmatch('/[A-Za-z0-9_./-]+',socket): raise ValueError('Unsupported home path')
if req['op']=='prepare':
    import socket as net,stat
    path=P(socket)
    try:
        info=path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid!=os.getuid(): raise ValueError('Unsafe socket')
        with net.socket(net.AF_UNIX) as client:
            client.settimeout(2)
            try:client.connect(socket)
            except ConnectionRefusedError:
                if path.lstat().st_ino!=info.st_ino: raise ValueError('Socket changed')
                path.unlink()
            else:raise ValueError('Already connected')
    except FileNotFoundError:pass
    respond(socket=socket)
if platform.system()!='Linux':raise ValueError('Unsupported host')
config=root/'worker.json'
def write(path,content):
    tmp=path.with_name(path.name+'.'+secrets.token_hex(4))
    tmp.write_bytes(content)
    tmp.replace(path)
def live():
    if not (root/'pid').is_file(): return None
    pid=int((root/'pid').read_text())
    try: args=P('/proc',str(pid),'cmdline').read_bytes().split(b'\0')
    except FileNotFoundError:return None
    return pid if str(config).encode() in args and len(args)>1 and args[1].startswith(str(root).encode()+b'/releases/') else None
def stop():
    pid=live()
    if pid:
        os.kill(pid,15)
        for _ in range(100):
            if not live(): return
            time.sleep(.1)
        raise ValueError('Worker did not stop')
def start(node,release):
    if not re.fullmatch('[0-9a-f]{64}',release) or not os.path.isabs(node): raise ValueError('Invalid release')
    dest=root/'releases'/release
    files=['worker.mjs','launcher-shim.mjs']
    # Support restarting a release installed before the warden was introduced.
    if (dest/'launcher-warden.mjs').is_file():files.append('launcher-warden.mjs')
    if hashlib.sha256(b''.join((dest/file).read_bytes() for file in files)).hexdigest()!=release:
        raise ValueError('Corrupt worker installation')
    env=dict(os.environ,PATH=str(P(node).parent)+':'+os.environ.get('PATH','/usr/bin:/bin'))
    with (root/'worker.log').open('ab') as log:
        proc=subprocess.Popen([node,str(dest/'worker.mjs'),str(config)],cwd=root,stdin=subprocess.DEVNULL,
          stdout=log,stderr=log,env=env,start_new_session=True)
    write(root/'pid',str(proc.pid).encode())
    time.sleep(.6)
    if proc.poll()!=None:raise ValueError('Worker failed to start')
enabled=root/'enabled'
if req['op']=='stop':
    enabled.unlink(missing_ok=True)
    stop()
    respond(stopped=True)
if req['op']=='ensure':
    if enabled.is_file() and not live() and (root/'current').read_text()==req['release']:
        start(enabled.read_text(),req['release'])
    respond(running=bool(live()))
${nodeToolchain}runtime=req['runtime']
binary=paths.get(runtime) or shutil.which(runtime)
if not binary and runtime==req['builtin']:
    version='${SSH_PI_VERSION}'
    path=base/('agent-'+version)
    binary=str(path/'node_modules/.bin'/runtime)
    if not os.access(binary,os.X_OK):
        npm=shutil.which('npm')
        if not npm:raise ValueError('npm unavailable')
        with tempfile.TemporaryDirectory(dir=base) as tmp:
            subprocess.run([npm,'install','--prefix',tmp,'--omit=dev','--no-audit','--no-fund','--ignore-scripts',
                '@earendil-works/pi-coding-agent@'+version],cwd=tmp,stdout=sys.stderr,timeout=120,check=True)
            P(tmp).rename(path)
if not binary or not os.path.isabs(binary) or not os.access(binary,os.X_OK):raise ValueError('Runtime unavailable')
subprocess.run([binary,'--version'],timeout=20,check=True,stdout=subprocess.DEVNULL)
release=req['release']
if not re.fullmatch('[0-9a-f]{64}',release): raise ValueError('Invalid release')
dest=root/'releases'/release
dest.mkdir(parents=True,exist_ok=True)
bundle=[base64.b64decode(req[name],validate=True) for name in ['worker','shim','warden']]
if hashlib.sha256(b''.join(bundle)).hexdigest()!=release:raise ValueError('Bundle checksum')
for filename,content in zip(['worker.mjs','launcher-shim.mjs','launcher-warden.mjs'],bundle):
    if not (dest/filename).exists() or (dest/filename).read_bytes()!=content:write(dest/filename,content)
subprocess.run([node,'--check',str(dest/'worker.mjs')],check=True,timeout=20)
old=json.loads(config.read_text()) if config.is_file() else {}
token=old.get('token') or secrets.token_hex(32)
settings=dict(id=req['id'],endpoint='http://127.0.0.1',socket=socket,token=token,runtime=runtime,
              options=dict(bin=binary),model=req.get('model'),managed=req['managed'])
previous=(root/'current').read_text() if (root/'current').is_file() else None
if not live() or old!=settings or previous!=release:
    stop()
    write(config,json.dumps(settings).encode())
    try:start(node,release)
    except Exception:
        if old and previous and enabled.is_file():
            write(config,json.dumps(old).encode())
            start(enabled.read_text(),previous)
        raise
    write(root/'current',release.encode())
write(enabled,node.encode())
respond(socket=socket,digest=hashlib.sha256(token.encode()).hexdigest(),release=release)
`;

export async function workerBundle(dir:string) {
  const [worker,shim,warden]=await Promise.all(["worker","launcher-shim","launcher-warden"].map(name=>readFile(join(dir,name+".mjs"))));
  return {
    release:createHash("sha256").update(worker).update(shim).update(warden).digest("hex"),
    worker:worker.toString("base64"),shim:shim.toString("base64"),warden:warden.toString("base64"),
  };
}

export type SshDeployment={target:string;deployment:string;socket:string;release:string;runtime:string;model?:string;gatewayModel?:string};
export async function installWorker(request:SshRequest, prior?:SshDeployment,deployment=prior?.deployment ?? randomBytes(12).toString("hex")) {
  const target=request.target;
  if(!validTarget(target)) throw new Error("target");
  const runtime=request.runtime ?? prior?.runtime ?? LOCAL_RUNTIME_ID;
  if (!isRuntimeId(runtime) || (request.gatewayModel && !runtimeAdapter(runtime).createWorker)) throw new Error("runtime");
  const gatewayModel=request.gatewayModel ?? prior?.gatewayModel;
  const model=gatewayModel ?? request.model ?? prior?.model;
  if (model && !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/+-]{0,199}$/.test(model)) throw new Error("model");
  const bundle=await workerBundle(distDir());
  const {release}=bundle;
  const reply=await runSshHelper(target,installScript,{
    op:"install",id:target,runtime,model,managed:!!gatewayModel,builtin:LOCAL_RUNTIME_ID,deployment,...bundle,
  },300000);
  const {socket,digest}=reply;
  if (typeof socket!=="string" || !/^\/[a-zA-Z0-9_./-]+$/.test(socket) || socket.includes("/../") ||
      !socket.endsWith("/.local/share/plc/worker-v2/"+deployment+"/gateway.sock") || reply.release!==release ||
      typeof digest!=="string" || !/^[0-9a-f]{64}$/.test(digest)) throw new Error("protocol");
  return {digest,host:{target,deployment,release,socket,runtime,model,gatewayModel}};
}

export async function prepareTunnel(target:string,deployment:string,socket:string) {
  const reply=await runSshHelper(target,installScript,{op:"prepare",deployment},20000);
  if (reply.socket!==socket) throw new Error("Worker home changed");
}

export async function ensureWorker({target,deployment,release}:SshDeployment) {
  await runSshHelper(target,installScript,{op:"ensure",deployment,release},20000);
}

export async function stopWorker(host:SshDeployment) {
  await runSshHelper(host.target,installScript,{op:"stop",deployment:host.deployment},30000);
}
