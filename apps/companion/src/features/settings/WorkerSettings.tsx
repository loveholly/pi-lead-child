import { useEffect, useRef, useState } from 'react';
import { Button, Card, ChoiceGroup, Column, Row, Text, TextField, copyText } from '@pi-lead-child/components';
import type { SshHost, SshRequest, SshView } from '@pi-lead-child/protocol';
import { useModelSettings } from '@/state/hooks';
import { useMessages } from '@/i18n';
import { useGatewayMove } from './gatewayMove';
import { sshMessages } from './ssh.messages';

export type MacChoice={source:'local'|'gateway';model:string};
export type MacCatalog={local:string[];gateway:string[];selected:MacChoice};
type DesktopGateway = {
  models?:()=>Promise<MacCatalog|undefined>;
  selectModel?:(source:MacChoice['source'],model:string)=>Promise<MacCatalog|{error:string}|undefined>;
  target:()=>Promise<string|null>;
  activate:(target:string,digest:string)=>Promise<string>;
};
export function desktopGateway() {
  return typeof window==='undefined' ? undefined : (window as {bytezardLead?:{gateway?:DesktopGateway}}).bytezardLead?.gateway;
}

type Messages = ReturnType<typeof sshMessages>;

export async function localSsh(request: SshRequest, signal?: AbortSignal): Promise<SshView> {
  const response = await fetch('/v1/local/ssh', {
    method:'POST', redirect:'error', headers:{'content-type':'application/json'},
    body:JSON.stringify(request), ...(signal ? {signal} : {}),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

function operationError(m:Messages,code:string) {
  const key = (['timeout','moveFailed','recover','dependencies','sqlite','gatewayPort','gatewayPackage','gatewayNode','gatewayData','gatewayVersion','auth','network','hostKey','python','migration','ssh','target','runtime','model','busy','noTunnel','setup','failedSetup','runtimeMissing'] as const)
    .find(k => code===k);
  return key ? m[key] : m.error;
}

// Keep a single request in flight. A timed out install may still finish on the server.
function useOperation(m: Messages) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  useEffect(() => () => { active.current?.abort(); active.current = null; }, []);
  async function run(label:string, action:(signal:AbortSignal)=>Promise<void>, duration=50000) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError('');
    setBusy(label);
    const timer = setTimeout(() => controller.abort(), duration);
    try {
      await action(controller.signal);
    } catch (e) {
      if (active.current !== controller) return;
      const code = e instanceof Error ? e.message : '';
      setError(controller.signal.aborted ? m.timeout : operationError(m,code));
    } finally {
      clearTimeout(timer);
      if (active.current === controller) { active.current = null; setBusy(''); }
    }
  }
  return { busy, setBusy, error, clear:()=>setError(''), run };
}

function HostPicker({target, change, busy}: {target:string; change:(v:string)=>void; busy:boolean}) {
  const m = useMessages(sshMessages);
  const [aliases, setAliases] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const [lookup,setLookup]=useState(!target);
  useEffect(() => {
    if(!lookup)return;
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(), 8000);
    localSsh({op:'aliases'},controller.signal).then(result=>setAliases(result.aliases ?? []))
      .catch(()=>setFailed(true)).finally(()=>clearTimeout(timer));
    return ()=>{ clearTimeout(timer); controller.abort(); };
  },[lookup]);
  const choices = aliases.filter(name=>name.toLowerCase().includes(target.trim().toLowerCase())).slice(0,6);
  return <Column gap="card-row">
    <Text size="note" tone="secondary">{m.hostHint}</Text>
    <TextField value={target} onChangeText={value=>{setLookup(true);change(value);}} disabled={busy} placeholder={m.alias} variant="filled" size="sm" autoCapitalize="none" autoCorrect={false}/>
    {failed ? <Text size="note" tone="muted">{m.aliasesError}</Text> : null}
    {choices.length && !aliases.includes(target) ? <ChoiceGroup variant="cards" accessibilityLabel={m.alias}
      disabled={busy} options={choices.map(id=>({id,label:id}))} onSelect={change}/> : null}
  </Column>;
}

