// SPDX-License-Identifier: AGPL-3.0-only
// T20, the editor-state snapshot (ticket rows 12 and 31; plan: scratch `t20-snapshot-plan (C).md`). S1-S3 read the state itself,
// S4-S5 run the panel's controller, S6-S10 and S14-S18 the loop's rules for a refused request, S11-S13 the request bodies. S8, S9 and S17 are pins.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatAttachment } from '../apps/web/src/chat/attachments';
import { createChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatMessage, ChatRequest } from '../apps/web/src/chat/provider';
import { addState, editorState, FILES_LEFT_OUT, STATE_LEFT_OUT } from '../apps/web/src/chat/snapshot';
import { conversationKey, type ConversationRow } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { resetView, setView } from '../apps/web/src/editor/view';
import { ProviderError } from '../apps/web/src/settings/protocols';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { Asset, AssetLink, ProjectDocument } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';
import { assets, build, fixture, links, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });
const editorOn = (doc: ProjectDocument) => createEditor(doc, { options: { projectId: 'p1' } });
const executorOn = (editor: ReturnType<typeof createEditor>) => createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });

const opened: ProjectStore[] = [];
function setup() {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => { useIds(); resetView(); });
afterEach(async () => { vi.restoreAllMocks(); for (const db of opened.splice(0)) await db.close(); resetIds(); resetView(); });

// ---- the state itself
const library = (list: Asset[], linked: AssetLink[]) => ({ row: async () => undefined, library: async () => ({ assets: list, folders: [], links: linked }) }) as unknown as ProjectStore;
/** The JSON after the first line. */
const parsed = (text: string) => JSON.parse(text.slice(text.indexOf('\n') + 1));
const LIMIT = 24_000;

describe('the editor state (row 12)', () => {
  it('S1: holds the playhead, the selection, the canvas, the timeline and this project\'s live assets with their capabilities', async () => {
    const list = assets().map(a => a.id === 'asset-vid1' ? { ...a, processing_steps: { analysis: 'processing', transcription: 'complete' } } as Asset : a);
    const [first, second] = links();
    const linked = [...links(), { ...first, id: 'x1', projectId: 'p2', agent_id: 'video_8' }, { ...second, id: 'x2', agent_id: 'video_9', deleted_at: '2026-10-02T00:00:00Z' }];
    const text = await editorState(editorOn(fixture()).runtime, library(list, linked), () => ({ selection: ['v1', 't1'], playheadMs: 1500 }));
    expect(text).toContain('"playheadSeconds":1.5');
    const state = parsed(text);
    expect(state.selectedItems).toEqual(['v1', 't1']);
    expect(state.canvas).toEqual({ width: 1080, height: 1920 });
    expect(state.timeline.canvasSize).toBeUndefined();
    expect(state.timeline.tracks.V1.items[0]).toMatchObject({ id: 'v1', start: 0, end: 4 });
    expect(state.assets.map((a: { id: string }) => a.id)).toEqual(['video_1', 'video_2', 'image_1', 'audio_1', 'video_3', 'video_4']);
    expect(state.assets[0]).toEqual({ id: 'video_1', name: 'asset-vid1.bin', type: 'video', duration: 10, capabilities: { analysis: 'pending', transcript: 'ready' } });
    expect(state.assets[2]).toEqual({ id: 'image_1', name: 'asset-img1.bin', type: 'image' });
  });

  it('S2: with 2,000 items and 300 assets it stays inside the limit, is whole JSON, keeps the counts and names the tools for the rest', async () => {
    const doc = build({ tracks: [mkTrack('V1', 'video')], items: Array.from({ length: 2000 }, (_, i) => video(`item_${i}`, 'V1', i * 100, i * 100 + 100)) });
    const [asset] = assets(), [link] = links();
    const list = Array.from({ length: 300 }, (_, i) => ({ ...asset, id: `a${i}`, name: `A recording from the second camera, take ${i}, with a long file name.mp4` }));
    const text = await editorState(editorOn(doc).runtime, library(list, list.map((a, i) => ({ ...link, id: `l${i}`, assetId: a.id, agent_id: `video_${i + 1}` }))), () => ({ selection: [], playheadMs: 0 }));
    expect(text).toContain('"playheadSeconds":0');
    expect(text.length).toBeLessThanOrEqual(LIMIT);
    const state = parsed(text);
    expect(state.timeline.tracks.V1.itemCount).toBe(2000);
    expect(state.timeline.tracks.V1.items).toBeUndefined();
    expect(state.assets.length).toBeGreaterThan(50);
    expect(state.assets.length + state.moreAssets).toBe(300);
    expect(text.split('\n')[0]).toMatch(/context.*viewProjectAssets/);
  });

  it('S3: 300 tracks and 2,000 selected items stay inside the limit too, with the counts', async () => {
    const doc = build({
      tracks: Array.from({ length: 300 }, (_, i) => mkTrack(`V${i}`, 'video')),
      items: Array.from({ length: 2000 }, (_, i) => video(`item_${i}`, `V${i % 300}`, i * 100, i * 100 + 100)),
    });
    const text = await editorState(editorOn(doc).runtime, library(assets(), links()), () => ({ selection: doc.items.map(i => i.id), playheadMs: 0 }));
    expect(text).toContain('"playheadSeconds":0');
    expect(text.length).toBeLessThanOrEqual(LIMIT);
    const state = parsed(text);
    expect(state.selectedItems).toHaveLength(100);
    expect(state.moreSelectedItems).toBe(1900);
    expect(state.timeline).toMatchObject({ trackCount: 300, itemCount: 2000 });
    expect(state.assets).toHaveLength(6);
  });
});

