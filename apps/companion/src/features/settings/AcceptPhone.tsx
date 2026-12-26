import { useContext, useEffect, useRef, useState } from 'react';
import { Button, Card, Column, Row, Screen, Text } from '@pi-lead-child/components';
import { deviceInvitation } from '@pi-lead-child/client';
import { HostContext, savedHosts } from '@/state/CompanionStateProvider';
import { deviceAdapter } from '@/data/deviceAdapter';
import { platformRandomBytes } from '@/data/platformCrypto';
import { useMessages } from '@/i18n';
import { phoneMessages } from './phone.messages';

export function AcceptPhone({ uri, close, onPaired }: { uri: string; close: () => void; onPaired?: () => void }) {
  const m = useMessages(phoneMessages);
  const hosts = useContext(HostContext);
  const [code, setCode] = useState('');
  const [failure, setFailure] = useState<'denied' | 'handshake' | 'protocol'>();
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  let endpoint = '';
  try {
    endpoint = deviceInvitation(uri).endpoint;
  } catch {
    /* invalid QR */
  }
  async function request() {
    if (!hosts || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      const next = await savedHosts.pairDevice(uri, platformRandomBytes, setCode, controller.signal);
      if (!controller.signal.aborted) {
        hosts.update(next);
        onPaired?.();
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const reason = error instanceof Error ? error.message : '';
        setFailure(reason === 'handshake' || reason === 'protocol' ? reason : 'denied');
      }
    } finally {
      active.current = null;
      setBusy(false);
    }
  }
  const error = !deviceAdapter ? m.unavailable : !endpoint ? m.invalid : failure ? m[failure] : '';
  return (
    <Screen bg="canvas">
      <Column flex={1} justify="center" px="page-x" py="page-y">
        <Card rounded="xl" p="page-card" gap="card-section">
          <Text size="card-title" weight="bold">
            {busy ? (code ? m.wait : m.connecting) : m.link}
          </Text>
          <Text size="body" mono>
            {endpoint}
          </Text>
          {code && !error ? (
            <Text size="page-title" weight="bold" mono>
              {code}
            </Text>
          ) : null}
          {error ? (
            <Text role="alert" size="body" tone="danger-dark">
              {error}
            </Text>
          ) : null}
          <Row gap="actions">
            {!busy && !error ? <Button label={m.connect} onPress={() => void request()} /> : null}
            <Button
              label={m.back}
              variant="outline"
              onPress={() => {
                active.current?.abort();
                close();
              }}
            />
          </Row>
        </Card>
      </Column>
    </Screen>
  );
}
