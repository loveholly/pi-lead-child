import { useContext, useEffect, useState } from 'react';
import { Badge, Button, Card, Column, Row, Text, TextField, isWeb } from '@pi-lead-child/components';
import { ControlPlaneClientError, hostEndpoint, type Profiles, type HostStatus } from '@pi-lead-child/client';
import { AcceptPhone } from '@/features/settings/AcceptPhone';
import { ProviderPanel } from '@/features/settings/ProviderPanel';
import { providerMessages } from '@/features/settings/provider.messages';
import { PhoneAccessPanel } from '@/features/settings/PhoneAccessPanel';
import { PairingScanner } from '@/components/PairingScanner';
import { platformRandomBytes } from '@/data/platformCrypto';
import { useGatewayMove } from '@/features/settings/gatewayMove';
import { GatewayMove, desktopGateway } from '@/features/settings/WorkerSettings';
import { sshMessages } from '@/features/settings/ssh.messages';
import { SshHosts } from '@/features/settings/SshHosts';
import { hostsMessages } from '@/features/settings/hosts.messages';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { useMessages } from '@/i18n';
import { useConnectionState } from '@/state/hooks';
import { HostContext, savedHosts, useCompanionRuntime } from '@/state/CompanionStateProvider';

export default function HostsRoute() {
  const m = useMessages(hostsMessages);
  const provider = useMessages(providerMessages);
  const ssh = useMessages(sshMessages);
  const [panel,setPanel] = useState<'pair'|'move'>();
  const bridge=desktopGateway();
  const {move}=useGatewayMove(bridge);
  const switched=move?.phase==='connected';
  const [tunnel,setTunnel]=useState<string|null|undefined>(bridge?undefined:null);
  useEffect(()=>{
    let live=true;
    if(bridge)void bridge.target().then(value=>{if(live)setTunnel(value);}).catch(()=>{});
    return ()=>{live=false;};
  },[bridge,switched]);
  useEffect(()=>{
    if(move?.phase==='ready'||move?.phase==='failed')setPanel('move');
  },[move]);
  const [paired,setPaired] = useState(false);
  const state = useContext(HostContext);
  const runtime = useCompanionRuntime();
  const connection = useConnectionState();
  const [status, setStatus] = useState<HostStatus>();
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const next = await runtime.hostStatus(controller.signal);
        if (!controller.signal.aborted) setStatus(next);
        if (!next?.offers) return;
      } catch (err) {
        if (!controller.signal.aborted) setStatus(undefined);
        if (err instanceof ControlPlaneClientError && err.status === 404) return;
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [runtime]);
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [scanning, setScanning] = useState(false);
  const trusted = !isWeb || (typeof location !== 'undefined' && ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname));
  if (!state || !trusted) return <SettingsPage title={m.title}><Text>{m.missing}</Text></SettingsPage>;
  const { profiles, update } = state;
  const desktop = isWeb && typeof window!=='undefined' && !!(window as {bytezardLead?:unknown}).bytezardLead;
  const gateways = [{id:'',endpoint:tunnel || (desktop?m.local:m.original)}, ...profiles.hosts];
  const local = desktop && !profiles.active && tunnel===null;
  const remote = !!profiles.active || !!tunnel;
  const progress=!remote && move && move.phase!=='ready' && move.phase!=='failed' ? move : undefined;
  const current = gateways.find(h=>h.id===profiles.active);
  const address = local ? location.host : remote ? current?.endpoint : undefined;
  function show(next?:'pair'|'move') {
    setPanel(next); setError(''); setLink(''); setPaired(false);
  }
  const run = async (action: () => Promise<Profiles>) => {
    setBusy(true);
    setError('');
    try {
      const next = await action();
      setLink('');
      setPanel(undefined);
      setPaired(action===add);
      update(next);
    } catch (reason) {
      setError(reason instanceof Error && reason.message.includes('protocol') ? m.unsupported : m.failed);
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try { return await savedHosts.add(link.trim(), platformRandomBytes, controller.signal); }
    finally { clearTimeout(timer); }
  };
  let endpoint = '';
  try { endpoint = hostEndpoint(link.trim()); } catch { /* incomplete input */ }
  if (progress) return (
    <SettingsPage title={m.title} description={m.hint}>
      <Card p="page-card" rounded="xl" gap="card-row">
        <Text size="card-title" weight="extrabold">{ssh.transferGateway}</Text>
        <Text size="body" weight="bold">{progress.target}</Text>
        {progress.phase==='recover'||progress.phase==='unknown' ?
          <Text role="alert" size="note" tone="danger-dark">{progress.phase==='recover'?ssh.recover:ssh.unknownMove}</Text> : <>
            <Text size="body">{progress.phase==='preparing'?ssh.preparingGateway:progress.phase==='moving'?ssh.cutover:m.connecting}</Text>
            <Text size="note" tone="secondary">{ssh.backgroundMove}</Text>
          </>}
      </Card>
    </SettingsPage>
  );
  if (!isWeb && link.trim().startsWith('plc-pair://device?')) return <AcceptPhone uri={link.trim()} close={()=>setLink('')}/>;
  if (scanning) return <PairingScanner onClose={() => setScanning(false)} onScanned={uri => {
    setScanning(false);
    setLink(uri);
  }} />;
  return (
    <SettingsPage title={m.title} description={m.hint}>
      <Column gap="page-section">
        <Card p="page-card" rounded="xl" gap="card-section">
          <Text size="label" tone="secondary">{provider.primary}</Text>
          <Column gap="card-row">
            <Row items="center" gap="inline-item">
              <Text size="card-title" weight="extrabold">{local ? m.local : remote ? m.remote : m.originalGateway}</Text>
              <Badge dot label={m[connection]} tone={connection==='connected'?'success':connection==='disconnected'?'danger':'warning'}/>
            </Row>
            {address ? <Text size="code" mono tone="secondary">{address}</Text> : null}
            {local || remote ? <Text size="body" tone="secondary">{local ? m.localData : m.remoteData}</Text> : null}
          </Column>
          {panel==='move' && local ? <GatewayMove close={()=>show()}/> :
            panel==='pair' ? <Column gap="card-row">
              <Text size="body" weight="bold">{m.add}</Text>
              <Text size="note" tone="secondary">{m.secure}</Text>
              <TextField value={link} onChangeText={v=>{setLink(v);setError('');}} disabled={busy} placeholder={m.invite} variant="filled" size="sm" autoCapitalize="none" autoCorrect={false} secure autoComplete="off" />
              {endpoint ? <Text size="body">{endpoint}</Text> : link.trim() ? <Text size="note" tone="danger-dark">{m.invalid}</Text> : null}
              {!isWeb ? <Button label={m.scan} variant="soft" disabled={busy} onPress={()=>setScanning(true)} /> : null}
              <Row gap="actions">
                <Button label={busy ? m.loading : m.pair} disabled={busy || !endpoint} onPress={()=>void run(add)}/>
                <Button label={m.cancel} variant="outline" disabled={busy} onPress={()=>show()}/>
              </Row>
            </Column> : <>
              <Row gap="actions">
                {local ? <Button label={bridge?ssh.transferGateway:ssh.move} variant="outline" disabled={busy} onPress={()=>show('move')}/> : null}
                <Button label={m.add} variant="soft" disabled={busy} onPress={()=>show('pair')}/>
              </Row>
              {paired ? <Text size="note" tone="success-dark">{m.paired}</Text> : null}
              {profiles.hosts.length ? <Text size="label" tone="secondary" weight="bold">{m.other}</Text> : null}
              {gateways.filter(host=>host.id!==profiles.active).map(host=>
                <Column key={host.id} gap="card-row">
                  <Text size="body" weight="bold">{host.endpoint}</Text>
                  <Row gap="actions">
                    <Button label={m.select} variant="soft" disabled={busy} onPress={()=>void run(()=>savedHosts.select(host.id))}/>
                    {host.id ? <Button label={m.forget} variant="outline" disabled={busy} onPress={()=>void run(()=>savedHosts.forget(host.id))}/> : null}
                  </Row>
                </Column>)}
            </>}
          {error ? <Text role="alert" size="note" tone="danger-dark">{error}</Text> : null}
        </Card>
        {bridge && local ? <ProviderPanel/> : null}
        {bridge && !profiles.active && tunnel!==undefined ? <PhoneAccessPanel remote={!!tunnel}/> : null}
        {tunnel!==undefined ? <SshHosts remote={!!tunnel}/> : null}
        {status?.offers?.map(offer => (
          <Card key={offer.id} p="page-card" rounded="xl" gap="card-row">
            <Text size="card-title" weight="bold">{m.transfer(offer.item, offer.source, offer.destination)}</Text>
            <Text size="note" tone="secondary">{offer.accepted ? m.approved : m.permission}</Text>
            <Text size="note" tone="muted">{'SHA-256 · ' + offer.digest.slice(0, 16)}</Text>
            {!offer.accepted ? <Button label={m.send(offer.destination)} disabled={busy} onPress={() => void run(async () => {
              await runtime.performUiAction('worker_transfer', offer.id, 'authorize');
              setStatus(await runtime.hostStatus());
              return profiles;
            })} /> : null}
          </Card>
        ))}
        {status?.transfers?.map(t => (
          <Card key={t.item} p="page-card" rounded="xl">
            <Text size="body">{t.phase === 'ready' ? m.waiting(t.item, t.target) : m.claimed(t.item, t.target)}</Text>
            {t.result ? <Text size="note">{t.result === 'succeeded' ? m.succeeded : m.failedCommand}</Text> : null}
          </Card>
        ))}
      </Column>
    </SettingsPage>
  );
}