// ---- through the panel's controller
async function panel(replies: Step[][]) {
  const db = setup();
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' });
  const editor = editorOn(world()), executor = executorOn(editor), provider = new ScriptedProvider(replies);
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider });
  await controller.mount();
  const send = async (text: string) => { expect(controller.send(text)).toBe(true); await controller.settled(); };
  return { db, controller, provider, send, close: () => { controller.unmount(); executor.watcher.stop(); } };
}

describe('the state in a turn (row 12)', () => {
  it('S4: the model sees the playhead with no tool call; the stored turn, the title and the next turn\'s messages hold nothing of it', async () => {
    const p = await panel([[say('At the start.'), stop('end')], [say('Still there.'), stop('end')]]);
    setView({ playheadMs: 1500 });
    await p.send('Where am I?');
    await p.send('And now?');
    await p.controller.listHistory();
    p.close();
    expect(String(p.provider.requests[0].editorState)).toContain('"playheadSeconds":1.5');
    expect(p.provider.requests).toHaveLength(2);
    expect(String(p.provider.requests[1].editorState)).toContain('"playheadSeconds":1.5');
    expect(JSON.stringify(p.provider.requests[1].messages)).not.toContain('playheadSeconds');
    const row = await p.db.row<ConversationRow>('settings', conversationKey('p1', p.controller.getState().conversationId!));
    expect(row!.conversation.turns).toHaveLength(2);
    expect(JSON.stringify(row)).not.toContain('playheadSeconds');
    expect(p.controller.getState().history[0].title).toBe('Where am I?');
  });

  it('S5: the state is read again for every request: the second one shows the edit and the playhead of now, and nothing that is as before', async () => {
    const p = await panel([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), () => setView({ playheadMs: 2500 }), stop('tool_calls')],
      [say('Deleted.'), stop('end')],
    ]);
    await p.send('Delete the clip.');
    p.close();
    expect(String(p.provider.requests[0].editorState)).toContain('"id":"v1"');
    expect(p.provider.requests).toHaveLength(2);
    expect(String(p.provider.requests[1].editorState)).toContain('"playheadSeconds":2.5');
    expect(String(p.provider.requests[1].editorState)).not.toContain('"id":"v1"');
    expect(String(p.provider.requests[1].editorState)).toContain('"items":{"v1":null}');
    expect(String(p.provider.requests[1].editorState)).not.toContain('"canvas"');
  });
});

// ---- too large
const failing = (status: number): Step => () => { throw new ProviderError('refused by the provider', status); };
const file = (id: string): ChatAttachment => ({ id, name: `${id}.png`, type: 'image/png', size: 3, data: 'AAAA' });
const CHANGED = 'Editor state at this moment, only what changed (times in seconds). Every other field is as before; null means it is not listed any more; items and assets stand under their ids:';
/** One turn on world(). The state counts its reads; `states` has each text on one line: 'STATE 1', or CHANGED and the count. */
async function turn(replies: Step[][], messages: ChatMessage[] = [{ role: 'user', text: 'Look.' }]) {
  const editor = editorOn(world()), provider = new ScriptedProvider(replies);
  let reads = 0;
  const result = await runTurn({
    model: { connection: LOCAL, model: 'scripted' }, provider, executor: executorOn(editor), tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
    messages, editorState: async () => `STATE\n{"read":${++reads}}`,
  });
  return { result, requests: provider.requests, states: provider.requests.map(r => r.editorState?.replace(/\n\{"read":(\d+)\}$/, ' $1')), events: result.rows.flatMap(r => r.kind === 'event' ? [r.text] : []) };
}
const REFUSED = 'Earlier attachments were left out: the provider refused the request.';
const dataOf = (request: ChatRequest) => request.messages.map(m => m.role === 'user' ? m.attachments?.[0].data : undefined);
const HISTORY: ChatMessage[] = [
  { role: 'user', text: 'Old.', attachments: [file('old')] }, { role: 'assistant', text: 'Seen.', calls: [] }, { role: 'user', text: 'New.', attachments: [file('new')] },
];