export function GatewayMove({close}: {close:()=>void}) {
  const m = useMessages(sshMessages);
  const bridge=desktopGateway();
  const {move,session}=useGatewayMove(bridge);
  const [target,setTarget] = useState(move?.target??'');
  const [manual,setManual]=useState(false);
  const managed=!!bridge&&!manual;
  const [manualPlan,setMigration] = useState<SshView['migration']>();
  const migration=managed ? (move?.phase==='ready'?move.plan:undefined) : manualPlan;
  const [copied,setCopied] = useState(false);
  const {run,busy,error:requestError,clear:clearRequest} = useOperation(m);
  const error=move?.phase==='failed'?operationError(m,move.error):requestError;
  function clear(){ session?.clear(); clearRequest(); }
  const command=migration?'plc gateway move '+migration.target+' --confirm '+migration.digest+(migration.memory?' --dump "$PG_DUMP"':''):'';
  return <Column gap="card-row">
    <Text size="card-title" weight="bold">{managed?m.transferGateway:m.move}</Text>
    <Text size="note" tone="secondary">{managed?m.prepareHint:m.moveHint}</Text>
    <HostPicker target={target} busy={!!busy} change={value=>{setTarget(value); setMigration(undefined); setCopied(false); clear();}}/>
    {migration && managed ? <>
      <Text size="body" weight="bold">{migration.target}</Text>
      <Text size="note" mono>{migration.model}</Text>
      <Text size="note" tone={migration.modelReady?'success-dark':'danger-dark'}>{migration.modelReady?m.remoteModelFound:m.remoteModelMissing}</Text>
      {migration.busy ? <Text size="note" tone="warning-dark">{m.returnFirst}</Text> : null}
      {migration.memory ? <Text size="note" tone="warning-dark">{m.memoryBlock}</Text> : null}
      {migration.modelReady && !migration.busy && !migration.memory ? <>
        <Text size="note" tone="warning-dark">{m.releaseWarning}</Text>
        <Button label={m.activate} onPress={()=>void session?.activate()}/>
      </> : null}
    </> : migration?.busy ? <Text role="alert" size="note" tone="warning-dark">{m.returnFirst}</Text> : migration ? <>
      <Text size="note">{m.moving}</Text>
      {migration.memory ? <Text size="note">{m.needsDump}</Text> : null}
      <Text size="code" mono>{command}</Text>
      <Button label={copied?m.copied:m.copy} variant="soft" disabled={!!busy}
        onPress={()=>void copyText(command).then(setCopied)}/>
    </> : null}
    <Row gap="actions">
      <Button label={busy||(managed?m.installGateway:m.checkMove)} variant={migration?"outline":"solid"} disabled={!!busy||!target.trim()} onPress={()=>{
        setMigration(undefined); setCopied(false);
        const host=target.trim();
        if(managed)void session?.prepare(host,signal=>localSsh({op:'prepare',target:host},signal));
        else void run(m.checkingMigration,async signal=>{
          setMigration((await localSsh({op:'plan',target:host},signal)).migration);
        });
      }}/>
      <Button label={m.cancel} variant="outline" disabled={!!busy} onPress={()=>{clear();close();}}/>
    </Row>
    {bridge && !busy ? <Button variant="ghost" label={managed?m.manualMove:m.transferGateway}
      onPress={()=>{setManual(!manual);setMigration(undefined);clear();}}/> : null}
    {error ? <Text role="alert" size="note" tone="danger-dark">{error}</Text> : null}
  </Column>;
}

// Remote releases are registered before the reverse tunnel is necessarily up.
// Poll the read-only inventory, never resend the installation while waiting.
async function verifyWorker(target:string, signal:AbortSignal, first?:SshView) {
  let view = first ?? await localSsh({op:'list'},signal);
  const deadline = Date.now()+30000;
  while (Date.now()<deadline && view.hosts.some(h=>h.target===target && h.transport && !h.online && !h.ready)) {
    await new Promise(resolve=>setTimeout(resolve,1000));
    signal.throwIfAborted();
    view = await localSsh({op:'list'},signal);
  }
  return view;
}

