import { useContext, useEffect, useRef, useState } from 'react';
import { Button, Card, Row, Text, TextField, isWeb } from '@pi-lead-child/components';
import type { SshRequest, SshView } from '@pi-lead-child/protocol';
import { WorkerSettings, localSsh } from './WorkerSettings';
import { HostContext } from '@/state/CompanionStateProvider';
import { useMessages } from '@/i18n';
import { sshMessages } from './ssh.messages';

export function SshHosts({ item, remote=false }: { item?: number; remote?: boolean }) {
  const profile = useContext(HostContext);
  const enabled = isWeb && typeof window !== 'undefined' && !!(window as {bytezardLead?:unknown}).bytezardLead && profile?.profiles.active === '';
  if (!enabled) return null;
  return item ? <TicketHandoff item={item}/> : <WorkerSettings remote={remote}/>;
}

function TicketHandoff({item}: {item:number}) {
  const m = useMessages(sshMessages);
  const [view,setView] = useState<SshView>();
  const [target,setTarget] = useState('');
  const [paths,setPaths] = useState('');
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const [confirm,setConfirm] = useState(false);
  const [review,setReview] = useState(false);
  const [endedHere,setEndedHere] = useState(false);
  const [refresh,setRefresh] = useState(0);
  const pending = useRef(false);
  const task = view?.task;
  const preview = view?.preview;
  const ready = view?.hosts.filter(h=>h.ready) ?? [];
  const chosen = target || ready[0]?.target || '';
  const selected=view?.hosts.find(h=>h.target===(task?.target ?? chosen));
  const details=(h:NonNullable<typeof selected>)=>[h.managed?m.managed:m.native,h.capabilities?.model??m.defaultModel,
    h.capabilities?.runtime,h.capabilities?.platform,h.capabilities?.arch].filter(Boolean).join(' · ');
  const folder=task?.epoch ? (selected?.deployment ? '~/.local/share/plc/worker-v2/'+selected.deployment+'/workers/'+task.target+'/'+task.key+'/work' : null)
    : '~/.local/share/plc/ssh-jobs/'+task?.key+'/work';
  const files = paths.split(/[,，]/).map(p=>p.trim()).filter(Boolean);
  async function call(request:SshRequest) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const value = await localSsh({item,...request});
      setView(value);
      if (request.op === 'apply' || request.op === 'release') { setReview(false);setEndedHere(true); }
      if (request.op === 'status') setEndedHere(false);
    } catch (e) {
      const code = e instanceof Error ? e.message : '';
      setError(code === 'scope' ? m.files : (['migration','ssh','target','runtime','model','workspace','size','stale','busy'] as const).map(k=>code===k?m[k]:'').find(Boolean) || m.error);
      if (request.op === 'send') setRefresh(n=>n+1);
    } finally { pending.current=false;setBusy(false);setConfirm(false); }
  }
  useEffect(()=>{
    void call({op:'status'});
  },[item,refresh]);
  useEffect(()=>{
    if (!task || !['starting','running','offline'].includes(task.phase)) return;
    const timer=setTimeout(()=>setRefresh(n=>n+1),6000);
    return ()=>clearTimeout(timer);
  },[task,refresh]);
  if (endedHere) return <Card p="page-card" rounded="xl" gap="card-row">
    <Text size="note">{m.review}</Text>
    <Button label={m.refresh} disabled={busy} variant="soft" onPress={()=>setRefresh(n=>n+1)}/>
  </Card>;
  if (!task && !preview && !(view?.eligible && ready.length) && !error) return null;
  const feedback = error ? <Text size="note" role="alert" tone="danger-dark">{error}</Text> : null;
  const refreshButton=<Button label={m.refresh} variant="soft" disabled={busy} onPress={()=>setRefresh(n=>n+1)} />;
  if (task) {
    const ended = task.phase==='succeeded'||task.phase==='failed';
    return <Card p="page-card" rounded="xl" gap="card-row">
      <Text size="card-title" weight="bold">{task.target}</Text>
      <Text size="body">{task.phase==='running' && selected?.managed ? m.runningManaged : m[task.phase]}</Text>
      {selected?.transport ? <Text size="note">{details(selected)}</Text> : null}
      <Text size="note" tone="muted">{folder?m.remote:m.segment} · {folder??task.key}</Text>
      {task.summary ? <Text size="note">{task.summary}</Text>:null}
      {task.conflict ? <Text size="note">{m.conflict}</Text>:null}
      {!ended && task.epoch ? task.cancelling ? <Text size="note">{m.stopping}</Text> :
        <Button label={m.stop} variant="outline" disabled={busy} onPress={()=>void call({op:'cancel',digest:task.key})}/> : null}
      {ended && !review ? <Button label={m.back} disabled={busy} onPress={()=>setReview(true)}/>:null}
      {ended && review ? <>
        <Text size="note">{m.unlock}</Text>
        {task.patch ? <Text size="note" mono>{task.patch}</Text>:null}
        {confirm ? <>
          <Text size="body">{m.discard}</Text>
          <Button label={m.release} disabled={busy} onPress={()=>void call({op:'release',digest:task.key})}/>
          <Button label={m.cancel} variant="soft" disabled={busy} onPress={()=>setConfirm(false)}/>
        </>:<>
          {task.phase==='succeeded' && task.patch && task.digest ? <Button label={m.apply} disabled={busy} onPress={()=>void call({op:'apply',digest:task.digest})}/>:null}
          <Button label={m.release} variant="soft" disabled={busy} onPress={()=>setConfirm(true)}/>
        </>}
      </>:null}
      {feedback}{refreshButton}
    </Card>;
  }
  return <Card p="page-card" rounded="xl" gap="card-row">
    <Text size="body" weight="bold">{m.cloud} · {chosen}</Text>
    {selected?.transport ? <Text size="note">{details(selected)}</Text> : null}
    {selected?.managed ? <Text size="note">{m.managedHint}</Text> : null}
    {preview ? <>
      <Text size="note">{m.scope}</Text>
      <Text size="note">{m.count(preview.files.length,preview.bytes)}</Text>
      <Text size="note">{preview.files.join(', ')}</Text>
      <Button label={busy?m.starting:m.confirm} disabled={busy} onPress={()=>void call({op:'send',target:chosen,files,digest:preview.digest})}/>
      <Button label={m.cancel} variant="soft" disabled={busy} onPress={()=>setRefresh(n=>n+1)}/>
    </>:<>
      {ready.length>1 ? <Text size="note">{m.choose}</Text>:null}
      {ready.length>1 ? ready.map(h=><Button key={h.target} label={h.target} variant="soft" disabled={busy||chosen===h.target} onPress={()=>setTarget(h.target)}/>):null}
      <TextField value={paths} onChangeText={setPaths} placeholder={m.select} variant="filled" size="sm" autoCapitalize="none" autoCorrect={false}/>
      <Button label={busy?m.loading:m.cloud} disabled={busy||!chosen} onPress={()=>void call({op:'preview',target:chosen,files})}/>
    </>}
    {feedback}{error?refreshButton:null}
  </Card>;
}