describe('a request that is too large (row 31)', () => {
  it('S6: one 413 sends the request again without the state and adds one row; the turn\'s later requests go without it and add none', async () => {
    const r = await turn([[failing(413)], [...toolCall('c1', 'context', {}), stop('tool_calls')], [say('One clip.'), stop('end')]]);
    expect(r.states).toEqual(['STATE 1', undefined, undefined]);
    expect(r.events).toEqual([STATE_LEFT_OUT]);
    expect(r.requests[1].messages).toEqual(r.requests[0].messages);
    expect(r.result.stop).toBe('done');
  });

  it('S7: a second 413 with no earlier attachment ends the turn with the error after 2 requests', async () => {
    const r = await turn([[failing(413)], [failing(413)], [say('Never asked for.'), stop('end')]]);
    expect(r.requests).toHaveLength(2);
    expect(r.result.stop).toBe('error');
    expect(r.events).toEqual(['Error: refused by the provider']);
  });

  it('S8 (pin): another status gets no second request', async () => {
    const r = await turn([[failing(500)], [say('Never asked for.'), stop('end')]]);
    expect(r.requests).toHaveLength(1);
    expect(r.events).toEqual(['Error: refused by the provider']);
  });

  it('S9 (pin): a 413 after the reply has begun gets no second request', async () => {
    const r = await turn([[say('Half a'), failing(413)], [say('Never asked for.'), stop('end')]]);
    expect(r.requests).toHaveLength(1);
    expect(r.result.stop).toBe('error');
  });

  it('S10: once earlier files are gone the state comes back; the row names only what was left out, and it stays out; this turn\'s own files never go', async () => {
    const r = await turn([[failing(413)], [failing(413)], [...toolCall('c1', 'context', {}), stop('tool_calls')], [say('One picture.'), stop('end')]], HISTORY);
    expect(r.requests).toHaveLength(4);
    expect(r.states).toEqual(['STATE 1', undefined, 'STATE 2', `${CHANGED} 3`]);
    expect(r.requests.map(q => dataOf(q).slice(0, 3))).toEqual([['AAAA', undefined, 'AAAA'], ['AAAA', undefined, 'AAAA'], [undefined, undefined, 'AAAA'], [undefined, undefined, 'AAAA']]);
    expect(r.requests[2].messages[0]).toMatchObject({ text: 'Old.', attachments: [{ name: 'old.png', type: 'image/png' }] });
    expect(r.events).toEqual([FILES_LEFT_OUT]);
  });

  it('S14: then both are left out, one row each; a fourth 413 ends the turn with the error only', async () => {
    const r = await turn([[failing(413)], [failing(413)], [failing(413)], [say('One picture.'), stop('end')]], HISTORY);
    expect(r.states).toEqual(['STATE 1', undefined, 'STATE 2', undefined]);
    expect(dataOf(r.requests[3])).toEqual([undefined, undefined, 'AAAA']);
    expect(r.events).toEqual([STATE_LEFT_OUT, FILES_LEFT_OUT]);
    const again = await turn([[failing(413)], [failing(413)], [failing(413)], [failing(413)], [say('Never asked for.'), stop('end')]], HISTORY);
    expect(again.requests).toHaveLength(4);
    expect(again.events).toEqual(['Error: refused by the provider']);
  });

  it.each([400, 415, 422])('S15: a %i with earlier files gets one more request, without their bytes and with the state', async status => {
    const r = await turn([[failing(status)], [say('One picture.'), stop('end')]], HISTORY);
    expect(r.states).toEqual(['STATE 1', 'STATE 2']);
    expect(r.requests.map(dataOf)).toEqual([['AAAA', undefined, 'AAAA'], [undefined, undefined, 'AAAA']]);
    expect(r.events).toEqual([REFUSED]);
    const again = await turn([[failing(status)], [failing(status)], [say('Never asked for.'), stop('end')]], HISTORY);
    expect(again.requests).toHaveLength(2);
    expect(again.events).toEqual(['Error: refused by the provider']);
  });

  it('S16: a 400 to the request without the state, after a 413, drops the files and brings the state back', async () => {
    const r = await turn([[failing(413)], [failing(400)], [say('One picture.'), stop('end')]], HISTORY);
    expect(r.states).toEqual(['STATE 1', undefined, 'STATE 2']);
    expect(r.events).toEqual([REFUSED]);
  });

  it('S17 (pin): a 400 with only this turn\'s files, and a 500 with earlier files, get no second request', async () => {
    expect((await turn([[failing(400)], [say('Never asked for.'), stop('end')]], HISTORY.slice(2))).requests).toHaveLength(1);
    expect((await turn([[failing(500)], [say('Never asked for.'), stop('end')]], HISTORY)).requests).toHaveLength(1);
  });

  it('S18: files over 25 MB in base64 count as too large without a request; exactly 25 MB goes out', async () => {
    const MB = 1024 * 1024, sized = (old: number, own: number): ChatMessage[] => [
      { role: 'user', text: 'Old.', attachments: [{ ...file('old'), size: old }] }, HISTORY[1], { role: 'user', text: 'New.', attachments: [{ ...file('new'), size: own }] },
    ];
    const reply = [[say('One picture.'), stop('end')]];
    const over = await turn(reply, sized(12 * MB, 6.75 * MB + 1));
    expect(over.requests.map(dataOf)).toEqual([[undefined, undefined, 'AAAA']]);
    expect(over.states).toEqual(['STATE 1']);
    expect(over.events).toEqual([FILES_LEFT_OUT]);
    expect((await turn(reply, sized(12 * MB, 6.75 * MB))).requests.map(dataOf)).toEqual([['AAAA', undefined, 'AAAA']]);
    const own = await turn(reply, sized(0, 19 * MB));
    expect(own.requests).toHaveLength(0);
    expect(own.result.rows).toEqual([expect.objectContaining({ kind: 'error', code: 'REQUEST_TOO_LARGE', text: expect.stringContaining('25 MB') })]);
  });
});

