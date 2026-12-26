import { phoneModule, watchPhoneSocket } from '../../plugins/phone/bridge';
import type { DeviceAdapter, ControlPlaneSocket } from '@pi-lead-child/client';

const native = phoneModule;
let serial = 0;
const nextId = () => String(++serial);
function open(id: string, url: string): ControlPlaneSocket {
  if (!native) throw Error('Missing Android transport');
  const seq = nextId();
  let state = 0;
  const socket: ControlPlaneSocket = {
    get readyState() {
      return state;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(text) {
      if (state === 1) native.send(seq, text);
    },
    close() {
      if (state >= 2) return;
      state = 3;
      subscription.remove();
      native.close(seq);
    },
  };
  const subscription = watchPhoneSocket((msg) => {
    if (msg.seq !== seq) return;
    if (msg.type === 'open') {
      state = 1;
      socket.onopen?.();
    } else if (msg.type === 'message') socket.onmessage?.({ data: msg.data });
    else {
      state = 3;
      subscription.remove();
      socket.onclose?.({ code: Number(msg.data) });
    }
  });
  native.connect(id, seq, url);
  return socket;
}

export const deviceAdapter: DeviceAdapter | undefined = native
  ? {
      async enroll(id, invite) {
        return JSON.parse(await native.enroll(id, invite.endpoint, invite.pin, invite.id, invite.secret));
      },
      forget: (id) => native.forget(id),
      transport(id) {
        return {
          createWebSocket: (url) => open(id, url),
          fetch: async (input, init = {}) => {
            if (typeof input !== 'string' || (init.body != null && typeof init.body !== 'string'))
              throw Error('request');
            const seq = nextId();
            const headers: Record<string, string> = {};
            new Headers(init.headers).forEach((v, k) => {
              headers[k] = v;
            });
            const abort = () => native.abort(seq);
            const signal = init.signal;
            if (signal?.aborted) throw Error('cancelled');
            signal?.addEventListener('abort', abort);
            try {
              const res = await native.request(id, seq, input, init.method ?? 'GET', headers, init.body ?? null);
              if (signal?.aborted) throw Error('cancelled');
              if (typeof res.text === 'string')
                return new Response(res.text, { status: res.status, headers: res.headers });
              const bytes = Uint8Array.from(atob(res.body ?? ''), (ch) => ch.charCodeAt(0));
              return new Response(bytes.length ? bytes.buffer : null, {
                status: res.status,
                headers: res.headers,
              });
            } finally {
              signal?.removeEventListener('abort', abort);
            }
          },
        };
      },
    }
  : undefined;
