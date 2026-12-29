// SPDX-License-Identifier: AGPL-3.0-only
// T20, the cache marks (plan: scratch `t20-cache-plan (C).md`). A mark stores the request up to and including its block, so the tests
// read each body in the provider's order (tools, system, messages) and compare it up to a mark. Z8 and Z10 are guards,
// green from the start. Z6 records a limit. Z9 and Z14 are the usage counts, from the reply to the stored turn and the device counter.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import type { ChatAttachment } from '../apps/web/src/chat/attachments';
import { markCache } from '../apps/web/src/chat/cache';
import { createChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatEvent, ChatMessage, ChatRequest, ChatTool } from '../apps/web/src/chat/provider';
import { contextOf, conversationKey, type Conversation, type ConversationRow, type StoredTurn } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { SYSTEM_TEXT } from '../apps/web/src/chat/system';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { resetView, setView } from '../apps/web/src/editor/view';
import { countTurn, modelLine, readUsage } from '../apps/web/src/settings/meter';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage } from './t20-mock';

const anthropic: Target = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'k' };
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const TOOL: ChatTool = { name: 'context', description: 'Reads the timeline.', inputSchema: { type: 'object', properties: {} } };
const user = (text: string, attachments?: ChatAttachment[]): ChatMessage => ({ role: 'user', text, ...(attachments ? { attachments } : {}) });
const said = (text: string): ChatMessage => ({ role: 'assistant', text, calls: [] });
const file = (name: string, type: string, content: string): ChatAttachment => ({ id: name, name, type, size: content.length, data: Buffer.from(content).toString('base64') });
const PNG = file('p1.png', 'image/png', 'picture'), PDF = file('brief.pdf', 'application/pdf', 'pages'), TXT = file('notes.txt', 'text/plain', 'Noon');
const PICTURE: ToolResult = { success: true, content: [{ type: 'text', text: '0 s' }, { type: 'image', mimeType: 'image/png', base64: 'QUJD' }] };

// ---- SSE replies
const sse = (...events: Record<string, unknown>[]) => events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const reply = (content_block: object, delta: object) => sse(
  { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: {}, usage: { output_tokens: 20 } }, { type: 'message_stop' });
const text = (value: string) => reply({ type: 'text' }, { type: 'text_delta', text: value });
const call = (id: string) => reply({ type: 'tool_use', id, name: 'context', input: {} }, { type: 'input_json_delta', partial_json: '{}' });

/** Records each request's body as text and answers it with the next reply. A held one stays open after its text, until the request's signal ends it. */
function recorder(replies: (string | { held: string })[]) {
  const bodies: string[] = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const next = replies[bodies.push(String(init?.body)) - 1];
    if (next === undefined) throw new Error(`no scripted reply for request ${bodies.length}`);
    if (typeof next === 'string') return new Response(next);
    return new Response(new ReadableStream({ start(body) {
      body.enqueue(new TextEncoder().encode(next.held));
      init?.signal?.addEventListener('abort', () => body.error(init.signal!.reason), { once: true });
    } }));
  }) as typeof fetch;
  return { bodies, fetcher };
}
/** The body of one request; the empty reply's error is not this test's concern. */
async function sent(target: Target, request: Partial<ChatRequest>): Promise<string> {
  const { bodies, fetcher } = recorder(['']);
  try { for await (const _ of streamProvider(target, fetcher).stream({ messages: [user('Hi.')], tools: [TOOL], ...request })) { /* no events */ } } catch { /* ended early */ }
  return bodies[0];
}
const CHANGED = 'Editor state at this moment, only what changed (times in seconds). Every other field is as before; null means it is not listed any more; items and assets stand under their ids:';
/** One loop turn; the state is new at every request. */
async function turn(replies: string[], messages: ChatMessage[], result: ToolResult = { success: true }) {
  const { bodies, fetcher } = recorder(replies);
  let reads = 0;
  const { stop } = await runTurn({
    model: { connection: LOCAL, model: 'm' }, provider: streamProvider(anthropic, fetcher), executor: { execute: async () => result },
    tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1', messages, editorState: async () => `STATE\n{"read":${++reads}}`,
  });
  expect(stop).toBe('done');
  expect(bodies).toHaveLength(replies.length);
  return bodies;
}

