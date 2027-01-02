import { Button, Card, Column, Row, Text, TextField } from '@pi-lead-child/components';
import {
  providerInvitation,
  type ProviderCommand,
  type ProviderSummary,
  type RemoteNote,
} from '@pi-lead-child/protocol';
import { useState } from 'react';
import { useMessages } from '@/i18n';
import { providerMessages } from './provider.messages';

type State = { providers: ProviderSummary[]; code?: string; notes?: RemoteNote[] };
type Run = (command: ProviderCommand | { op: 'status' }) => Promise<State | undefined>;
export function ProviderPanel() {
  const m = useMessages(providerMessages);
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<State>();
  const [uri, setUri] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  let invite: ReturnType<typeof providerInvitation> | undefined;
  try {
    invite = providerInvitation(uri.trim());
  } catch {
    /* incomplete invitation */
  }
  const run: Run = async (command) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/v1/local/providers', {
        method: 'POST',
        cache: 'no-store',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command),
      });
      if (!res.ok) throw Error();
      const next: State = await res.json();
      if (!Array.isArray(next.providers)) throw Error();
      setData({ providers: next.providers, code: next.code });
      if ((command.op === 'remove' || (command.op === 'configure' && command.models === false)) && command.id) {
        // Showing the catalog again must not silently resume remote inference.
        const key = 'plc.desktop.chat-model.v1';
        try {
          if (window.localStorage.getItem(key)?.startsWith('gateway-' + command.id.slice(0, 8))) {
            window.localStorage.removeItem(key);
            window.dispatchEvent(new Event('plc-chat-preference-cleared'));
          }
        } catch {
          /* storage unavailable */
        }
      }
      if (command.op === 'pair') {
        setUri('');
        setName('');
      }
      return next;
    } catch {
      setError(command.op === 'append' ? m.noRetry : m.fail);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card p="page-card" rounded="xl" gap="card-section">
      <Text size="card-title" weight="extrabold">
        {m.title}
      </Text>
      <Text size="note" tone="secondary">
        {m.hint}
      </Text>
      {!open ? (
        <Row>
          <Button
            label={m.open}
            variant="outline"
            onPress={() => {
              setOpen(true);
              void run({ op: 'status' });
            }}
          />
        </Row>
      ) : (
        <>
          {data?.providers.map((p) => <ProviderRow key={p.id} peer={p} run={run} busy={busy} />)}
          {data?.code ? (
            <Column gap="card-row">
              <Text size="card-title" mono>
                {data.code}
              </Text>
              <Text size="body">{m.match}</Text>
              <Row gap="actions">
                <Button
                  label={m.finish}
                  disabled={busy}
                  onPress={() => void run({ op: 'finish', code: data.code })}
                />
                <Button
                  label={m.cancel}
                  variant="outline"
                  disabled={busy}
                  onPress={() => void run({ op: 'cancel' })}
                />
              </Row>
            </Column>
          ) : data ? (
            <Column gap="card-row">
              <TextField
                placeholder={m.invitation}
                value={uri}
                onChangeText={setUri}
                secure
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect={false}
              />
              <TextField placeholder={m.name} value={name} onChangeText={setName} maxLength={60} />
              {invite ? (
                <>
                  <Text size="body" weight="bold">
                    {invite.endpoint}
                  </Text>
                  <Text size="note">{invite.grants.map((g) => m[g]).join(' · ')}</Text>
                </>
              ) : uri ? (
                <Text size="note" tone="danger-dark">
                  {m.invalid}
                </Text>
              ) : null}
              <Row>
                <Button
                  label={m.pair}
                  variant="outline"
                  disabled={busy || !invite || !name.trim()}
                  onPress={() =>
                    void run({ op: 'pair', uri: uri.trim(), name: name.trim(), grants: invite?.grants })
                  }
                />
              </Row>
            </Column>
          ) : null}
          {busy ? <Text size="note">{m.loading}</Text> : null}
          {error ? (
            <Text role="alert" size="note" tone="danger-dark">
              {error}
            </Text>
          ) : null}
          <Row>
            <Button
              variant="outline"
              label={m.close}
              disabled={busy}
              onPress={() => {
                setOpen(false);
                setData(undefined);
                setUri('');
                setName('');
              }}
            />
          </Row>
        </>
      )}
    </Card>
  );
}

