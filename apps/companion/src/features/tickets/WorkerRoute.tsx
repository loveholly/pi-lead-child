import { useEffect, useRef, useState } from 'react';
import { Button, Card, Row, Text } from '@pi-lead-child/components';
import { ControlPlaneClientError, type HostStatus } from '@pi-lead-child/client';
import { useMessages } from '@/i18n';
import { useCompanionRuntime } from '@/state/CompanionStateProvider';
import { workerRouteMessages } from './workerRoute.messages';

type Route = NonNullable<HostStatus['fleet']>[number];
type Intent = { id: string; action: 'move' | 'release' };

export function WorkerRoute({ item }: { item: number }) {
  const runtime = useCompanionRuntime();
  const m = useMessages(workerRouteMessages);
  const [route, setRoute] = useState<Route>();
  const [confirm, setConfirm] = useState<Intent>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const host = await runtime.hostStatus(controller.signal);
        if (controller.signal.aborted) return;
        setRoute(host?.fleet?.find(v => v.item === item));
        if (!host?.fleet) return;
      } catch (err) {
        if (controller.signal.aborted) return;
        if (err instanceof ControlPlaneClientError && err.status === 404) return;
        setRoute(undefined);
      }
      timer = setTimeout(poll, 3500);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [item, runtime, refresh]);
  if (!route || route.item !== item) return null;
  const intent = confirm?.id === route.id ? confirm : undefined;
  async function submit(choice: Intent) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try { await runtime.performUiAction('worker_route', choice.id, choice.action); }
    catch { setFailed(true); }
    finally {
      pending.current = false;
      setConfirm(undefined);
      setBusy(false);
      setRefresh(n => n + 1);
    }
  }
  const phase = route.phase;
  const message = phase === 'preparing' || phase === 'ready' || phase === 'executing' ||
    phase === 'succeeded' || phase === 'failed' ? m[phase] : null;
  return (
    <Card p="page-card" rounded="xl" gap="card-row">
      <Text size="body" weight="bold">{phase === 'ready' ? route.there + ' → ' + route.here : phase === 'executing' ? route.here : route.here + ' → ' + route.there}</Text>
      {message ? <Text size="note">{message}</Text> : null}
      {route.busy ? <Text size="note" tone="secondary">{m.busy}</Text> : null}
      {!route.online ? <Text size="note" tone="secondary">{m.offline}</Text> : null}
      {failed ? <Text size="note" role="alert" tone="danger-dark">{m.retry}</Text> : null}
      {intent ? <>
        <Text size="note">{intent.action === 'release' ? m.released : m.send(route.there)}</Text>
        {phase === 'running' ? <Text size="note">{m.pause}</Text> : null}
        <Row gap="inline-item">
          <Button label={busy ? m.pending : m.confirm} disabled={busy || (intent.action === 'move' && !route.canMove)}
            onPress={() => void submit(intent)} />
          <Button label={m.cancel} variant="soft" disabled={busy} onPress={() => setConfirm(undefined)} />
        </Row>
      </> : <>
        {route.canMove ? <Button label={route.local ? m.cloud : m.local} disabled={busy}
          onPress={() => setConfirm({ id: route.id, action: 'move' })} /> : null}
        {route.canRelease ? <Button label={m.release} variant="soft" disabled={busy}
          onPress={() => setConfirm({ id: route.id, action: 'release' })} /> : null}
      </>}
    </Card>
  );
}