// ---- the bodies
const TARGETS: Target[] = [
  { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', key: 'k' },
  { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'k' },
  { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'k' },
];
/** The messages list of the body streamProvider sends, without the cache marks (Z1 and Z2 in t20-cache.test.ts read those); the empty
 *  reply's error is not this test's concern. */
async function sent(target: Target, request: Partial<ChatRequest>): Promise<any[]> {
  let body: any;
  const fetcher = (async (_url: unknown, init?: RequestInit) => { body = JSON.parse(String(init?.body), (key, value) => key === 'cache_control' ? undefined : value); return new Response(''); }) as typeof fetch;
  try { for await (const _ of streamProvider(target, fetcher).stream({ messages: [], tools: [], ...request })) { /* no events */ } } catch { /* ended early */ }
  return body.messages ?? body.contents;
}
const partsOf = (message: any): any[] => message.content ?? message.parts;

describe('the request body', () => {
  it('S11: a body over 25 MB is never sent: status 413 and our own text; the size counts bytes, not characters', async () => {
    const fetcher = vi.fn(async () => new Response('')), provider = streamProvider(TARGETS[0], fetcher as unknown as typeof fetch);
    const ask = async (text: string) => { for await (const _ of provider.stream({ messages: [{ role: 'user', text }], tools: [] })) { /* no events */ } };
    await expect(ask('x'.repeat(25 * 1024 * 1024))).rejects.toMatchObject({ name: 'ProviderError', status: 413, message: expect.stringContaining('25 MB') });
    await expect(ask('é'.repeat(13 * 1024 * 1024))).rejects.toMatchObject({ status: 413 });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(ask('x'.repeat(24 * 1024 * 1024))).rejects.not.toMatchObject({ status: 413 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(TARGETS)('S12: $protocol: the state is the last text of the last message, on a first request and after a tool result, with no extra message', async target => {
    const user: ChatMessage = { role: 'user', text: 'Hi.' };
    const after: ChatMessage[] = [user, { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true } }];
    for (const messages of [[user], after]) {
      const plain = await sent(target, { messages }), state = await sent(target, { messages, editorState: 'STATE' });
      expect(state).toHaveLength(plain.length);
      expect(state.slice(0, -1)).toEqual(plain.slice(0, -1));
      const last = state.at(-1), before = plain.at(-1);
      expect(last.role).toBe(before.role);
      if (target.protocol === 'openai') expect(last.content).toBe(`${before.content}\n\nSTATE`);
      else expect(partsOf(last)).toEqual([...partsOf(before), target.protocol === 'anthropic' ? { type: 'text', text: 'STATE' } : { text: 'STATE' }]);
    }
  });

  it('S13: an OpenAI message whose content is a list gets one more text part', () => {
    const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }, first = { role: 'tool', tool_call_id: 'c1', content: '{}' };
    expect(addState('openai', [first, { role: 'user', content: [image] }], 'STATE')).toEqual([first, { role: 'user', content: [image, { type: 'text', text: 'STATE' }] }]);
  });
});