function status(host:SshHost, m:Messages) {
  return host.ready ? m.ready : !host.transport ? m.setup : host.online ? m.runtimeMissing : m.offlineWorker;
}

function AddWorker({hosts, update, close}: {hosts:SshHost[]; update:(hosts:SshHost[])=>void; close:()=>void}) {
  const m = useMessages(sshMessages);
  const {modelSettings} = useModelSettings();
  const [entry,setEntry] = useState('');
  const [env,setEnv] = useState<SshView['environment']>();
  const [mode,setMode] = useState('gateway');
  const [override,setOverride] = useState<string>();
  const [verify,setVerify] = useState(false);
  const [done,setDone] = useState(false);
  const {run,busy,setBusy,error,clear} = useOperation(m);
  const model = (override ?? modelSettings?.brain.chain[0]?.model ?? '').trim();
  const target = entry.trim();
  const legacy = mode==='legacy';
  const duplicate = hosts.some(host=>host.target===target);
  const reason = !env ? (!target ? m.chooseHost : duplicate ? m.already : '') :
    !legacy&&!env.supported ? m.unsupported : mode==='gateway'&&!model ? m.requireModel : '';

  function inspect() {
    void run(m.checking,async signal=>{
      const result=await localSsh({op:'inspect',target},signal);
      if (!result.environment) throw new Error('protocol');
      update(result.hosts);
      if (result.hosts.some(h=>h.target===target)) return;
      setEnv(result.environment);
      setMode(result.environment.supported?'gateway':'legacy');
    });
  }
  function submit() {
    void run(verify?m.verifying:legacy?m.connecting:m.installing,async signal=>{
      if (!verify) {
        const request:SshRequest={op:'add',target,...(legacy?{}:{install:true}),...(mode==='gateway'?{gatewayModel:model}:{})};
        const result=await localSsh(request,signal).catch(e=>{
          if (!legacy && e.message==='ssh') throw new Error('failedSetup');
          throw e;
        });
        update(result.hosts);
        setVerify(true);
        setBusy(m.verifying);
      }
      // Installing registers the node. Only the Gateway can report a live worker.
      const checked = verify ? await localSsh({op:'check',target},signal) : undefined;
      const result = await verifyWorker(target,signal,checked);
      update(result.hosts);
      const host=result.hosts.find(h=>h.target===target);
      if (!host?.ready) throw new Error(legacy?'setup':host?.online?'runtimeMissing':'noTunnel');
      setDone(true);
    },legacy?50000:390000);
  }

  if (done) return <Column gap="card-row">
    <Text size="body" weight="bold" tone="success-dark">{m.verified(target)}</Text>
    <Button label={m.done} variant="soft" onPress={close}/>
  </Column>;
  return <Column gap="card-section">
    <Text size="card-title" weight="bold">{verify ? m.stepVerify : env ? m.stepModel : m.stepHost}</Text>
    {!env ? <HostPicker target={entry} busy={!!busy} change={value=>{setEntry(value);clear();}}/> : <>
      <Text size="body" weight="bold">{target}</Text>
      <Text size="note" tone="secondary">{[env.platform,env.arch,'Python '+env.python].join(' · ')}</Text>
      {!verify ? <>
        <ChoiceGroup variant="radio" value={mode} disabled={!!busy} accessibilityLabel={m.stepModel}
          onSelect={value=>{setMode(value);clear();}} options={[
            {id:'gateway',label:m.managed,description:m.managedHint},
            {id:'worker',label:m.native,description:m.nativeHint},
            {id:'legacy',label:m.legacy,description:m.legacyHint},
          ]}/>
        {mode==='gateway'?<TextField value={override ?? model} onChangeText={value=>{setOverride(value);clear();}}
          disabled={!!busy} placeholder={m.modelId} variant="filled" size="sm" autoCapitalize="none" autoCorrect={false}/> : null}
        {!env.supported && legacy ? <Text size="note">{m.unsupported}</Text> : !legacy ? <Text size="note">{m.automatic}</Text> : null}
      </> : null}
    </>}
    {reason ? <Text size="note" tone="secondary">{reason}</Text> : null}
    <Row gap="actions">
      <Button label={busy || (error ? m.retry : !env ? m.inspect : legacy ? m.attach : m.installWorker)}
        disabled={!!busy||!!reason} onPress={env?submit:inspect}/>
      {env&&!verify ? <Button label={m.previous} disabled={!!busy} variant="outline" onPress={()=>{clear();setEnv(undefined);}}/> : null}
      <Button label={m.cancel} disabled={!!busy} variant="ghost" onPress={close}/>
    </Row>
    {error ? <Text role="alert" size="note" tone="danger-dark">{error}</Text> : null}
  </Column>;
}

