// SPDX-License-Identifier: AGPL-3.0-only
// T20, attachments (ticket row 31; plan: scratch `t20-snapshot-plan (C).md`). A1-A2 pick files, A3-A4 read the request bodies,
// A5-A11 store them through sendTurn over fake-indexeddb, A12-A13 run the panel's controller. A14 is with A1-A2, A15 with A3-A4, A16 with A5-A11. A8 is a pin.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_LIMIT, fileKey, pickFiles, type ChatAttachment, type FileRow } from '../apps/web/src/chat/attachments';
import { createChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import type { ChatRequest } from '../apps/web/src/chat/provider';
import { sendTurn } from '../apps/web/src/chat/session';
import { conversationKey, createChatStore, type ChatDb, type Conversation, type ConversationRow } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });
const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const attachment = (id: string, name = `${id}.png`, type = 'image/png', content = `bytes of ${id}`): ChatAttachment => ({ id, name, type, size: Buffer.byteLength(content), data: base64(content) });
const meta = ({ data: _, ...rest }: ChatAttachment) => rest;

const opened: ProjectStore[] = [];
function setup() {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => useIds());
afterEach(async () => { vi.restoreAllMocks(); for (const db of opened.splice(0)) await db.close(); resetIds(); });

describe('picking files (row 31)', () => {
  const picked = (name: string, size: number, type = 'image/png') => new File([new Uint8Array(size)], name, { type });

  it('A1: exactly 16 MB over all files is accepted, one byte more is refused, and the files already there stay', async () => {
    const full = await pickFiles([], [picked('small.png', 10), picked('large.png', 16 * 1024 * 1024 - 10)]);
    expect(full.files.map(f => [f.name, f.size])).toEqual([['small.png', 10], ['large.png', 16 * 1024 * 1024 - 10]]);
    expect(full.refused).toBeNull();
    expect(ATTACHMENT_LIMIT).toBe(16 * 1024 * 1024);
    const over = await pickFiles(full.files, [picked('one.png', 1)]);
    expect(over.files).toEqual(full.files);
    expect(over.refused).toMatch(/one\.png.*16 MB/);
  });

  it('A2: another kind is refused with the allowed kinds; the type comes from the file, else from its extension; the bytes are base64', async () => {
    const kinds = await pickFiles([], [
      new File(['# Notes é'], 'notes.md'), new File(['a,b'], 'list.CSV', { type: 'application/vnd.ms-excel' }), new File(['1'], 'lines.srt', { type: 'application/x-subrip' }),
      new File(['{}'], 'data.json', { type: 'application/json' }), new File(['x'], 'code.py', { type: 'text/x-python' }), new File(['%PDF'], 'brief.pdf', { type: 'application/pdf' }),
      picked('clip.mp4', 5, 'video/mp4'),
    ]);
    expect(kinds.files.map(f => [f.name, f.type])).toEqual([
      ['notes.md', 'text/markdown'], ['list.CSV', 'text/csv'], ['lines.srt', 'text/plain'], ['data.json', 'application/json'], ['code.py', 'text/x-python'], ['brief.pdf', 'application/pdf'],
    ]);
    expect(kinds.files[0]).toMatchObject({ size: 10, data: base64('# Notes é') });
    expect(new Set(kinds.files.map(f => f.id)).size).toBe(6);
    expect(kinds.refused).toMatch(/clip\.mp4.*PNG.*JPEG.*WebP.*GIF.*PDF.*text/);
  });

  it('A14: an empty file is refused by name; the others are added', async () => {
    const r = await pickFiles([], [picked('empty.png', 0), picked('small.png', 10)]);
    expect(r.files.map(f => f.name)).toEqual(['small.png']);
    expect(r.refused).toBe('empty.png is empty.');
  });
});

