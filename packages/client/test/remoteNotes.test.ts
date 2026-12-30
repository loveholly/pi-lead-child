import { describe, expect, it, vi } from 'vitest';
import { ControlPlaneClient, remoteNotes, type ControlPlaneCredentials } from '../src/index.ts';

const record: ControlPlaneCredentials = {
  accessToken: 'test-token', baseUrl: 'https://gateway.example.com', lastSeq: 0,
  binding: { id: 1, kind: 'companion', name: 'office', scopes: ['memory:read', 'memory:append'] },
};

describe('explicit remote notes', () => {
  it('sends only the query and the confirmed snapshot, once', async () => {
    const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ notes: [], id: 1 }));
    const notes = remoteNotes(record, send);
    const draft = { title: 'Fruit', content: 'Pear', attachments: ['private'], summary: 'private' };
    const preview = notes.preview(draft);
    draft.content = 'Edited';
    expect(send).not.toHaveBeenCalled();
    await preview.confirm();
    await expect(preview.confirm()).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBe(`${record.baseUrl}/v1/memory/notes/append`);
    expect(JSON.parse(String(send.mock.calls[0]?.[1]?.body))).toEqual({ title: 'Fruit', content: 'Pear', confirmed: true });
    send.mockResolvedValueOnce(Response.json({ notes: [] }));
    await notes.search(' pear ');
    expect(JSON.parse(String(send.mock.calls[1]?.[1]?.body))).toEqual({ query: 'pear' });
    expect(send.mock.calls[1]?.[1]?.redirect).toBe('error');
    await expect(notes.search('   ')).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('recognizes a legacy server without redeeming and refuses an unexpectedly broad grant', async () => {
    const save = vi.fn(async () => {});
    const send = vi.fn(async () => new Response(null, { status: 404 }));
    const client = new ControlPlaneClient({ fetch: send, credentials: { save, async clear() {}, async load() { return null; } } });
    expect(await client.previewCode(record.baseUrl, 'PLC-ABCD')).toBeNull();
    expect(send).toHaveBeenCalledTimes(1);
    send.mockResolvedValueOnce(Response.json({ binding: { ...record.binding, scopes: ['chat', 'memory:read'] }, access_token: 'test-token' }));
    await expect(client.pair(record.baseUrl, 'PLC-ABCD', undefined, ['memory:read'])).rejects.toThrow();
    expect(save).not.toHaveBeenCalled();
  });
});