function ProviderRow({ peer: p, busy, run }: { peer: ProviderSummary; busy: boolean; run: Run }) {
  const m = useMessages(providerMessages);
  const [query, setQuery] = useState('');
  const [notes, setNotes] = useState<RemoteNote[]>();
  const [note, setNote] = useState('');
  const [content, setContent] = useState('');
  const [confirm, setConfirm] = useState<'note' | 'forget'>();
  const [saved, setSaved] = useState(false);
  const id = p.id;
  return (
    <Column gap="card-row">
      <Text size="body" weight="bold">
        {p.name} · {p.endpoint}
      </Text>
      <Text size="note" tone="secondary">
        {p.grants.map((g) => m[g]).join(' · ')}
      </Text>
      <Row gap="actions" items="center">
        <Text size="note" tone={p.online === false ? 'danger-dark' : 'secondary'}>
          {p.online === false ? m.offline : p.online ? m.online : m.unknown}
        </Text>
        <Button
          size="sm"
          disabled={busy}
          variant="outline"
          label={m.refresh}
          onPress={() => void run({ op: 'refresh', id })}
        />
      </Row>
      {p.grants.includes('memory:read') ? (
        <>
          <Text size="note">{m.risk}</Text>
          <Row gap="actions" flexWrap="wrap">
            {(['manual', 'ask', 'auto'] as const).map((mode) => (
              <Button
                key={mode}
                size="sm"
                variant={mode === p.mode ? 'soft' : 'outline'}
                disabled={busy || mode === p.mode}
                label={mode === p.mode ? m.active(m[mode]) : m[mode]}
                onPress={() => void run({ op: 'configure', id, mode })}
              />
            ))}
          </Row>
          {p.query ? (
            <>
              <Text size="note">{m.review}</Text>
              <Text size="body" weight="bold">
                {p.query}
              </Text>
              <Row gap="actions">
                <Button
                  variant="soft"
                  disabled={busy}
                  label={m.send}
                  onPress={() => void run({ op: 'approve', id, query: p.query })}
                />
                <Button
                  variant="outline"
                  disabled={busy}
                  label={m.dismiss}
                  onPress={() => void run({ op: 'dismiss', id, query: p.query })}
                />
              </Row>
            </>
          ) : null}
          <TextField
            placeholder={m.query}
            maxLength={256}
            value={query}
            disabled={busy}
            onChangeText={(v) => {
              setQuery(v);
              setNotes(undefined);
            }}
          />
          <Row>
            <Button
              variant="outline"
              disabled={busy || !query.trim()}
              label={m.search}
              onPress={async () => setNotes((await run({ op: 'search', id, query: query.trim() }))?.notes)}
            />
          </Row>
          {notes?.length === 0 ? <Text size="note">{m.empty}</Text> : null}
          {notes?.map((n, i) => (
            <Column key={i} gap="text-stack">
              <Text size="body" weight="bold">
                {n.title}
              </Text>
              <Text size="body">{n.content}</Text>
            </Column>
          ))}
        </>
      ) : null}
      {p.grants.includes('memory:append') ? (
        confirm === 'note' ? (
          <>
            <Text size="body" weight="bold">
              {note}
            </Text>
            <Text size="body">{content}</Text>
            <Row gap="actions">
              <Button
                variant="soft"
                disabled={busy}
                label={m.append}
                onPress={async () => {
                  const result = await run({ op: 'append', id, title: note, content, confirmed: true });
                  setConfirm(undefined);
                  if (result) {
                    setSaved(true);
                    setNote('');
                    setContent('');
                  }
                }}
              />
              <Button variant="outline" disabled={busy} label={m.cancel} onPress={() => setConfirm(undefined)} />
            </Row>
          </>
        ) : (
          <>
            <TextField
              placeholder={m.note}
              value={note}
              onChangeText={(v) => {
                setNote(v);
                setSaved(false);
              }}
              maxLength={200}
            />
            <TextField
              placeholder={m.content}
              value={content}
              onChangeText={(v) => {
                setContent(v);
                setSaved(false);
              }}
              maxLength={16000}
              multiline
            />
            <Row>
              <Button
                variant="outline"
                disabled={busy || !note.trim() || !content.trim()}
                label={m.preview}
                onPress={() => setConfirm('note')}
              />
            </Row>
            {saved ? <Text size="note">{m.saved}</Text> : null}
          </>
        )
      ) : null}
      {p.grants.includes('models:use') ? (
        <>
          <Text size="note">{m.inference}</Text>
          {p.models ? <Text size="note">{m.models(p.modelCount)}</Text> : null}
          <Row>
            <Button
              variant="outline"
              disabled={busy}
              label={p.models ? m.disable : m.enable}
              onPress={() => void run({ op: 'configure', id, models: !p.models })}
            />
          </Row>
        </>
      ) : null}
      {confirm === 'forget' ? (
        <>
          <Text size="note">{m.remove}</Text>
          <Row gap="actions">
            <Button
              variant="soft"
              disabled={busy}
              label={m.forget}
              onPress={() => void run({ op: 'remove', id })}
            />
            <Button disabled={busy} variant="outline" label={m.cancel} onPress={() => setConfirm(undefined)} />
          </Row>
        </>
      ) : (
        <Row>
          <Button variant="outline" disabled={busy} label={m.forget} onPress={() => setConfirm('forget')} />
        </Row>
      )}
    </Column>
  );
}