// ---- reading an Anthropic body as the provider does
interface Place { key: string; block: any; mark: unknown }
/** Every tool, system block and message block in order; `key` is its bytes without the mark, with its message's place and role. */
function read(body: string): Place[] {
  const { tools, system, messages } = JSON.parse(body);
  const list: [string, any][] = [
    ...tools.map((t: any) => ['tools', t]), ...(typeof system === 'string' ? [{ type: 'text', text: system }] : system).map((b: any) => ['system', b]),
    ...messages.flatMap((m: any, i: number) => m.content.map((b: any) => [`${i} ${m.role}`, b])),
  ];
  return list.map(([where, { cache_control: mark, ...block }]) => ({ key: `${where} ${JSON.stringify(block)}`, block, mark }));
}
/** `at`: the places of the marks, after the rules that hold for every body. `a` is the first; `b` is the last block that is no state
 *  text: the last mark, or the block in front of it when the last mark is on the state. It throws when the messages have no mark. */
function marksOf(body: string): { a: number; b: number; at: number[] } {
  const places = read(body), at = places.flatMap((p, i) => p.mark === undefined ? [] : [i]);
  if (at.length < 2) throw new Error(`${at.length} marks: the system's or the messages' is missing`);
  // The provider takes at most 4. None inside another block, such as a tool result's picture.
  expect(body.split('"cache_control"').length - 1).toBe(at.length);
  for (const i of at) {
    expect(places[i].mark).toEqual({ type: 'ephemeral' });
    if (places[i].block.type === 'text') expect(places[i].block.text.trim()).not.toBe('');
    expect(places[i].key).not.toMatch(/^\d+ assistant /);
  }
  expect(places[at[0]].key).toBe(`system ${JSON.stringify({ type: 'text', text: SYSTEM_TEXT })}`);
  expect(at.length).toBeLessThanOrEqual(4);
  const last = at.at(-1)!;
  return { a: at[0], b: /^(STATE|Editor state at this moment)/.test(places[last].block.text) ? last - 1 : last, at };
}
/** The bytes up to and including a place. */
const prefix = (body: string, at: number) => read(body).slice(0, at + 1).map(p => p.key);
/** `after` reads what `before` stored at a mark, its last one if not given: both have a mark there, with the same bytes up to it. */
function expectHit(before: string, after: string, place = marksOf(before).at.at(-1)!) {
  expect(marksOf(before).at).toContain(place);
  expect(marksOf(after).at).toContain(place);
  expect(prefix(after, place)).toEqual(prefix(before, place));
}
const lastText = (body: string): string => read(body).at(-1)!.block.text;

// ---- the panel's controller over a test database
const opened: ProjectStore[] = [];
const closing: (() => void)[] = [];
function setup() {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => { useIds(); resetView(); });
afterEach(async () => { vi.unstubAllGlobals(); for (const close of closing.splice(0)) close(); for (const db of opened.splice(0)) await db.close(); resetIds(); resetView(); });
/** `results` answer the tool calls in order; without them the real executor does. The requests are counted as in the app. */
async function panel(db: ProjectStore, replies: Parameters<typeof recorder>[0], results?: ToolResult[]) {
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'm' } }, speech: 'local' });
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] }));
  const real = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const executor = results ? { ...real, execute: async () => results.shift()! } : real;
  const { bodies, fetcher } = recorder(replies);
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider: streamProvider(anthropic, fetcher), count: countTurn });
  closing.push(() => { controller.unmount(); real.watcher.stop(); });
  await controller.mount();
  const send = async (message: string) => {
    expect(controller.send(message)).toBe(true);
    await controller.settled();
    expect(controller.getState().turns.at(-1)?.stop).toBe('done');
  };
  return { bodies, send, controller };
}

