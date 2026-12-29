import { Button, Card, Column, Text, TextField } from '@pi-lead-child/components';
import { remoteNotes, type ControlPlaneCredentials } from '@pi-lead-child/client';
import type { RemoteNote } from '@pi-lead-child/protocol';
import { useFocusEffect, useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { gatewayStore, previousSessionStore } from '@/data/platformCredentialStore';
import { useMessages } from '@/i18n';
import { useCompanionRuntime } from '@/state/CompanionStateProvider';
import { gatewayMessages } from './gateway.messages';
import { activateGatewaySession, clearGateway, subscribeToSavedGateway } from './gatewayPairing';

type Preview = ReturnType<ReturnType<typeof remoteNotes>['preview']>;

export function SavedGateway({ showAdd = true }: { showAdd?: boolean }) {
  const runtime = useCompanionRuntime();
  const router = useRouter();
  const m = useMessages(gatewayMessages);
  const [gateway, setGateway] = useState<ControlPlaneCredentials | null>(null);
  const [active, setActive] = useState(false);
  const [previous, setPrevious] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const load = useCallback(async () => {
    const [record, current, prior] = await Promise.all([gatewayStore.load(), runtime.dependencies.credentials.load(), previousSessionStore.load()]);
    setGateway(record);
    setActive(!!record && current?.accessToken === record.accessToken);
    setPrevious(!!prior && prior.accessToken !== current?.accessToken);
  }, [runtime]);
  useFocusEffect(useCallback(() => { void load().catch(() => setStatus(m.error)); }, [load, m.error]));
  const run = async (action: () => Promise<void>) => {
    setStatus(''); setBusy(true);
    try { await action(); await load(); }
    catch (error) { setStatus(error instanceof Error && error.message === 'pending outbox' ? m.pending : m.error); }
    finally { setBusy(false); }
  };
  if (!showAdd && !gateway && !previous && !status) return null;
  return <Card p="page-card" rounded="2xl" gap="card-row">
    {showAdd && <Button label={m.add} variant="outline" disabled={busy} onPress={() => router.push('/pair')} />}
    {previous && <Button label={m.restore} disabled={busy} variant="outline" onPress={() => void run(async () => {
      const prior = await previousSessionStore.load();
      if (!prior) return;
      await runtime.activateGateway(prior);
      await previousSessionStore.clear();
    })} />}
    {gateway && <>
      <Text size="card-title" weight="bold">{new URL(gateway.baseUrl).host}</Text>
      {!active && gateway.binding.scopes.includes('chat') && <Button label={m.switchSession} variant="outline" disabled={busy}
        onPress={() => void run(() => activateGatewaySession(runtime, gateway))} />}
      <NoteActions key={`${gateway.baseUrl}-${gateway.binding.id}`} gateway={gateway} />
      <Text size="secondary" tone="secondary">{m.revoke}</Text>
      {!active && <Button variant="outline" disabled={busy} label={m.remove} onPress={() => void run(clearGateway)} />}
    </>}
    {!!status && <Text tone="danger-dark" size="secondary">{status}</Text>}
  </Card>;
}

// The conversation provides only a launcher. Never pass the composer or a turn
// into the notes form, even when the conversation contains a selection.
export function RemoteNotesLauncher() {
  const router = useRouter();
  const m = useMessages(gatewayMessages);
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let latestLoad = 0;
    const refresh = () => {
      const request = ++latestLoad;
      void gatewayStore.load().then(record => {
        if (request === latestLoad) {
          setAvailable(!!record?.binding.scopes.some(scope => scope === 'memory:read' || scope === 'memory:append'));
        }
      }).catch(() => { if (request === latestLoad) setAvailable(false); });
    };
    const unsubscribe = subscribeToSavedGateway(refresh);
    refresh();
    return () => { latestLoad++; unsubscribe(); };
  }, []);
  return available ? <Button testID="conversation-remote-notes" variant="outline" size="sm" label={m.notes}
    onPress={() => router.push('/remote-notes')} /> : null;
}

export function RemoteNotesForm() {
  const m = useMessages(gatewayMessages);
  const [gateway, setGateway] = useState<ControlPlaneCredentials | null | undefined>();
  useFocusEffect(useCallback(() => {
    let current = true;
    void gatewayStore.load().then(record => { if (current) setGateway(record); })
      .catch(() => { if (current) setGateway(null); });
    return () => { current = false; setGateway(undefined); };
  }, []));
  if (!gateway) return <Text size="secondary">{gateway === undefined ? m.busy : m.failed}</Text>;
  return <Column gap="card-row">
    <Text size="card-title" weight="bold">{new URL(gateway.baseUrl).host}</Text>
    <NoteActions gateway={gateway} />
  </Column>;
}

function NoteActions({ gateway }: { gateway: ControlPlaneCredentials }) {
  const m = useMessages(gatewayMessages);
  const [query, setQuery] = useState('');
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [results, setResults] = useState<RemoteNote[]>([]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const notes = remoteNotes(gateway);
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setStatus('');
    try { await action(); } catch { setStatus(m.error); } finally { setBusy(false); }
  };
  return <Column gap="card-row">
    {gateway.binding.scopes.includes('memory:read') && !preview && <>
      <Text size="secondary">{m.queryFlow}</Text>
      <TextField placeholder={m.query} value={query} onChangeText={setQuery} />
      <Button variant="outline" label={busy ? m.busy : m.read} disabled={busy || !query.trim()} onPress={() => void run(async () => {
        setResults([]);
        const found = await notes.search(query);
        setResults(found);
        if (!found.length) setStatus(m.empty);
      })} />
      {results.map((note, index) => <Column key={index} gap="text-stack">
        <Text size="card-title" weight="bold">{note.title}</Text><Text size="body">{note.content}</Text>
      </Column>)}
    </>}
    {gateway.binding.scopes.includes('memory:append') && <>
      <Text size="secondary">{m.noteFlow}</Text>
      {preview ? <>
        <Text size="card-title" weight="bold">{preview.title}</Text><Text size="body">{preview.content}</Text>
        <Button label={busy ? m.busy : m.save} disabled={busy} onPress={() => void run(async () => {
          try { await preview.confirm(); setTitle(''); setContent(''); setStatus(m.saved); }
          finally { setPreview(null); }
        })} />
        <Button variant="outline" label={m.cancel} disabled={busy} onPress={() => setPreview(null)} />
      </> : <>
        <TextField placeholder={m.title} value={title} onChangeText={setTitle} />
        <TextField multiline placeholder={m.content} value={content} onChangeText={setContent} />
        <Button variant="outline" label={m.preview} disabled={busy || !title.trim() || !content.trim()} onPress={() => {
          try { setStatus(''); setPreview(notes.preview({ title, content })); } catch { setStatus(m.error); }
        }} />
      </>}
    </>}
    {!!status && <Text size="secondary" tone={status === m.error ? 'danger-dark' : 'secondary'}>{status}</Text>}
  </Column>;
}
