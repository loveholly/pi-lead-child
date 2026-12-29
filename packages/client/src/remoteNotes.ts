import { Value } from 'typebox/value';
import { RemoteNoteAppendSchema, RemoteNoteQuerySchema, RemoteNotesSchema, type RemoteNote } from '@pi-lead-child/protocol';
import type { ControlPlaneCredentials } from './credentialStore.ts';

// No access to chat state, history, attachments, outbox or the event socket.
export function remoteNotes(record: ControlPlaneCredentials, send: typeof fetch = globalThis.fetch.bind(globalThis)) {
  async function post(action: 'search' | 'append', body: unknown) {
    const scope = action === 'search' ? 'memory:read' : 'memory:append';
    if (!record.binding.scopes.includes(scope)) throw new Error('missing note permission');
    const response = await send(`${record.baseUrl}/v1/memory/notes/${action}`, {
      method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store',
      headers: { authorization: `Bearer ${record.accessToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('note request failed');
    return response.json() as Promise<unknown>;
  }
  return {
    async search(query: string): Promise<RemoteNote[]> {
      const request = { query: query.trim() };
      if (!Value.Check(RemoteNoteQuerySchema, request)) throw new Error('invalid query');
      const result = await post('search', request);
      if (!Value.Check(RemoteNotesSchema, result)) throw new Error('invalid note response');
      return result.notes;
    },
    preview({ title, content }: RemoteNote) {
      const request = { title, content, confirmed: true };
      if (!Value.Check(RemoteNoteAppendSchema, request)) throw new Error('invalid note');
      let sent = false;
      return Object.freeze({ title, content, async confirm() {
        if (sent) throw new Error('already submitted');
        sent = true;
        const result = await post('append', request);
        if (!result || typeof result !== 'object' || !('id' in result) || !Number.isSafeInteger(result.id)) {
          throw new Error('invalid note response');
        }
      } });
    },
  };
}
