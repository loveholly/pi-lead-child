import { runtimeAdapters } from "@pi-lead-child/runtime";

// A fixed remote program. No host names, prompts or filenames are interpolated into the SSH command.
export const sshRemote = String.raw`
import fcntl,gzip,json,os,pathlib,re,shutil,subprocess,sys,time
P=pathlib.Path
os.umask(0o077)
req=json.loads(gzip.decompress(sys.stdin.buffer.read()))
def reply(**fields):
    print(json.dumps(dict(version=1,**fields),ensure_ascii=False),flush=True)
    sys.exit(0)
if req['op']=='inspect':
    import platform
    reply(platform=platform.system(),arch=platform.machine(),python='%d.%d'%sys.version_info[:2])
root=P.home().resolve()/'.local/share/plc/ssh-jobs'
root.mkdir(mode=0o700,parents=True,exist_ok=True)
config=P.home()/'.config/plc/ssh-worker.json'
def runner():
    if config.exists():
        cmd=json.loads(config.read_text())['command']
        if not isinstance(cmd,list) or not cmd or not all(isinstance(s,str) for s in cmd) or not os.path.isabs(cmd[0]) or not os.access(cmd[0],os.X_OK):
            raise ValueError('invalid worker')
        return cmd
    for argv in ${JSON.stringify(runtimeAdapters().flatMap(a => a.sshCommand ? [a.sshCommand] : []))}:
        binary=shutil.which(argv[0])
        if binary: return [binary,*argv[1:]]
if req['op']=='probe':
    reply(ready=bool(runner()))
key=req['key']
if not re.fullmatch('[a-f0-9]{32}',key): raise ValueError('invalid id')
job=root/key
state=job/'state.json'
work=job/'work'
def save(**data):
    tmp=job/'next.json'
    tmp.write_text(json.dumps(data))
    tmp.replace(state)
def path(name):
    if name.startswith('/') or any(s in ('','.','..','.git') for s in name.split('/')): raise ValueError('path')
    f=work/name
    if f.resolve()!=f: raise ValueError('link')
    return f
def run(cmd):
    try:
        payload=json.loads((job/'input.json').read_text())
        work.mkdir()
        for name,text in payload['files'].items():
            f=path(name)
            f.parent.mkdir(parents=True,exist_ok=True)
            f.write_bytes(text.encode())
        for name in ('ticket','checkpoint'):
            (job/(name+'.json')).write_text(json.dumps(payload[name],ensure_ascii=False))
        prompt='Continue this coding task. Preserve prior work. Only edit existing files inside this directory. Do not repeat external actions. Summarize changes and outstanding checks.\n'+json.dumps([payload['ticket'],payload['checkpoint']],ensure_ascii=False)
        env=dict(os.environ,PLC_CHECKPOINT=str(job/'checkpoint.json'),PLC_TICKET_FILE=str(job/'ticket.json'))
        with (job/'output.log').open('wb') as log:
            code=subprocess.run(cmd,cwd=work,env=env,input=prompt.encode(),stdout=log,stderr=subprocess.STDOUT).returncode
        summary=job/'checkpoint.next.txt'
        if not summary.is_file(): summary=job/'output.log'
        with summary.open('rb') as stream:
            stream.seek(max(0,os.fstat(stream.fileno()).st_size-3000))
            text=stream.read().decode(errors='replace')
        changed={}
        total=0
        for name,old in payload['files'].items():
            f=path(name)
            if not f.is_file() or f.stat().st_size>512*1024: raise ValueError('unsupported output')
            new=f.read_bytes().decode()
            if old!=new:
                total+=len(new.encode())
                if total>5*1024*1024: raise ValueError('too big')
                changed[name]=new
        if any(str(f.relative_to(work)) not in payload['files'] for f in work.rglob('*') if not f.is_dir()):
            raise ValueError('new files require review on host')
        save(phase='succeeded' if code==0 else 'failed',summary=text,changes=changed)
    except BaseException:
        save(phase='failed',summary='',changes={})
if req['op']=='start':
    cmd=runner()
    if not cmd: reply(error='runtime')
    try: job.mkdir()
    except FileExistsError: reply(error='duplicate')
    lock=(job/'lock').open('w')
    fcntl.flock(lock,fcntl.LOCK_EX)
    (job/'input.json').write_text(json.dumps(req['payload']))
    save(phase='running')
    pid=os.fork()
    if pid==0:
        os.setsid()
        fd=os.open(os.devnull,os.O_RDWR)
        for i in range(3): os.dup2(fd,i)
        os.close(fd)
        run(cmd)
        os._exit(0)
    reply(phase='running')
if req['op']!='status': reply(error='invalid')
if not job.exists():
    # Reserve a tombstone so a delayed first upload cannot execute after a lost reply.
    try:
        job.mkdir()
        save(phase='failed',changes={},summary='')
    except FileExistsError: pass
if not state.exists(): reply(phase='unknown')
data=json.loads(state.read_text())
if data['phase']=='running':
    lock=(job/'lock').open('a')
    try:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        data=json.loads(state.read_text())
        if data['phase']=='running': data={'phase':'unknown'}
    except BlockingIOError: pass
reply(**data)
`;