// ---- the bodies
const TARGETS: Target[] = [
  { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', key: 'k' },
  { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'k' },
  { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'k' },
];
/** The parts of the first user message of the body streamProvider sends, without cache marks; the empty reply's error is not this test's concern. */
async function parts(target: Target, attachments: ChatAttachment[], editorState?: string): Promise<any> {
  let body: any;
  const fetcher = (async (_url: unknown, init?: RequestInit) => { body = JSON.parse(String(init?.body), (key, value) => key === 'cache_control' ? undefined : value); return new Response(''); }) as typeof fetch;
  const request: ChatRequest = { messages: [{ role: 'user', text: 'Look.', attachments }], tools: [], editorState };
  try { for await (const _ of streamProvider(target, fetcher).stream(request)) { /* no events */ } } catch { /* ended early */ }
  // Lane B's OK, 23 Dec: OpenAI's first message is the system text, so this takes the first user message.
  const message = (body.messages ?? body.contents).find((m: { role: string }) => m.role === 'user');
  return message.content ?? message.parts;
}
const PNG = attachment('p1'), PDF = attachment('d1', 'brief.pdf', 'application/pdf'), TXT = attachment('t1', 'notes.txt', 'text/plain', 'Café at noon');

describe('attachments in the request body (row 31)', () => {
  it.each(TARGETS)('A3: $protocol: a picture, a PDF and a text file come before the message\'s text, and the state after it', async target => {
    const [image, pdf, text, message, state] = await parts(target, [PNG, PDF, TXT], 'STATE');
    if (target.protocol === 'openai') {
      expect(image).toEqual({ type: 'image_url', image_url: { url: `data:image/png;base64,${PNG.data}` } });
      expect(pdf).toEqual({ type: 'file', file: { filename: 'brief.pdf', file_data: `data:application/pdf;base64,${PDF.data}` } });
    } else if (target.protocol === 'anthropic') {
      expect(image).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.data } });
      expect(pdf).toEqual({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: PDF.data } });
    } else {
      expect(image).toEqual({ inlineData: { mimeType: 'image/png', data: PNG.data } });
      expect(pdf).toEqual({ inlineData: { mimeType: 'application/pdf', data: PDF.data } });
    }
    const typed = target.protocol === 'gemini' ? {} : { type: 'text' };
    expect(text).toEqual({ ...typed, text: expect.stringMatching(/notes\.txt[^]*Café at noon/) });
    expect(message).toEqual({ ...typed, text: 'Look.' });
    expect(state).toEqual({ ...typed, text: 'STATE' });
  });

  it('A4: a file without its bytes is a text note with its name and type', async () => {
    for (const target of TARGETS) {
      const list = await parts(target, [meta(PNG)]);
      expect(list).toHaveLength(2);
      expect(list[0].text).toMatch(/p1\.png.*image\/png/);
    }
  });

  it('A15: a file saved as UTF-16 is read by its first two bytes', async () => {
    const le = Buffer.from('\uFEFFCafé at noon', 'utf16le'), be = Buffer.from(le).swap16();
    for (const bytes of [le, be]) {
      const [text] = await parts(TARGETS[0], [{ ...TXT, size: bytes.length, data: bytes.toString('base64') }]);
      expect(text.text).toBe('Attached file notes.txt:\nCafé at noon');
    }
  });
});

// ---- the store
function chat(db: ChatDb) {
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const store = createChatStore(db);
  const send = async (conversation: Conversation, text: string, attachments?: ChatAttachment[], replies: Step[][] = [[say('Seen.'), stop('end')]]) => {
    const provider = new ScriptedProvider(replies);
    const result = await sendTurn({ model: { connection: LOCAL, model: 'scripted' }, provider, executor, tools: CHAT_TOOLS, store, conversation, text, attachments, doc: () => editor.doc });
    expect(result.stop).toBe('done');
    return provider.requests;
  };
  return { store, send };
}
const stored = async (db: ProjectStore, c: Conversation) => (await db.row<ConversationRow>('settings', conversationKey(c.projectId, c.id)))?.conversation;
const fileOf = async (db: ProjectStore, c: Conversation, id: string) => (await db.row<FileRow>('settings', fileKey(c.projectId, c.id, id)))?.file;
/** The first attachment of the request's message `at`. */
const inRequest = (request: ChatRequest, at: number) => { const m = request.messages.at(at); return m?.role === 'user' ? m.attachments?.[0] : undefined; };