export function WorkerSettings({remote=false}:{remote?:boolean}) {
  const m=useMessages(sshMessages);
  const [hosts,setHosts]=useState<SshHost[]>([]);
  const [adding,setAdding]=useState(false);
  const [removing,setRemoving]=useState('');
  const [notice,setNotice]=useState('');
  const {run,busy,setBusy,error,clear}=useOperation(m);
  function manage(request:SshRequest) {
    setNotice('');
    setRemoving('');
    void run(request.install?m.installing:request.op==='check'?m.verifying:m.loading,async signal=>{
      let result=await localSsh(request,signal);
      if (request.target && (request.install || request.op==='check')) {
        setBusy(m.verifying);
        result=await verifyWorker(request.target,signal,result);
      }
      if (remote && request.op==='list') {
        setHosts(result.hosts);
        result=await verifyWorker('mac-worker',signal,result);
      }
      setHosts(result.hosts);
      const host=result.hosts.find(h=>h.target===request.target);
      if (host) setNotice(host.target+' · '+status(host,m));
      if (request.op==='remove' && request.target) setNotice(m.removed(request.target));
    },request.install?390000:90000);
  }
  useEffect(()=>{ manage({op:'list'}); },[]);
  return <Card p="page-card" rounded="xl" gap="card-section">
    <Text size="card-title" weight="extrabold">{m.workers}</Text>
    <Text size="secondary" tone="secondary">{remote?m.remoteWorkersHint:m.workersHint}</Text>
    {adding ? <AddWorker hosts={hosts} update={setHosts} close={()=>{setAdding(false);manage({op:'list'});}}/> : <>
      {hosts.map(host=>{
        const {target,capabilities:caps}=host;
        return <Column key={target} gap="card-row">
          <Row gap="inline-item">
            <Text size="body" weight="bold">{target}</Text>
            <Text size="label" tone={host.ready?'success-dark':'secondary'}>{status(host,m)}</Text>
          </Row>
          <Text size="note" tone="muted">{host.transport ? [host.managed?m.managed:m.native,caps?.model??m.defaultModel,
            caps?.runtime,caps?.platform,caps?.arch].filter(Boolean).join(' · ') : m.legacy}</Text>
          {remote ? null : removing===target ? <>
            <Text size="note" tone="danger-dark">{m.removeAsk(target)}</Text>
            <Row gap="actions">
              <Button label={m.remove} variant="outline" onPress={()=>manage({op:'remove',target})}/>
              <Button label={m.cancel} variant="ghost" onPress={()=>setRemoving('')}/>
            </Row>
          </> : <Row gap="actions">
            <Button label={m.check} disabled={!!busy} variant="soft" onPress={()=>manage({op:'check',target})}/>
            {host.deployment ? <Button label={m.update} disabled={!!busy} variant="outline" onPress={()=>manage({op:'add',target,install:true})}/> : null}
            <Button label={m.remove} disabled={!!busy} variant="ghost" onPress={()=>setRemoving(target)}/>
          </Row>}
        </Column>;
      })}
      {busy||notice ? <Text size="note" tone="secondary">{busy||notice}</Text> : null}
      {error ? <Text role="alert" size="note" tone="danger-dark">{error}</Text> : null}
      <Row gap="actions">
        {!remote ? <Button label={m.addWorker} disabled={!!busy} onPress={()=>{clear();setAdding(true);}}/> : null}
        <Button label={m.refresh} variant="outline" disabled={!!busy} onPress={()=>manage({op:'list'})}/>
      </Row>
    </>}
  </Card>;
}