describe('the marks of a request to api.anthropic.com', () => {
  it('Z1: a first request: marks on system, on the state text and on the block before it; without a state on the very last block', async () => {
    const withState = await sent(anthropic, { editorState: 'STATE' }), without = await sent(anthropic, {});
    // One tool, the system text, 'Hi.', then the state.
    expect(marksOf(withState).at).toEqual([1, 2, 3]);
    expect(read(withState)).toHaveLength(4);
    expect(read(withState)[3].block).toEqual({ type: 'text', text: 'STATE' });
    expect(marksOf(without).at).toEqual([1, 2]);
    expect(read(without)).toHaveLength(3);
  });

  it('Z2: a tool round with the state changed: the second request has the same bytes up to the first one\'s last mark, its state text, and a mark there too', async () => {
    const [first, second] = await turn([call('c1'), text('Done.')], [user('Look.')]);
    expect([lastText(first), lastText(second)]).toEqual(['STATE\n{"read":1}', `${CHANGED}\n{"read":2}`]);
    expectHit(first, second);
    expect(read(second)[marksOf(second).b].block).toMatchObject({ type: 'tool_result', tool_use_id: 'c1' });
  });

  it('Z3: with a picture in the tool result the mark is on the tool_result, and a third request has the same bytes up to it', async () => {
    const [first, second, third] = await turn([call('c1'), call('c2'), text('Done.')], [user('Look.')], PICTURE);
    expectHit(first, second);
    const { block } = read(second)[marksOf(second).b];
    expect(block).toMatchObject({ type: 'tool_result', tool_use_id: 'c1' });
    expect(block.content.at(-1)).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
    expectHit(second, third);
  });

  it('Z4: with a picture, a PDF and a text file in the user message', async () => {
    const [first, second] = await turn([call('c1'), text('Done.')], [user('Look.', [PNG, PDF, TXT])]);
    expectHit(first, second);
    const { a, b } = marksOf(first);
    expect(read(first).slice(a + 1, b + 1).map(p => p.block.type)).toEqual(['image', 'document', 'text', 'text']);
    expect(read(first)[b].block.text).toBe('Look.');
  });

  it('Z5: a new turn, and one after a reload: the first request has the same bytes as the first request of the turn before, up to the block before its state', async () => {
    const db = setup(), p = await panel(db, [call('c1'), text('One clip.'), text('Four seconds.')]);
    await p.send('How many clips?');
    setView({ playheadMs: 1500 });
    await p.send('How long is it?');
    expect(p.bodies).toHaveLength(3);
    expect(lastText(p.bodies[2])).not.toBe(lastText(p.bodies[0]));
    expectHit(p.bodies[0], p.bodies[2], marksOf(p.bodies[0]).b);
    const again = await panel(db, [text('Yes.')]);
    await again.send('Is that all?');
    expect(again.bodies).toHaveLength(1);
    expectHit(p.bodies[2], again.bodies[0], marksOf(p.bodies[2]).b);
  });

  it('Z6 (a limit, no fault): after a turn with tool steps the bytes are the same up to that turn\'s own text, where the marks are, and differ from there', async () => {
    const p = await panel(setup(), [call('c1'), call('c2'), text('Seen.'), text('Yes.')], [{ success: true }, PICTURE]);
    await p.send('Look.');
    await p.send('Is that all?');
    expect(p.bodies).toHaveLength(4);
    const [first, , before, after] = p.bodies, { b } = marksOf(first);
    expect(read(first)[b].block.text).toBe('Look.');
    expect(marksOf(after).at.slice(1).map(i => read(after)[i].block.text)).toEqual(['Look.', 'Is that all?', lastText(after)]);
    expect(prefix(after, b)).toEqual(prefix(before, b));
    expect(read(after)[b + 1].key).not.toBe(read(before)[b + 1].key);
  });

  it('Z7: 25 calls in one step; a blank text never gets a mark', async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `c${i + 1}`), messages = [user('Look.')];
    const calls = sse(...ids.flatMap((id, index) => [{ type: 'content_block_start', index, content_block: { type: 'tool_use', id, name: 'context', input: {} } }, { type: 'content_block_stop', index }]), { type: 'message_stop' });
    const [first, second] = await turn([calls, text('Done.')], messages);
    expectHit(first, second);
    expect(read(second)[marksOf(second).b].block.tool_use_id).toBe('c25');
    // The next turn: its request has a mark on the turn's start before it, with no state text there.
    const next = await sent(anthropic, { tools: CHAT_TOOLS, editorState: 'STATE', messages: [
      ...messages, { role: 'assistant', text: '', calls: ids.map(id => ({ id, name: 'context', input: {} })) }, ...ids.map((id): ChatMessage => ({ role: 'tool', id, result: { success: true } })), said('Done.'), user('Next.'),
    ] });
    expectHit(first, next, marksOf(first).b);
    const blank = await sent(anthropic, { messages: [user(' ', [PNG])], editorState: 'STATE' });
    expect(read(blank)[marksOf(blank).b].block.type).toBe('image');
    // `userParts` sends no blank text beside a file, so the step back over one is checked on `markCache` itself.
    const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }, space = { type: 'text', text: ' ' };
    expect(markCache([{ role: 'user', content: [image, space] }])).toEqual([{ role: 'user', content: [{ ...image, cache_control: { type: 'ephemeral' } }, space] }]);
    // A message with nothing but a blank text: no mark.
    const only = [{ role: 'user', content: [{ type: 'text', text: ' \n' }] }];
    expect(markCache(only)).toEqual(only);
  });

  it('Z13: after a summary the marks are right, also when the summary covers every turn', async () => {
    const made = (id: string, ask: string, answer: string): StoredTurn => ({ id, at: 1, user: ask, messages: [user(ask), said(answer)], rows: [], todo: { tasks: [] }, stop: 'done' });
    const talk = (throughTurnId: string): Conversation => ({
      id: 'conv-1', projectId: 'p1', createdAt: 1, updatedAt: 1, notSent: [], turns: [made('t1', 'One?', 'One.'), made('t2', 'Two?', 'Two.')], compacted: { text: 'Counted.', throughTurnId, atTurnId: 't3' },
    });
    const some = await sent(anthropic, { messages: [...contextOf(talk('t1')), user('Next.')], editorState: 'STATE' }), marks = marksOf(some);
    expect(read(some)[marks.b].block.text).toBe('Next.');
    expect(read(some)[marks.at[1]].block.text).toMatch(/^Summary of the earlier conversation:\nCounted\.[^]*Two\?$/);
    const all = await sent(anthropic, { messages: [...contextOf(talk('t2')), user('Next.')], editorState: 'STATE' });
    expect(marksOf(all).at.slice(1).map(i => read(all)[i].block.text)).toEqual(['Next.', 'STATE']);
  });
});