describe('stored attachments (row 31)', () => {
  it('A5: the bytes are in one row of their own; the conversation row, rewritten after every step, holds only name, type and size', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const requests = await c.send(conversation, 'Look.', [PNG], [[...toolCall('c1', 'context', {}), stop('tool_calls')], [say('Seen.'), stop('end')]]);
    expect(await fileOf(db, conversation, 'p1')).toEqual(PNG);
    const row = await stored(db, conversation);
    expect(row?.turns[0].attachments).toEqual([meta(PNG)]);
    expect(row?.turns[0].messages[0]).toEqual({ role: 'user', text: 'Look.', attachments: [meta(PNG)] });
    expect(JSON.stringify(row)).not.toContain(PNG.data);
    expect(JSON.stringify(conversation)).not.toContain(PNG.data);
    expect(requests.map(r => inRequest(r, 0))).toEqual([PNG, PNG]);
  });

  it('A6: after a reload the next turn\'s request has the bytes again', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    await c.send(conversation, 'Look.', [PNG]);
    const again = chat(db), loaded = (await again.store.load('p1', conversation.id))!;
    const [request] = await again.send(loaded, 'And the colour?');
    expect(inRequest(request, 0)).toEqual(PNG);
    expect(request.messages.at(-1)).toEqual({ role: 'user', text: 'And the colour?' });
    expect(JSON.stringify(await stored(db, conversation))).not.toContain(PNG.data);
  });

  it('A7: a file whose row is gone goes out by name and type only, and the turn still runs', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    await c.send(conversation, 'Look.', [PNG]);
    await db.deleteRow('settings', fileKey('p1', conversation.id, 'p1'));
    const [request] = await c.send(conversation, 'And the colour?');
    expect(inRequest(request, 0)).toEqual(meta(PNG));
  });

  it('A8 (pin): a conversation stored without the field opens and goes on', async () => {
    const db = setup(), c = chat(db);
    const old: Conversation = { id: 'old', projectId: 'p1', createdAt: 1, updatedAt: 1, notSent: [], turns: [{ id: 't1', at: 1, user: 'Hi.', messages: [{ role: 'user', text: 'Hi.' }, { role: 'assistant', text: 'Hello.', calls: [] }], rows: [{ kind: 'text', text: 'Hello.' }], todo: { tasks: [] }, stop: 'done' }] };
    await db.putRow<ConversationRow>('settings', { id: conversationKey('p1', 'old'), conversation: old });
    const loaded = (await c.store.load('p1', 'old'))!, [request] = await c.send(loaded, 'Next.');
    expect(request.messages).toEqual([{ role: 'user', text: 'Hi.' }, { role: 'assistant', text: 'Hello.', calls: [] }, { role: 'user', text: 'Next.' }]);
    expect(Object.keys((await stored(db, old))!.turns[1])).not.toContain('attachments');
  });

  it('A9: deleting a conversation deletes its files and keeps another conversation\'s', async () => {
    const db = setup(), c = chat(db), one = c.store.create('p1'), two = c.store.create('p1');
    await c.send(one, 'Look.', [PNG]);
    await c.send(two, 'Look.', [PDF]);
    expect(await fileOf(db, one, 'p1')).toEqual(PNG);
    await c.store.remove('p1', one.id);
    expect(await fileOf(db, one, 'p1')).toBeUndefined();
    expect(await fileOf(db, two, 'd1')).toEqual(PDF);
  });

  it('A10: a Revert deletes only the cut turns\' files, and a delete that fails does not fail it', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    await c.send(conversation, 'Look.', [PNG]);
    await c.send(conversation, 'And here.', [PDF]);
    expect(await fileOf(db, conversation, 'd1')).toEqual(PDF);
    await c.store.truncate(conversation, conversation.turns[1].id);
    expect(await fileOf(db, conversation, 'd1')).toBeUndefined();
    expect(await fileOf(db, conversation, 'p1')).toEqual(PNG);
    const refused = vi.spyOn(db, 'deleteRow').mockRejectedValueOnce(new Error('disk full'));
    await c.store.truncate(conversation, conversation.turns[0].id);
    expect(refused).toHaveBeenCalledTimes(1);
    expect((await stored(db, conversation))?.turns).toEqual([]);
  });

  it('A11: deleting a project deletes its files and keeps another project\'s', async () => {
    const db = setup(), c = chat(db), one = c.store.create((await db.create()).id), two = c.store.create((await db.create()).id);
    await c.send(one, 'Look.', [PNG]);
    await c.send(two, 'Look.', [PNG]);
    expect(await fileOf(db, one, 'p1')).toEqual(PNG);
    await db.deleteProject(one.projectId);
    expect(await fileOf(db, one, 'p1')).toBeUndefined();
    expect(await fileOf(db, two, 'p1')).toEqual(PNG);
  });

  it('A16: a turn whose write fails after its files deletes them again; a delete that fails keeps the first error', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), put = db.putRow.bind(db);
    vi.spyOn(db, 'putRow').mockImplementation(async (store, value) => {
      if ((value as { id: string }).id.startsWith('chat:')) throw new Error('disk full');
      await put(store, value);
    });
    await expect(c.send(conversation, 'Look.', [PNG, PDF])).rejects.toThrow('disk full');
    expect([await fileOf(db, conversation, 'p1'), await fileOf(db, conversation, 'd1')]).toEqual([undefined, undefined]);
    vi.spyOn(db, 'deleteRow').mockRejectedValueOnce(new Error('locked'));
    await expect(c.send(conversation, 'Look.', [PNG, PDF])).rejects.toThrow('disk full');
    expect([await fileOf(db, conversation, 'p1'), await fileOf(db, conversation, 'd1')]).toEqual([PNG, undefined]);
  });
});

