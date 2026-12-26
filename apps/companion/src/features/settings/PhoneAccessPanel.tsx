import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Card, Column, QrCode, Row, Text, TextField } from '@pi-lead-child/components';
import type { QrMatrix } from '@pi-lead-child/protocol';
import { useMessages } from '@/i18n';
import { phoneMessages } from './phone.messages';
import { qrModuleSize } from './phonePairingModel';

type Status = {
  enabled: boolean;
  endpoint?: string;
  addresses: string[];
  devices: { id: number; name: string; seen?: string | null }[];
  pending?: { id: string; qr?: QrMatrix; code?: string; name: string; approved?: boolean; done?: boolean };
};
async function desktop<T>(op: string, args: object = {}): Promise<T> {
  const res = await fetch('/v1/local/phones', {
    method: 'POST',
    redirect: 'error',
    cache: 'no-store',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ op, ...args }),
  });
  if (!res.ok) throw Error('phone');
  return res.json();
}

export function PhoneAccessPanel({ remote }: { remote: boolean }) {
  const m = useMessages(phoneMessages);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status>();
  const [endpoint, setEndpoint] = useState('');
  const [name, setName] = useState(m.phone);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<number | 'stop'>();
  const generation = useRef(0);
  const pending = status?.pending;
  // A completed invitation only means the certificate was issued. The Gateway
  // records "seen" on the first authenticated request, newest binding first.
  const awaitingFirstUse = pending?.done && status?.devices[0]?.seen === null;
  const firstUsePolls = useRef(0);
  async function refresh() {
    const request = ++generation.current;
    const next = await desktop<Status>('status');
    if (request !== generation.current) return;
    setStatus(next);
    setEndpoint((old) =>
      next.enabled
        ? next.endpoint!
        : old || next.endpoint || (!remote && next.addresses[0] ? 'https://' + next.addresses[0] + ':47443' : ''),
    );
    setFailed(false);
  }
  useEffect(() => {
    if (!open) return;
    void refresh().catch(() => setFailed(true));
    return () => {
      generation.current++;
    };
  }, [open]);
  useEffect(() => {
    if (!open || !pending || busy) return;
    if (!pending.done) firstUsePolls.current = 0;
    else if (!awaitingFirstUse || firstUsePolls.current >= 16) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      if (pending?.done) firstUsePolls.current++;
      try {
        await refresh();
      } catch {
        if (live) setFailed(true);
      }
      if (live && (!pending?.done || firstUsePolls.current < 16)) timer = setTimeout(poll, 1800);
    }
    timer = setTimeout(poll, 1800);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, pending, busy, awaitingFirstUse]);
  async function change(op: string, args: object = {}) {
    if (busy) return;
    generation.current++;
    setBusy(true);
    setFailed(false);
    setConfirm(undefined);
    try {
      if (op === 'invite') {
        const value = endpoint.trim();
        const url = new URL(value.includes('://') ? value : 'https://' + value);
        if (!url.port && !/:443\/?$/.test(value)) url.port = '47443';
        if (
          url.pathname !== '/' ||
          url.search ||
          url.hash ||
          url.username ||
          url.password ||
          url.protocol !== 'https:'
        )
          throw Error('address');
        await desktop('invite', { endpoint: url.origin, name: name.trim() });
      } else await desktop(op, args);
      await refresh();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card p="page-card" rounded="xl" gap="card-section">
      <Row items="center" gap="inline-item">
        <Text size="card-title" weight="extrabold">
          {m.title}
        </Text>
        {status?.enabled ? <Badge dot label={status.endpoint!} tone="success" /> : null}
      </Row>
      {!open ? (
        <Row>
          <Button label={m.open} variant="outline" onPress={() => setOpen(true)} />
        </Row>
      ) : (
        <>
          {status && (
            <>
              {!status.enabled ? (
                <Text size="note" tone="secondary">
                  {m.disabled}
                </Text>
              ) : null}
              {pending && !pending.done && (pending.code || pending.qr) ? (
                <Column gap="card-row">
                  <Text size="body" weight="bold">
                    {pending.name}
                  </Text>
                  {pending.code ? (
                    <>
                      <Text size="card-title" mono>
                        {pending.code}
                      </Text>
                      <Text size="body">{pending.approved ? m.waiting : m.match}</Text>
                      <Text size="note" tone="secondary">
                        {m.scope}
                      </Text>
                    </>
                  ) : pending.qr ? (
                    <>
                      <QrCode
                        rows={pending.qr.rows}
                        moduleSize={qrModuleSize(pending.qr.size)}
                        accessibilityLabel={m.qr}
                      />
                      <Text size="note" tone="secondary">
                        {m.scan}
                      </Text>
                    </>
                  ) : null}
                  <Row gap="actions">
                    {pending.code && !pending.approved ? (
                      <Button
                        disabled={busy}
                        label={m.approve}
                        onPress={() => void change('approve', { id: pending.id, code: pending.code })}
                      />
                    ) : null}
                    <Button
                      variant="outline"
                      disabled={busy}
                      label={pending.code ? m.deny : m.cancel}
                      onPress={() => void change('cancel', { id: pending.id })}
                    />
                  </Row>
                </Column>
              ) : (
                <>
                  {!status.enabled ? (
                    <>
                      <Text size="label">{m.address}</Text>
                      <TextField
                        value={endpoint}
                        onChangeText={setEndpoint}
                        placeholder={m.placeholder}
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                      <Text size="note" tone="secondary">
                        {remote ? m.remote : m.lan}
                      </Text>
                      <Text size="note" tone="secondary">
                        {m.listen}
                      </Text>
                    </>
                  ) : null}
                  <Text size="label">{m.name}</Text>
                  <TextField value={name} onChangeText={setName} maxLength={80} />
                  <Row>
                    <Button
                      disabled={busy || !name.trim() || !endpoint.trim()}
                      label={busy ? m.working : status.enabled ? m.newCode : m.create}
                      onPress={() => void change('invite')}
                    />
                  </Row>
                </>
              )}
              {status.devices.map((device) => (
                <Row key={device.id} items="center" gap="actions">
                  <Column flex={1} gap="inline-item">
                    <Text size="body">{device.name} · #{device.id}</Text>
                    <Text size="note" tone={device.seen ? 'success-dark' : 'secondary'}>
                      {device.seen ? m.verified : m.issued}
                    </Text>
                  </Column>
                  <Button
                    variant="outline"
                    disabled={busy}
                    label={m.revoke}
                    onPress={() => setConfirm(device.id)}
                  />
                </Row>
              ))}
              {confirm !== undefined ? (
                <Column gap="card-row">
                  <Text size="body">{confirm === 'stop' ? m.confirmStop : m.revokeHint + ' #' + confirm}</Text>
                  <Row gap="actions">
                    <Button
                      variant="outline"
                      label={m.confirm}
                      onPress={() =>
                        void (confirm === 'stop' ? change('disable') : change('revoke', { bindingId: confirm }))
                      }
                    />
                    <Button variant="ghost" label={m.back} onPress={() => setConfirm(undefined)} />
                  </Row>
                </Column>
              ) : status.enabled ? (
                <Row>
                  <Button variant="outline" disabled={busy} label={m.stop} onPress={() => setConfirm('stop')} />
                </Row>
              ) : null}
            </>
          )}
          {failed ? (
            <Text role="alert" size="note" tone="danger-dark">
              {m.failed}
            </Text>
          ) : null}
          <Row>
            <Button
              variant="ghost"
              disabled={busy}
              label={m.close}
              onPress={() => {
                setConfirm(undefined);
                setOpen(false);
              }}
            />
          </Row>
        </>
      )}
    </Card>
  );
}
