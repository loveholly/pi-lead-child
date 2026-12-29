import { Button, Column, Pressable, Text } from '@pi-lead-child/components';
import type { GatewayCapability } from '@pi-lead-child/protocol';
import { useState } from 'react';
import { useMessages } from '@/i18n';
import { useLeadName } from '@/state/hooks';
import { gatewayMessages } from './gateway.messages';
import type { GatewayOffer } from './gatewayPairing';

export function GatewayAccess({ offer, busy, paired, onCancel, onGrant }: {
  offer: GatewayOffer; busy: boolean; paired: boolean; onCancel(): void; onGrant(selection: GatewayCapability[]): void;
}) {
  const m = useMessages(gatewayMessages);
  const name = useLeadName();
  const [selection, setSelection] = useState<GatewayCapability[]>([]);
  const [review, setReview] = useState(false);
  const memory = offer.available.filter(item => item !== 'session');
  const labels = { session: m.shared, 'memory:read': m.read, 'memory:append': m.append };
  const option = (item: GatewayCapability) => (
    <Button key={item} testID={`gateway-${item}`} variant="outline" disabled={busy}
      label={selection.includes(item) ? m.enabled(labels[item]) : labels[item]}
      onPress={() => setSelection(current => current.includes(item) ? current.filter(value => value !== item) : [...current, item])} />
  );
  const preset = (label: string, detail: string, items: GatewayCapability[]) => (
    <Pressable disabled={busy} onPress={() => setSelection(items)} p="inset-x" rounded="xl" bg="surface-muted">
      <Text weight="bold" size="card-title">{label}</Text>
      <Text tone="secondary" size="secondary">{detail}</Text>
    </Pressable>
  );
  return (
    <Column gap="card-row" testID="gateway-access">
      <Text size="section-title" weight="bold">{review ? m.review : m.choose}</Text>
      <Text size="body" weight="semibold">{offer.host}</Text>
      {offer.legacy && <Text size="secondary" tone="secondary">{m.legacy}</Text>}
      {!review ? <>
        {offer.available.includes('session') && preset(m.shared, m.home, ['session'])}
        {memory.length > 0 && preset(m.memory, m.work, memory)}
        {offer.available.includes('session') && <><Text size="label" weight="bold">{m.session}</Text>{option('session')}</>}
        {memory.length > 0 && <><Text size="label" weight="bold">{m.notes}</Text>{memory.map(option)}</>}
        {!offer.available.length && <Text size="secondary">{m.none}</Text>}
        <Button label={m.review} disabled={!selection.length} onPress={() => setReview(true)} />
      </> : <>
        {selection.map(item => <Text key={item} size="body" weight="bold">{labels[item]}</Text>)}
        <Text size="body">{selection.includes('session') ? m.remote(name) : m.local}</Text>
        {!paired && !selection.includes('session') && <Text size="secondary">{m.localNeeded}</Text>}
        {selection.includes('memory:read') && <Text size="body">{m.queryFlow}</Text>}
        {selection.includes('memory:append') && <Text size="body">{m.noteFlow}</Text>}
        {offer.replacing && <Text size="secondary" tone="danger-dark">{m.replace}</Text>}
        <Button testID="gateway-confirm" label={busy ? m.busy : m.confirm} disabled={busy} onPress={() => onGrant(selection)} />
      </>}
      <Button variant="outline" label={review ? m.back : m.cancel} disabled={busy} onPress={() => review ? setReview(false) : onCancel()} />
    </Column>
  );
}