describe('what stays as it was', () => {
  const HISTORY: ChatMessage[] = [user('Hi.'), { role: 'assistant', text: 'One moment.', calls: [{ id: 'c1', name: 'context', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true } }, user('Go on.')];
  const { name, description, inputSchema } = TOOL;
  const ANTHROPIC = { model: 'm', max_tokens: 32_000, stream: true, system: SYSTEM_TEXT, messages: [
    { role: 'user', content: [{ type: 'text', text: 'Hi.' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'One moment.' }, { type: 'tool_use', id: 'c1', name: 'context', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"success":true}' }, { type: 'text', text: 'Go on.' }, { type: 'text', text: 'STATE' }] },
  ], tools: [{ name, description, input_schema: inputSchema }] };
  const OPENAI = { model: 'm', stream: true, stream_options: { include_usage: true }, messages: [
    { role: 'system', content: SYSTEM_TEXT }, { role: 'user', content: 'Hi.' },
    { role: 'assistant', content: 'One moment.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'context', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"success":true}' }, { role: 'user', content: 'Go on.\n\nSTATE' },
  ], tools: [{ type: 'function', function: { name, description, parameters: inputSchema } }] };
  const GEMINI = { systemInstruction: { parts: [{ text: SYSTEM_TEXT }] }, contents: [
    { role: 'user', parts: [{ text: 'Hi.' }] },
    { role: 'model', parts: [{ text: 'One moment.' }, { functionCall: { id: 'c1', name: 'context', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'context', response: { success: true } } }, { text: 'Go on.' }, { text: 'STATE' }] },
  ], tools: [{ functionDeclarations: [{ name, description, parametersJsonSchema: inputSchema }] }] };

  it.each([
    ['openai', 'https://api.openai.com/v1', OPENAI], ['gemini', 'https://generativelanguage.googleapis.com', GEMINI],
    ['anthropic', 'https://claude.example.com', ANTHROPIC], ['anthropic', 'https://api.anthropic.com.example.com', ANTHROPIC],
  ] as const)('Z8 (guard): %s at %s: the body from before the marks, byte for byte', async (protocol, baseUrl, expected) => {
    const body = await sent({ protocol, baseUrl, model: 'm', key: 'k' }, { messages: HISTORY, editorState: 'STATE' });
    expect(body).toBe(JSON.stringify(expected));
    expect(body).not.toContain('cache_control');
  });

  it('Z10 (guard): the given messages are not changed', async () => {
    const messages = [user('Look.', [PNG, TXT]), ...HISTORY.slice(1, 2), { role: 'tool', id: 'c1', result: PICTURE } as ChatMessage], before = structuredClone(messages);
    await sent(anthropic, { messages, editorState: 'STATE' });
    expect(messages).toEqual(before);
    const built = structuredClone(ANTHROPIC.messages);
    markCache(built);
    expect(built).toEqual(ANTHROPIC.messages);
  });
});

/** An empty or given device counter. */
const store = (models: object) => { const storage = memoryStorage(); storage.setItem('cutframe:usage:v1', JSON.stringify({ models, requests: {}, exports: 0 })); vi.stubGlobal('localStorage', storage); };

describe('the device counter', () => {
  it('Z11: a counter from before opens; cached turns add their counts, and the line shows the total in', () => {
    store({ c1: { requests: 3, input: 1200, output: 300, lastTurn: 1500 } });
    expect(modelLine(readUsage().models.c1)).toBe('3 requests, 1,200 tokens in, 300 out');
    countTurn('c1', 100, 20, 2000, 300);
    expect(readUsage().models.c1).toEqual({ requests: 4, input: 1300, output: 320, lastTurn: 2420, cacheRead: 2000, cacheWrite: 300 });
    expect(modelLine(readUsage().models.c1)).toBe('4 requests, 3,600 tokens in, 320 out');
    countTurn('c1', 1, 2, 10);
    expect(readUsage().models.c1).toEqual({ requests: 5, input: 1301, output: 322, lastTurn: 13, cacheRead: 2010, cacheWrite: 300 });
  });

  it('Z11: a turn without cache counts writes both as 0 (lane A, 23 Dec 18:12)', () => {
    store({ c1: { requests: 3, input: 1200, output: 300, lastTurn: 1500 } });
    countTurn('c1', 100, 20);
    countTurn('c2', 5, 6);
    expect(readUsage().models).toEqual({ c1: { requests: 4, input: 1300, output: 320, lastTurn: 120, cacheRead: 0, cacheWrite: 0 }, c2: { requests: 1, input: 5, output: 6, lastTurn: 11, cacheRead: 0, cacheWrite: 0 } });
    expect(modelLine(readUsage().models.c1)).toBe('4 requests, 1,300 tokens in, 320 out');
  });
});

describe('the usage counts of a reply', () => {
  const START = { input_tokens: 100, cache_read_input_tokens: 2000, cache_creation_input_tokens: 300, output_tokens: 1 };
  const COUNTS = { input: 100, output: 20, cacheRead: 2000, cacheWrite: 300 };
  const begin = (usage?: object) => sse({ type: 'message_start', message: usage ? { usage } : {} }, { type: 'content_block_start', index: 0, content_block: { type: 'text' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'One clip.' } });
  const whole = (usage: object | undefined, last: object) => begin(usage) + sse({ type: 'content_block_stop', index: 0 }, { type: 'message_delta', delta: {}, usage: last }, { type: 'message_stop' });
  /** The usage events of one reply, also of one that ends early. */
  async function usages(reply: string) {
    const events: ChatEvent[] = [];
    try { for await (const event of streamProvider(anthropic, recorder([reply]).fetcher).stream({ messages: [user('Hi.')], tools: [TOOL] })) events.push(event); } catch { /* ended early */ }
    return events.filter(e => e.type === 'usage');
  }
  /** The usage of the last stored turn, read from the database under the panel's open conversation. */
  async function kept(db: ProjectStore, { controller }: Awaited<ReturnType<typeof panel>>) {
    const row = await db.row<ConversationRow>('settings', conversationKey('p1', controller.getState().conversationId!));
    return row?.conversation.turns.at(-1)?.usage;
  }
  /** One turn over a new counter: the stored usage, the same after a reload, and the device counter. */
  async function counted(reply: string) {
    store({});
    const db = setup(), p = await panel(db, [reply]);
    await p.send('How many clips?');
    const stored = await kept(db, p), again = await panel(db, []);
    expect(again.controller.getState().turns).toHaveLength(1);
    expect(await kept(db, again)).toEqual(stored);
    return { stored, device: readUsage().models.local, meter: p.controller.getState().meter?.used };
  }

  it.each([
    ['only the output', { output_tokens: 20 }], ['every count again', { ...START, output_tokens: 20 }],
    ['null for the cache counts', { output_tokens: 20, cache_read_input_tokens: null, cache_creation_input_tokens: null }],
  ])('Z9: the four counts reach the event, the stored turn and the device counter once; message_delta has %s', async (_name, last) => {
    expect(await usages(whole(START, last))).toEqual([{ type: 'usage', ...COUNTS, output: 0 }, { type: 'usage', ...COUNTS }]);
    const { stored, device } = await counted(whole(START, last));
    expect(stored).toEqual(COUNTS);
    expect(device).toEqual({ requests: 1, ...COUNTS, lastTurn: 2420 });
  });

  it.each([
    ['four counts, after a start without cache counts', { input_tokens: 5, output_tokens: 1 }, { ...START, output_tokens: 20 }, { input: 5, output: 0 }, COUNTS],
    ['another input, after a start with cache counts', START, { input_tokens: 150, output_tokens: 20 }, { ...COUNTS, output: 0 }, { ...COUNTS, input: 150 }],
  ])('Z9: the values of message_delta replace the start\'s and are not added; it has %s', async (_name, start, last, first, final) => {
    expect(await usages(whole(start, last))).toStrictEqual([{ type: 'usage', ...first }, { type: 'usage', ...final }]);
    const { stored, device } = await counted(whole(start, last));
    expect(stored).toEqual(final);
    expect(device).toEqual({ requests: 1, ...final, lastTurn: final.input + final.output + final.cacheRead + final.cacheWrite });
  });

  it.each([
    ['no cache counts', { input_tokens: 100, output_tokens: 1 }], ['null cache counts', { ...START, cache_read_input_tokens: null, cache_creation_input_tokens: null }],
  ])('Z9: a server that sends %s: the event and the stored turn get no new field, and the device counter gets 0', async (_name, usage) => {
    const events = await usages(whole(usage, { output_tokens: 20 }));
    // toStrictEqual: a field set to undefined is a new field too.
    expect(events).toStrictEqual([{ type: 'usage', input: 100, output: 0 }, { type: 'usage', input: 100, output: 20 }]);
    const { stored, device, meter } = await counted(whole(usage, { output_tokens: 20 }));
    expect(stored).toStrictEqual({ input: 100, output: 20 });
    expect(device).toEqual({ requests: 1, input: 100, output: 20, lastTurn: 120, cacheRead: 0, cacheWrite: 0 });
    expect(meter).toBe(120);
  });

  it('Z14 (row 17): a reply that ends or is stopped after message_start and one text has its input counts, with output 0, and is counted once', async () => {
    expect(await usages(begin(START))).toEqual([{ type: 'usage', ...COUNTS, output: 0 }]);
    for (const stop of ['interrupted', 'stopped']) {
      store({});
      const p = await panel(setup(), [stop === 'stopped' ? { held: begin(START) } : begin(START)]);
      expect(p.controller.send('How many clips?')).toBe(true);
      if (stop === 'stopped') {
        await vi.waitFor(() => expect(p.controller.getState().turns.at(-1)?.streaming).toBe('One clip.'));
        p.controller.stop();
      }
      await p.controller.settled();
      expect(p.controller.getState().turns.at(-1)?.stop).toBe(stop);
      expect(readUsage().models.local, stop).toEqual({ requests: 1, ...COUNTS, output: 0, lastTurn: 2400 });
    }
  });

  it('Z14 (guard): a message_start without usage gives no event, and message_delta still gives one', async () => {
    expect(await usages(begin())).toEqual([]);
    expect(await usages(whole(undefined, { output_tokens: 20 }))).toStrictEqual([{ type: 'usage', input: 0, output: 20 }]);
  });
});