// ---- the controller
async function panel(replies: (c: ReturnType<typeof createChatController>) => Step[][]) {
  const db = setup();
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' });
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  let provider = new ScriptedProvider([]);
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider: { stream: (request, signal) => provider.stream(request, signal) } });
  provider = new ScriptedProvider(replies(controller));
  await controller.mount();
  return { db, controller, requests: () => provider.requests, close: () => { controller.unmount(); executor.watcher.stop(); } };
}

describe('attachments in the panel (row 31)', () => {
  it('A12: a send with files during a turn is refused, a text still goes; the turn shows the names of its files', async () => {
    const mid: boolean[] = [];
    const p = await panel(c => [[() => { mid.push(c.send('This one too.', [PDF]), c.send('Only text.')); }, say('Seen.'), stop('end')]]);
    expect(p.controller.send('Look.', [PNG])).toBe(true);
    await p.controller.settled();
    p.close();
    expect(mid).toEqual([false, true]);
    expect(p.controller.getState().turns[0].attachments).toEqual(['p1.png']);
    expect(inRequest(p.requests()[0], -1)).toEqual(PNG);
  });

  it('A13: a turn that can\'t be stored hands back the text and the files', async () => {
    const p = await panel(() => [[say('Never asked for.'), stop('end')]]);
    vi.spyOn(p.db, 'putRow').mockRejectedValueOnce(new Error('disk full'));
    expect(p.controller.send('Look.', [PNG])).toBe(true);
    await p.controller.settled();
    p.close();
    expect(p.controller.getState().returnedText).toBe('Look.');
    expect(p.controller.getState().returnedFiles).toEqual([PNG]);
    expect(p.requests()).toEqual([]);
  });
});
