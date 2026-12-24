// SPDX-License-Identifier: AGPL-3.0-only
// T20 errors slice: provider failures, Retry, a dropped stream, the time limit of a tool call, `message` on failed results
// (ticket rows 22-25, 27). The turns run through sendTurn or the panel's controller over fake-indexeddb and createEditor; the
// provider is a scripted model, or streamProvider over a fetcher that answers from memory. No request leaves the process.
import 'fake-indexeddb/auto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { fileKey, withoutBytes, type ChatAttachment, type FileRow } from '../apps/web/src/chat/attachments';
import { createChatController, type ChatController, type ChatControllerDb, type ChatControllerDeps, type ChatState, type TurnView } from '../apps/web/src/chat/controller';
import { ChatProviderError, withTimeLimit, type FailureCode } from '../apps/web/src/chat/errors';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { addRow } from '../apps/web/src/chat/labels';
import { createQueue, runTurn, type ChatRow, type ToolExecutor } from '../apps/web/src/chat/loop';
import type { ChatMessage, ChatProvider } from '../apps/web/src/chat/provider';
import { sendTurn, type SendOptions } from '../apps/web/src/chat/session';
import { STATE_LEFT_OUT } from '../apps/web/src/chat/snapshot';
import { conversationKey, createChatStore, INTERRUPTED, type Conversation, type ConversationRow } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { snapshot } from '../apps/web/src/timeline/bus';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

// The helpers are copies of t20-store.test.ts's and t20-panel.test.ts's (a test file is never imported).
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHAT_MODEL = { connection: LOCAL, model: 'scripted' };
const WAIT = { timeout: 5000 };
const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });
const opened: ProjectStore[] = [], mounted: { controller: ChatController; stop: () => void }[] = [];
function setup(name: string = crypto.randomUUID()) {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(name, () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => useIds());
afterEach(async () => {
  vi.useRealTimers();
  for (const m of mounted.splice(0)) { m.controller.stop(); await m.controller.settled(); m.controller.unmount(); m.stop(); }
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
  resetIds();
});
const stored = async (db: ProjectStore, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey('p1', conversationId)))?.conversation;

/** One tab's chat, without the panel: `send` runs one stored turn. */
function chat(db: ProjectStore) {
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  let clock = 0, made = 0;
  const store = createChatStore(db, { now: () => ++clock, id: () => `id-${++made}` });
  const send = (conversation: Conversation, provider: ChatProvider, text: string, extra: Partial<SendOptions> = {}) =>
    sendTurn({ model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS, store, conversation, text, doc: () => editor.doc, ...extra });
  return { editor, executor, store, send };
}
const SUMMARY = 'The start was trimmed.';
/** The mounted panel's controller over `db` (or `over`, a wrapper of it) and one provider. `window` is the model's stored context
 *  window; `summaries` gets the input of each summary call. */
async function panel(provider: ChatProvider, db = setup(), over: ChatControllerDb = db, window?: number) {
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local', ...(window === undefined ? {} : { windows: { [JSON.stringify(['local', 'scripted'])]: window } }) });
  const summaries: string[] = [];
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const controller = createChatController({ projectId: 'p1', db: over, runtime: () => editor.runtime, executor, provider,
    summaryCall: async (_model, turn) => { summaries.push(turn.user); return { text: SUMMARY }; } });
  mounted.push({ controller, stop: () => executor.watcher.stop() });
  await controller.mount();
  const turns = () => controller.getState().turns;
  const row = () => stored(db, controller.getState().conversationId ?? '');
  /** Sends and waits until the turn's last write has settled. */
  const send = async (text: string) => { expect(controller.send(text)).toBe(true); await controller.settled(); };
  return { db, controller, turns, row, send, summaries };
}

// ---- a server ----
const OPENAI: Target = { protocol: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'gpt-x', key: 'sk-local-1' };
const GEMINI: Target = { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'gk-1' };
const sse = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: object, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const callChunk = (id: string, name: string, input: unknown) => chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(input) } }] });
const answer = (text: string) => ({ sse: sse(chunk({ content: text }, 'stop'), '[DONE]') });
const asks = (id: string, name: string, input: unknown) => ({ sse: sse(callChunk(id, name, input), chunk({}, 'tool_calls'), '[DONE]') });
const DOWN = 'down';
/** `cut`: the text, then a read error. */
type Reply = { sse: string } | { cut: string } | { status: number; json: unknown } | typeof DOWN;
function server(target: Target, ...replies: Reply[]) {
  const requests: any[] = [];
  let next = 0;
  const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    const reply = replies[next++];
    if (reply === undefined || reply === DOWN) throw new TypeError('Failed to fetch');
    if ('json' in reply) return new Response(JSON.stringify(reply.json), { status: reply.status });
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode('cut' in reply ? reply.cut : reply.sse)); }
        else if ('cut' in reply) controller.error(new TypeError('network error'));
        else controller.close();
      },
    }));
  }) as unknown as typeof fetch;
  return { provider: streamProvider(target, fetcher), requests };
}
/** A scripted step that fails the reply as the provider would. */
const fail = (code: FailureCode): Step => () => { throw new ChatProviderError(code, 'https://api.example.com answered 503'); };
/** One loop turn with no store; its result. */
const plainTurn = (provider: ChatProvider, executor: ToolExecutor = { execute: async () => ({ success: true }) }) => runTurn({
  model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS, conversationId: 'c1', turnId: 't1', messages: [{ role: 'user', text: 'Hi.' }] });
/** The messages of an OpenAI request without the system text, which is the first one, and the editor state, which ends the last text (row 12). */
const withoutState = (messages: any[]) => messages.slice(1).map(m => typeof m.content === 'string' ? { ...m, content: m.content.split('\n\nEditor state at this moment')[0] }
  : Array.isArray(m.content) ? { ...m, content: m.content.filter((part: { text?: string }) => !part.text?.startsWith('Editor state at this moment')) } : m);
const errorRow = (rows: ChatRow[] = []) => rows.flatMap(r => r.kind === 'error' ? [r] : []).at(-1);
const tools = (messages: ChatMessage[]) => messages.flatMap(m => m.role === 'tool' ? [m.result] : []);

describe('provider failures (row 25)', () => {
  it('E1: each kind of failure ends the turn with its own code, text and Retry', async () => {
    const cases: [string, Target, Reply, FailureCode, boolean][] = [
      ['401', OPENAI, { status: 401, json: { error: { message: 'Incorrect API key.' } } }, 'PROVIDER_AUTH', true],
      ['429', OPENAI, { status: 429, json: { error: { message: 'Slow down.' } } }, 'PROVIDER_RATE_LIMIT', true],
      ['overflow', OPENAI, { status: 400, json: { error: { message: 'Too many.', code: 'context_length_exceeded' } } }, 'PROVIDER_CONTEXT_TOO_LONG', false],
      ['refusal', OPENAI, { sse: sse(chunk({}, 'content_filter'), '[DONE]') }, 'PROVIDER_REFUSED', false],
      ['malformed call', GEMINI, { sse: sse({ candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] }) }, 'PROVIDER_BAD_TOOL_CALL', true],
      ['503', OPENAI, { status: 503, json: { error: { message: 'Overloaded.' } } }, 'PROVIDER_SERVER_ERROR', true],
      ['unreachable', OPENAI, DOWN, 'PROVIDER_UNREACHABLE', true],
      ['the rest', OPENAI, { status: 404, json: { error: { message: 'No such model.' } } }, 'PROVIDER_ERROR', false],
      // The same kinds in another shape.
      ['403', OPENAI, { status: 403, json: {} }, 'PROVIDER_AUTH', true],
      ['a Gemini key error is a 400', GEMINI, { status: 400, json: { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } } }, 'PROVIDER_AUTH', true],
      ['overflow in words', OPENAI, { status: 400, json: { error: { message: 'prompt is too long: 210000 tokens > 200000 maximum' } } }, 'PROVIDER_CONTEXT_TOO_LONG', false],
      ['413', OPENAI, { status: 413, json: {} }, 'PROVIDER_CONTEXT_TOO_LONG', false],
    ];
    const sentences: string[] = [];
    for (const [name, target, reply, code, retry] of cases) {
      const result = await plainTurn(server(target, reply).provider), row = errorRow(result.rows);
      expect(row, name).toMatchObject({ kind: 'error', code, retry });
      expect(result.stop, name).toBe('error');
      if (typeof reply === 'object' && 'json' in reply) { const line = (reply.json as { error?: { message: string } }).error?.message; if (line) expect(row!.text, name).toContain(line); }
      sentences.push(row!.text.split('http')[0]);
    }
    expect(new Set(sentences.slice(0, 8)).size).toBe(8);
  });

  // The first message has overflow words too: the code goes first.
  it.each<[string, string, FailureCode]>([
    ['content_filter', 'The prompt was filtered. Change the text in the context window.', 'PROVIDER_REFUSED'], ['invalid_prompt', 'Invalid prompt.', 'PROVIDER_ERROR'],
  ])('E30: an HTTP 400 with the code %s', async (code, message, want) => {
    const { rows } = await plainTurn(server(OPENAI, { status: 400, json: { error: { message, code, status: 400 } } }).provider);
    expect(errorRow(rows)).toMatchObject({ code: want, text: expect.stringContaining(message) });
  });

  it('E2: no key and no full URL in a text, also when the key lies across the 200th character', async () => {
    const key = 'sk-proj-abcdefghijklmnop', target = { ...OPENAI, key };
    const line = `Bad request to https://proxy.example.com/v1/chat?key=${key}&user=7 for Bearer ${key}. `;
    const messages = [line, `${'x'.repeat(190)}${key}`, `${'x'.repeat(170)} https://proxy.example.com/v1/secret/path`];
    for (const message of messages) {
      const { rows } = await plainTurn(server(target, { status: 400, json: { error: { message } } }).provider);
      const text = JSON.stringify(rows);
      expect(text).not.toContain('sk-proj');
      expect(text).not.toContain('/v1');
      expect(errorRow(rows)?.code).toBe('PROVIDER_ERROR');
    }
  });

  it('E17: a refused turn stays on screen and in the store, but the next request leaves it out, one with a finished call too; the text says so', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const refused: Reply = { sse: sse(chunk({ content: 'I' }), chunk({}, 'content_filter'), '[DONE]') };
    const s = server(OPENAI, answer('Hello.'), refused, asks('c1', 'context', {}), refused, answer('Fine.'));
    await c.send(conversation, s.provider, 'Hi.');
    const first = await c.send(conversation, s.provider, 'Bad one.');
    const second = await c.send(conversation, s.provider, 'Bad two.');
    const last = await c.send(conversation, s.provider, 'A good one.');
    expect(errorRow(first.rows)).toMatchObject({ code: 'PROVIDER_REFUSED', text: expect.stringContaining('This message and its reply are left out of the next requests.') });
    expect(errorRow(second.rows)?.code).toBe('PROVIDER_REFUSED');
    expect(tools(second.messages)).toHaveLength(1);
    expect(s.requests[4].messages.slice(1)).toEqual([{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Hello.' }, { role: 'user', content: 'A good one.' }]);
    expect(last.stop).toBe('done');
    expect((await stored(db, conversation.id))?.turns.map(t => [t.user, t.rows.length])).toEqual([['Hi.', 1], ['Bad one.', 2], ['Bad two.', 3], ['A good one.', 1]]);
  });
});

describe('a refused request is tried again by its status (row 31)', () => {
  const picture = (id: string): ChatAttachment => ({ id, name: `${id}.png`, type: 'image/png', size: 3, data: 'QUJD' });
  const EARLIER: ChatMessage[] = [{ role: 'user', text: 'Old.', attachments: [picture('old')] }, { role: 'assistant', text: 'Seen.', calls: [] }, { role: 'user', text: 'New.' }];
  /** One loop turn with an editor state and an earlier file. */
  async function refusedTurn(target: Target, ...replies: Reply[]) {
    const s = server(target, ...replies);
    const { rows } = await runTurn({ model: CHAT_MODEL, provider: s.provider, executor: { execute: async () => ({ success: true }) }, tools: CHAT_TOOLS, conversationId: 'c1', turnId: 't1', messages: EARLIER, editorState: async () => 'STATE' });
    return { rows, sent: s.requests.map(r => ['STATE', 'QUJD'].filter(part => JSON.stringify(r).includes(part))) };
  }
  it('E21: a 413 goes out again without the state, a refused content without the earlier files; the last refusal is an error row', async () => {
    const tooLarge: Reply = { status: 413, json: { error: { message: 'Too large.' } } }, refused: Reply = { status: 400, json: { error: { message: 'No pictures.' } } };
    expect(await refusedTurn(OPENAI, tooLarge, answer('Fine.'))).toEqual({ sent: [['STATE', 'QUJD'], ['QUJD']], rows: [{ kind: 'event', text: STATE_LEFT_OUT }, { kind: 'text', text: 'Fine.' }] });
    expect(await refusedTurn(OPENAI, refused, answer('Fine.'))).toEqual({
      sent: [['STATE', 'QUJD'], ['STATE']], rows: [{ kind: 'event', text: 'Earlier attachments were left out: the provider refused the request.' }, { kind: 'text', text: 'Fine.' }] });
    expect(await refusedTurn(OPENAI, refused, refused)).toEqual({
      sent: [['STATE', 'QUJD'], ['STATE']], rows: [{ kind: 'error', code: 'PROVIDER_ERROR', retry: false, text: 'The provider could not answer. http://localhost:1234 answered 400: No pictures.' }] });
    expect(await refusedTurn(OPENAI, tooLarge, tooLarge, tooLarge, tooLarge)).toEqual({
      sent: [['STATE', 'QUJD'], ['QUJD'], ['STATE'], []], rows: [{ kind: 'error', code: 'PROVIDER_CONTEXT_TOO_LONG', retry: false, text: 'This chat is too long for the model. Start a new chat. http://localhost:1234 answered 413: Too large.' }] });
  });
  it.each<[string, Target, Reply, string]>([
    ['no connection', OPENAI, DOWN, 'PROVIDER_UNREACHABLE'],
    ['an error object that says 413', GEMINI, { sse: sse({ error: { code: 413, message: 'Too large.' } }) }, 'PROVIDER_CONTEXT_TOO_LONG'],
    ['an error object that says 400', GEMINI, { sse: sse({ error: { code: 400, message: 'No pictures.' } }) }, 'PROVIDER_ERROR'],
    ['a blocked prompt', GEMINI, { sse: sse({ promptFeedback: { blockReason: 'SAFETY' } }) }, 'PROVIDER_REFUSED'],
    ['a reply with nothing in it', OPENAI, { sse: '' }, INTERRUPTED],
  ])('E22: a failure without a status starts no second try: %s', async (_name, target, reply, want) => {
    const { rows, sent } = await refusedTurn(target, reply, reply);
    expect(sent).toHaveLength(1);
    expect(rows.map(r => r.kind === 'error' ? r.code : r.kind === 'event' ? r.text : r.kind)).toEqual([want]);
  });
});

it('E23 (row 25): a reply cut while it had only thinking leaves no empty message in the store or in the next request', async () => {
  const db = setup(), c = chat(db), conversation = c.store.create('p1');
  const s = server(OPENAI, { sse: sse(chunk({ reasoning_content: 'Hm' }), chunk({}, 'length'), '[DONE]') }, answer('Fine.'));
  await c.send(conversation, s.provider, 'Plan it.');
  const turn = (await stored(db, conversation.id))?.turns[0];
  expect(turn?.rows.map(r => r.kind === 'error' ? r.code : r.kind)).toEqual(['PROVIDER_REPLY_CUT']);
  expect(turn?.messages).toEqual([{ role: 'user', text: 'Plan it.' }]);
  await c.send(conversation, s.provider, 'Shorter.');
  expect(s.requests[1].messages.slice(1)).toEqual([{ role: 'user', content: 'Plan it.\n\nShorter.' }]);
});

/** The panel over a wrapped database: after arm(), the next conversation write throws once. */
function failingNext(db: ProjectStore) {
  let armed = false;
  const over: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key), rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as Partial<ConversationRow>).conversation) { armed = false; throw new Error('disk full'); }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key), projectAssets: (id: string) => db.projectAssets(id), library: () => db.library(),
  };
  return { over, arm: () => { armed = true; } };
}

describe('provider unreachable, and Retry (row 22)', () => {
  it('E3: the message stays with an error row that offers Retry, in the store and after a reload', async () => {
    const p = await panel(server(OPENAI, DOWN).provider);
    await p.send('Trim the start.');
    const [turn] = p.turns();
    expect(turn.rows).toEqual([{ kind: 'error', code: 'PROVIDER_UNREACHABLE', retry: true, text: expect.stringContaining('http://localhost:1234') }]);
    expect(turn).toMatchObject({ user: 'Trim the start.', stop: 'error', canRetry: true });
    expect((await p.row())?.turns.at(-1)).toMatchObject({ user: 'Trim the start.', stop: 'error', rows: turn.rows });
    const again = await panel(new ScriptedProvider([]), setup(p.db.name));
    expect(again.turns().map(t => [t.user, t.rows, t.canRetry])).toEqual([['Trim the start.', turn.rows, true]]);
  });

  it('E4: Retry sends the text again in place of the turn: one user message on screen, in the store and in the request', async () => {
    const s = server(OPENAI, answer('Hello.'), DOWN, answer('Trimmed.')), p = await panel(s.provider);
    await p.send('Hi.');
    await p.send('Trim the start.');
    const old = p.turns()[1].id, bubbles: number[] = [];
    p.controller.subscribe(() => { const state = p.controller.getState(); bubbles.push([...state.turns.map(t => t.user), state.pending].filter(u => u === 'Trim the start.').length); });
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(p.turns().map(t => [t.user, t.stop, t.rows])).toEqual([['Hi.', 'done', [{ kind: 'text', text: 'Hello.' }]], ['Trim the start.', 'done', [{ kind: 'text', text: 'Trimmed.' }]]]);
    expect(new Set(bubbles)).toEqual(new Set([1]));
    expect((await p.row())?.turns.map(t => t.user)).toEqual(['Hi.', 'Trim the start.']);
    expect(withoutState(s.requests[2].messages)).toEqual([{ role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Hello.' }, { role: 'user', content: 'Trim the start.' }]);
  });

  it('E5: Retry keeps a message that was not sent during the turn; when its first write fails, the old turn stays and can be tried again', async () => {
    const db = setup(), wrapped = failingNext(db);
    const provider = new ScriptedProvider([[say('Work'), () => { p.controller.send('Also the end.'); }, fail('PROVIDER_SERVER_ERROR')], [say('Trimmed.'), stop('end')]]);
    const p = await panel(provider, db, wrapped.over);
    await p.send('Trim the start.');
    const before = await p.row(), old = p.turns()[0].id;
    expect(p.turns()[0].canRetry).toBe(true);
    expect(before?.notSent.map(n => n.text)).toEqual(['Also the end.']);
    wrapped.arm();
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(await p.row()).toEqual(before);
    expect(p.controller.getState()).toMatchObject({ sendError: expect.any(String), returnedText: null, turns: [{ id: old, canRetry: true }], notSent: [{ text: 'Also the end.' }] });
    expect(provider.requests).toHaveLength(1);
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    const after = await p.row();
    expect(after?.turns.map(t => [t.user, t.stop])).toEqual([['Trim the start.', 'done']]);
    expect(after?.notSent).toEqual(before?.notSent);
  });

  it('E6: no Retry while a turn runs, on an older turn, after a finished call, or for a failure that would come again', async () => {
    const during: unknown[] = [];
    const p = await panel(new ScriptedProvider([
      [fail('PROVIDER_SERVER_ERROR')],
      [() => { const [t] = p.turns(); during.push(t.canRetry, p.controller.retry(t.id)); }, ...toolCall('c1', 'context', {}), stop('tool_calls')], [fail('PROVIDER_SERVER_ERROR')],
      [fail('PROVIDER_CONTEXT_TOO_LONG')],
    ]));
    await p.send('One.');
    expect(p.turns().map(t => t.canRetry)).toEqual([true]);
    await p.send('Two.');
    expect(during).toEqual([false, false]);
    expect(errorRow(p.turns()[1].rows)).toMatchObject({ code: 'PROVIDER_SERVER_ERROR', retry: false });
    expect(p.turns().map(t => [t.canRetry, p.controller.retry(t.id)])).toEqual([[false, false], [false, false]]);
    await p.send('Three.');
    expect(p.turns().map(t => [t.canRetry, p.controller.retry(t.id)])).toEqual([[false, false], [false, false], [false, false]]);
  });

  const FILES: ChatAttachment[] = [{ id: 'f1', name: 'one.png', type: 'image/png', size: 3, data: 'QUJD' }, { id: 'f2', name: 'two.png', type: 'image/png', size: 3, data: 'REVG' }];
  const picture = (data: string) => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } });
  const WITH_FILES = [{ role: 'user', content: [picture('QUJD'), picture('REVG'), { type: 'text', text: 'Look.' }] }];
  const fileRows = (db: ProjectStore) => db.rowsIn<FileRow>('settings', 'chatfile:', 'chatfile:\uFFFF');
  it('E19 (row 31): Retry sends the turn\'s files again, with their bytes; the new turn has them, the store finds each one, and no file row is left without a turn', async () => {
    const s = server(OPENAI, DOWN, answer('Two pictures.')), p = await panel(s.provider);
    expect(p.controller.send('Look.', FILES)).toBe(true);
    await p.controller.settled();
    expect(withoutState(s.requests[0].messages)).toEqual(WITH_FILES);
    expect(p.controller.retry(p.turns()[0].id)).toBe(true);
    await p.controller.settled();
    expect(withoutState(s.requests[1].messages)).toEqual(WITH_FILES);
    expect(p.turns().map(t => [t.user, t.attachments, t.stop])).toEqual([['Look.', ['one.png', 'two.png'], 'done']]);
    const row = await p.row(), store = createChatStore(p.db);
    expect(row?.turns.map(t => [t.attachments, t.messages[0]])).toEqual([[FILES.map(withoutBytes), { role: 'user', text: 'Look.', attachments: FILES.map(withoutBytes) }]]);
    for (const file of FILES) expect(await store.file('p1', row!.id, file.id)).toEqual(file);
    expect((await fileRows(p.db)).map(f => f.id)).toEqual(FILES.map(f => fileKey('p1', row!.id, f.id)));
  });

  it('E20 (row 31): when the first write of a Retry fails, the old turn keeps its files, and the next Retry sends them', async () => {
    const db = setup(), wrapped = failingNext(db), s = server(OPENAI, DOWN, answer('Two pictures.')), p = await panel(s.provider, db, wrapped.over);
    expect(p.controller.send('Look.', FILES)).toBe(true);
    await p.controller.settled();
    const before = await fileRows(db), old = p.turns()[0].id;
    expect(before.map(f => f.file)).toEqual(FILES);
    wrapped.arm();
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(p.controller.getState()).toMatchObject({ sendError: expect.any(String), returnedText: null, turns: [{ id: old, attachments: ['one.png', 'two.png'], canRetry: true }] });
    expect(await fileRows(db)).toEqual(before);
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(withoutState(s.requests[1].messages)).toEqual(WITH_FILES);
    expect(await fileRows(db)).toEqual(before);
  });

  // Slice 3b's fit check and summary (rows 30, 41), with a window of 1,000 tokens: 80 % is 800.
  const usage = (input: number, output: number): Step => ({ type: 'usage', input, output });
  const TWO = (second: Step) => [[say('Trimmed.'), usage(100, 20), stop('end')], [say('Added a title.'), second, stop('end')]];
  const SUMMARISED = [{ role: 'user', text: `Summary of the earlier conversation:\n${SUMMARY}\n\nAdd a title.` }, { role: 'assistant', text: 'Added a title.', calls: [] }, { role: 'user', text: 'Now add music.' }];
  it('E24 (rows 22, 30, 41): a Retry passes the fit check and the summary like a send; the turn it replaces is not in the summary, and the request holds the text once', async () => {
    const provider = new ScriptedProvider([...TWO(usage(850, 50)), [fail('PROVIDER_SERVER_ERROR')], [say('Added music.'), stop('end')]]), p = await panel(provider);
    for (const text of ['Trim the start.', 'Add a title.', 'Now add music.']) await p.send(text);
    const old = p.turns()[2].id;
    await p.controller.setWindow(5);
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(p.controller.getState()).toMatchObject({ sendError: expect.stringMatching(/^This message is too long/), returnedText: null, turns: [{}, {}, { id: old, canRetry: true }] });
    await p.controller.setWindow(1000);
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(p.summaries).toEqual(['User: Trim the start.\nAssistant: Trimmed.']);
    expect(provider.requests).toHaveLength(4);
    expect(provider.requests[3].messages).toEqual(SUMMARISED);
    const row = await p.row();
    expect(row?.turns.map(t => [t.user, t.stop])).toEqual([['Trim the start.', 'done'], ['Add a title.', 'done'], ['Now add music.', 'done']]);
    expect(row?.compacted).toEqual({ text: SUMMARY, throughTurnId: row!.turns[0].id, atTurnId: row!.turns[2].id });
  });

  it.each<[string, Step[], string]>([
    ['its usage', [usage(850, 50), fail('PROVIDER_BAD_TOOL_CALL')], 'Go.'], ['its text', [fail('PROVIDER_SERVER_ERROR')], 'x'.repeat(1200)],
  ])('E25 (rows 22, 41): the turn that a Retry replaces does not count in the size: %s', async (_name, failing, text) => {
    const p = await panel(new ScriptedProvider([...TWO(usage(300, 20)), failing, [say('Done.'), stop('end')]]), undefined, undefined, 1000);
    for (const sent of ['Trim the start.', 'Add a title.', text]) await p.send(sent);
    expect(p.controller.retry(p.turns()[2].id)).toBe(true);
    await p.controller.settled();
    expect(p.summaries).toEqual([]);
    expect(p.turns().map(t => [t.user, t.stop])).toEqual([['Trim the start.', 'done'], ['Add a title.', 'done'], [text, 'done']]);
  });

  it('E26 (rows 22, 41): when the reply after a summary fails, a Retry makes no second summary, and the new turn takes the mark over; a failed write changes nothing', async () => {
    const db = setup(), wrapped = failingNext(db);
    const provider = new ScriptedProvider([...TWO(usage(850, 50)), [fail('PROVIDER_RATE_LIMIT')], [say('Added music.'), usage(200, 10), stop('end')], [say('Louder.'), stop('end')]]);
    const p = await panel(provider, db, wrapped.over, 1000), marked = () => p.turns().map(t => t.summarised);
    for (const text of ['Trim the start.', 'Add a title.', 'Now add music.']) await p.send(text);
    expect(p.summaries).toHaveLength(1);
    const before = await p.row(), old = p.turns()[2].id;
    expect(before?.compacted?.atTurnId).toBe(old);
    wrapped.arm();
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(await p.row()).toEqual(before);
    expect(marked()).toEqual([false, false, true]);
    expect(p.controller.retry(old)).toBe(true);
    await p.controller.settled();
    expect(p.summaries).toHaveLength(1);
    expect(provider.requests[3].messages).toEqual(SUMMARISED);
    expect(marked()).toEqual([false, false, true]);
    await p.send('Make it louder.');
    expect(marked()).toEqual([false, false, true, false]);
    expect(p.turns().map(t => t.id)).not.toContain(old);
    const row = await p.row();
    expect(row?.compacted).toEqual({ text: SUMMARY, throughTurnId: row!.turns[0].id, atTurnId: row!.turns[2].id });
  });

  it('E28 (rows 25, 41): a refused turn is not the newest turn of a summary: the turn before it goes out word for word, and only the one before that is summarised', async () => {
    const provider = new ScriptedProvider([...TWO(usage(700, 50)), [fail('PROVIDER_REFUSED')], [say('Added music.'), stop('end')]]), p = await panel(provider, undefined, undefined, 1000);
    const long = 'Now add music. '.repeat(16);
    for (const text of ['Trim the start.', 'Add a title.', 'Bad one.', long]) await p.send(text);
    expect(p.summaries).toEqual(['User: Trim the start.\nAssistant: Trimmed.']);
    expect(provider.requests[3].messages).toEqual([...SUMMARISED.slice(0, 2), { role: 'user', text: long }]);
    expect((await p.row())?.turns.map(t => t.user)).toEqual(['Trim the start.', 'Add a title.', 'Bad one.', long]);
  });

  it('E29 (rows 25, 41): a refused turn\'s usage counts neither in the meter nor in the size', async () => {
    const provider = new ScriptedProvider([...TWO(usage(300, 20)), [usage(850, 50), fail('PROVIDER_REFUSED')], [say('Added music.'), stop('end')]]), p = await panel(provider, undefined, undefined, 1000);
    for (const text of ['Trim the start.', 'Add a title.', 'Bad one.']) await p.send(text);
    expect(p.controller.getState().meter).toEqual({ used: 320, window: 1000, percent: 32 });
    await p.send('Now add music.');
    expect(p.summaries).toEqual([]);
    expect(p.turns().at(-1)?.stop).toBe('done');
  });

  it('E7: a conversation stored before this slice, with an `Error:` event row, opens unchanged; its next failure is an error row', async () => {
    const db = setup(), rows: ChatRow[] = [{ kind: 'text', text: 'Work' }, { kind: 'event', text: 'Error: Could not reach http://localhost:1234.' }];
    const conversation: Conversation = { id: 'old', projectId: 'p1', createdAt: 1, updatedAt: 1, notSent: [], turns: [{ id: 't1', at: 1, user: 'Hi.', messages: [{ role: 'user', text: 'Hi.' }], rows, todo: { tasks: [] }, stop: 'error' }] };
    await db.putRow<ConversationRow>('settings', { id: conversationKey('p1', 'old'), conversation });
    const p = await panel(server(OPENAI, DOWN).provider, db);
    expect(p.turns().map(t => [t.user, t.rows, t.stop, t.canRetry])).toEqual([['Hi.', rows, 'error', false]]);
    expect((await p.row())).toEqual(conversation);
    await p.send('Again.');
    expect(p.turns()[1].rows.map(r => r.kind)).toEqual(['error']);
    expect(p.turns()[0].rows).toEqual(rows);
  });
});

describe('a dropped stream (row 23)', () => {
  const HALF = sse(chunk({ content: 'Now I will tr' }), callChunk('c2', 'deleteItems', { itemIds: ['v1'] }));
  it('E8: the turn ends interrupted with its row; the finished call and the text so far are kept in the rows, the messages and the store', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const result = await c.send(conversation, server(OPENAI, asks('c1', 'context', {}), { cut: HALF }).provider, 'Delete it.');
    expect(result.stop).toBe('interrupted');
    expect(result.rows).toEqual([expect.objectContaining({ kind: 'tool', callId: 'c1', status: 'done' }), { kind: 'text', text: 'Now I will tr' }, { kind: 'event', text: 'Response interrupted' }]);
    expect(result.messages).toEqual([
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: expect.objectContaining({ success: true }) },
      { role: 'assistant', text: 'Now I will tr', calls: [] },
    ]);
    expect(c.editor.doc.items.map(i => i.id)).toEqual(['v1']);
    const turn = (await stored(db, conversation.id))?.turns.at(-1);
    expect(turn).toMatchObject({ stop: 'interrupted', rows: result.rows, messages: [{ role: 'user', text: 'Delete it.' }, ...result.messages] });
    // Opening it again adds no second row.
    expect((await c.store.load('p1', conversation.id))?.turns.at(-1)?.rows.filter(r => r.kind === 'event' && r.text === INTERRUPTED)).toHaveLength(1);
  });

  it('E9: the request after a drop is valid: every call in it has its result, no message is empty, and the text so far is in it', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const s = server(OPENAI, asks('c1', 'context', {}), { cut: HALF }, { cut: sse(callChunk('c3', 'context', {})) }, answer('Done.'));
    await c.send(conversation, s.provider, 'Delete it.');
    await c.send(conversation, s.provider, 'Go on.');
    await c.send(conversation, s.provider, 'And now?');
    const messages: any[] = s.requests[3].messages.slice(1);
    expect(messages.map(m => [m.role, m.role === 'tool' ? m.tool_call_id : m.content])).toEqual([
      ['user', 'Delete it.'], ['assistant', null], ['tool', 'c1'], ['assistant', 'Now I will tr'], ['user', 'Go on.\n\nAnd now?']]);
    expect(messages.flatMap(m => m.tool_calls ?? []).map((call: { id: string }) => call.id)).toEqual(['c1']);
    expect(conversation.turns.map(t => t.stop)).toEqual(['interrupted', 'interrupted', 'done']);
  });

  it('E10 (notes l.124): the text so far is kept after a Stop too, in the row, the messages and the store', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), abort = new AbortController();
    const result = await c.send(conversation, new ScriptedProvider([[say('Work'), say('ing on'), () => abort.abort(), stop('end')]]), 'Trim it.', { signal: abort.signal });
    expect(result.rows).toEqual([{ kind: 'text', text: 'Working on' }, { kind: 'event', text: 'Response stopped by user' }]);
    expect(result.stop).toBe('stopped');
    expect((await stored(db, conversation.id))?.turns[0].messages).toEqual([{ role: 'user', text: 'Trim it.' }, { role: 'assistant', text: 'Working on', calls: [] }]);
  });
});

const callOf = (toolName: string, n = 1): Call => ({ type: 'call', callId: `c${n}`, executionKey: `chat:t1:c${n}`, toolName, input: {}, session: 'chat:c1' });
const never = () => new Promise<ToolResult>(() => {});
/** The code of a call's result once `ms` of the fake clock have passed; undefined while it still runs. */
async function after(ms: number, running: Promise<ToolResult>) {
  let result: ToolResult | undefined;
  void running.then(r => { result = r; });
  await vi.advanceTimersByTimeAsync(ms);
  return result?.code ?? result?.success;
}

describe('the time limit of a tool call (row 24)', () => {
  it('E11: the default is 55,000 ms: still running at 54,999, timed out at 55,000; a call that finishes leaves no timer', async () => {
    vi.useFakeTimers();
    const limited = withTimeLimit({ execute: never }, { doc: world }), running = limited.execute(callOf('addText'));
    expect(await after(54_999, running)).toBeUndefined();
    expect(await after(1, running)).toBe('TOOL_TIMEOUT');
    expect(vi.getTimerCount()).toBe(0);
    let finish!: (result: ToolResult) => void;
    const quick = withTimeLimit({ execute: () => new Promise(resolve => { finish = resolve; }) }, { doc: world }).execute(callOf('addText'));
    expect(vi.getTimerCount()).toBe(1);
    finish({ success: true });
    expect(await quick).toEqual({ success: true });
    expect(vi.getTimerCount()).toBe(0);
    const failing = withTimeLimit({ execute: () => Promise.reject(new Error('gone')) }, { doc: world });
    await expect(failing.execute(callOf('addText'))).rejects.toThrow('gone');
    expect(vi.getTimerCount()).toBe(0);
  });

  /** An executor whose call adds a track and an item at once, and gives its result `late` ms later, after one more edit. */
  const slow = (editor: ReturnType<typeof createEditor>, late: number) => {
    let ended!: () => void;
    const end = new Promise<void>(resolve => { ended = resolve; });
    const executor: ToolExecutor = { async execute() {
      editor.call('manageTrack', { action: 'create', kind: 'video' });
      editor.call('cloneItem', { itemId: 'v1', trackId: editor.doc.tracks.find(t => t.id !== 'V1')!.id });
      await new Promise(resolve => setTimeout(resolve, late));
      editor.call('manageMarkers', { actions: [{ action: 'add', time: 1, label: 'Late' }] });
      ended();
      return { success: true, late: 'the late result' };
    } };
    return { executor, end };
  };
  it('E12: the model gets a time-out result that names what was added while the call ran, never as the call\'s own work; nothing is rolled back', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), s = slow(c.editor, 400);
    const provider = new ScriptedProvider([[...toolCall('c1', 'addText', { textContent: 'Hi', duration: 2 }), stop('tool_calls')], [say('It timed out.'), stop('end')]]);
    const result = await c.send(conversation, provider, 'Add a title.', { executor: s.executor, toolTimeoutMs: 60 });
    expect(tools(result.messages).map(r => r.code)).toEqual(['TOOL_TIMEOUT']);
    const item = c.editor.doc.items.find(i => i.id !== 'v1')!.id, track = c.editor.doc.tracks.find(t => t.id !== 'V1')!.id;
    expect(tools(provider.requests[1].messages)).toEqual([{
      success: false, code: 'TOOL_TIMEOUT', error: 'addText gave no result within 0.06 s.', operationMayHaveRun: true, added: { items: [item], tracks: [track] },
      message: `addText gave no result within 0.06 s. It may still finish later. Added while the call ran, which may include the user's own additions: items ${item}; tracks ${track}. Nothing was rolled back. Read the timeline with context before you try again.`,
    }]);
    expect(result.stop).toBe('done');
    expect(c.editor.doc.items).toHaveLength(2);
    expect(c.editor.doc.tracks).toHaveLength(2);
    await s.end;
  });

  it('E14: the late end of a timed-out call changes no message and no row; its edit stays', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), s = slow(c.editor, 400);
    const provider = new ScriptedProvider([[...toolCall('c1', 'addText', { textContent: 'Hi', duration: 2 }), stop('tool_calls')], [say('It timed out.'), stop('end')]]);
    const result = await c.send(conversation, provider, 'Add a title.', { executor: s.executor, toolTimeoutMs: 60 }), before = structuredClone(result);
    const saved = await stored(db, conversation.id);
    expect(tools(result.messages).map(r => r.code)).toEqual(['TOOL_TIMEOUT']);
    expect(c.editor.doc.markers).toHaveLength(0);
    await s.end;
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(c.editor.doc.markers).toHaveLength(1);
    expect(result).toEqual(before);
    expect(await stored(db, conversation.id)).toEqual(saved);
    expect(JSON.stringify(saved)).not.toContain('the late result');
  });

  it('E13: after two time-outs of a tool the third call is not run and the model is told to stop and say what it tried; a finished call starts the count again; other tools still run', async () => {
    vi.useFakeTimers();
    let answers: (ToolResult | null)[] = [];
    const ran: string[] = [];
    const executor: ToolExecutor = { execute: call => { ran.push(call.toolName); const next = answers.shift(); return next ? Promise.resolve(next) : never(); } };
    const limited = withTimeLimit(executor, { doc: world });
    expect(await after(55_000, limited.execute(callOf('addText', 1)))).toBe('TOOL_TIMEOUT');
    expect(await after(55_000, limited.execute(callOf('addText', 2)))).toBe('TOOL_TIMEOUT');
    const third = await limited.execute(callOf('addText', 3));
    expect(third).toMatchObject({ success: false, code: 'TOOL_ATTEMPTS_EXHAUSTED', message: expect.stringMatching(/Stop trying this\. Tell the user what you tried and what was left/) });
    expect(ran).toEqual(['addText', 'addText']);
    answers = [{ success: true }];
    expect((await limited.execute(callOf('moveItem', 4))).success).toBe(true);
    // One time-out, a finished call (a failed one counts as finished), then two more time-outs before the refusal.
    const other = withTimeLimit(executor, { doc: world });
    answers = [null, { success: false, code: 'NO_SPACE' }, null, null];
    const codes = [];
    for (let n = 5; n < 10; n++) codes.push(await after(55_000, other.execute(callOf('addText', n))));
    expect(codes).toEqual(['TOOL_TIMEOUT', 'NO_SPACE', 'TOOL_TIMEOUT', 'TOOL_TIMEOUT', 'TOOL_ATTEMPTS_EXHAUSTED']);
  });

  it('E15: the mask, import and download tools have no limit; any other tool has', async () => {
    vi.useFakeTimers();
    const limited = withTimeLimit({ execute: () => new Promise(resolve => setTimeout(() => resolve({ success: true }), 600_000)) }, { doc: world });
    expect(await after(600_000, limited.execute(callOf('exportProject')))).toBe('TOOL_TIMEOUT');
    for (const tool of ['trackSmartMask', 'removeBackground', 'importFromAllowedDir', 'addExternalToProject']) expect(await after(600_000, limited.execute(callOf(tool))), tool).toBe(true);
  });

  it('E27: every argument of a call reaches the executor that the limit wraps, for a limited tool and for a long one', async () => {
    const got: unknown[][] = [], { signal } = new AbortController();
    const limited: { execute(...args: unknown[]): Promise<ToolResult> } = withTimeLimit({ execute: async (...args) => { got.push(args); return { success: true }; } }, { doc: world });
    const calls = [callOf('addText'), callOf('trackSmartMask')];
    for (const call of calls) await limited.execute(call, signal);
    expect(got).toHaveLength(2);
    // The limit adds its own signal at the end; a long tool has no limit, so none.
    calls.forEach((call, i) => { expect(got[i]).toEqual(i ? [call, signal] : [call, signal, expect.any(AbortSignal)]); expect(got[i][0]).toBe(call); expect(got[i][1]).toBe(signal); });
  });
});

describe('failed results (row 27)', () => {
  it('E16: every failed result has code, error and message: a refused input, the todo, the Executor, a skipped call and a call closed later', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue(), abort = new AbortController();
    const replies: Record<string, ToolResult> = { x1: { success: false, error: 'No such item.' }, x2: { success: false, code: 'A', error: 'B', message: 'C' } };
    const executor: ToolExecutor = { async execute(call: Call) {
      if (call.callId === 'x2') queue.send('Wait.');
      if (call.callId === 'x4') abort.abort();
      return replies[call.callId] ?? { success: true };
    } };
    const provider = new ScriptedProvider([
      [...toolCall('i1', 'deleteItems', {}), ...toolCall('i2', 'agentTodo', { action: 'nope' }), ...toolCall('x1', 'context', {}), ...toolCall('x2', 'context', {}), ...toolCall('x3', 'context', {}), stop('tool_calls')],
      [say('Fine.'), stop('end')],
      [...toolCall('x4', 'context', {}), ...toolCall('x5', 'context', {}), stop('tool_calls')],
      [say('Fine.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'One.', { executor, queue });
    await c.send(conversation, provider, 'Two.', { executor, signal: abort.signal });
    // A tab closed in the middle of a call: the turn has no stop.
    const open = await c.store.beginTurn(conversation, 'Three.', snapshot(c.editor.doc));
    await c.store.saveStep(conversation, open, { rows: [], todo: { tasks: [] }, messages: [{ role: 'assistant', text: '', calls: [{ id: 'x6', name: 'context', input: {} }] }] });
    await c.send(conversation, provider, 'Four.', { executor });
    const [i1, i2, x1, x2, x3, , x5, x6] = tools(provider.requests[3].messages);
    expect(x1).toEqual({ success: false, code: 'TOOL_FAILED', error: 'No such item.', message: 'No such item.' });
    expect(x2).toEqual({ success: false, code: 'A', error: 'B', message: 'C' });
    expect(i1).toMatchObject({ code: 'INVALID_TOOL_INPUT', error: 'Invalid input for deleteItems', message: expect.stringContaining('itemIds') });
    expect(i2).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for agentTodo', message: 'Invalid input for agentTodo' });
    expect(x3).toEqual({ success: false, code: 'SKIPPED', error: 'Skipped after new guidance from the user.', message: 'Skipped after new guidance from the user.' });
    expect(x5).toEqual({ success: false, code: 'NOT_RUN', error: 'Not run: the turn ended first.', message: 'Not run: the turn ended first.' });
    const unknown = 'This operation started previously but its result was not recorded. It was not repeated to avoid a duplicate edit.';
    expect(x6).toEqual({ success: false, code: 'TOOL_EXECUTION_STATE_UNKNOWN', error: unknown, message: unknown });
  });

  /** The paragraphs and the Retry buttons of the panel's markup for these turns, over a fake controller (as in lane C's t20-display.test.ts). */
  async function paragraphs(turns: TurnView[]): Promise<string[]> {
    const first = createChatController({ projectId: 'p1', db: {}, runtime: () => undefined } as unknown as ChatControllerDeps).getState();
    const state: ChatState = { ...first, conversationId: 'c1', turns };
    // The panel gives no server snapshot, and without one React refuses the hook in a static render.
    vi.doMock('react', async importOriginal => ({ ...await importOriginal<typeof import('react')>(), useSyncExternalStore: (_subscribe: unknown, getState: () => unknown) => getState() }));
    vi.doMock('../apps/web/src/chat/controller', () => ({ createChatController: () => ({ subscribe: () => () => {}, getState: () => state }) }));
    vi.doMock('../apps/web/src/timeline/runtime', async importOriginal => ({ ...await importOriginal<typeof import('../apps/web/src/timeline/runtime')>(), activeRuntime: {} }));
    const { ChatPanel } = await import('../apps/web/src/chat/panel');
    const html = renderToStaticMarkup(createElement(ChatPanel, { projectId: 'p1', navigate: () => {} }));
    return [...html.matchAll(/<p>(.*?)<\/p>|<button type="button">(Retry)<\/button>/g)].map(m => (m[1] ?? m[2]).replace(/&#x27;/g, '\''));
  }
  it('E18 (rows 8, 27): a failed row is one line, the code and the message, for a result with only a message and for one with an error too', async () => {
    // As the tools give them. The loop adds the missing `error` to a new result; a conversation stored before this slice has none.
    const failed = (tool: string, input: Record<string, unknown>): TurnView => {
      const result = createEditor().call(tool, input) as ToolResult;
      const rows = addRow([], { callId: 'k1', tool, input, result }).map((row): ChatRow => ({ kind: 'tool', ...row }));
      return { id: tool, user: tool, attachments: [], rows, streaming: '', running: null, calls: { k1: { input, result } }, headings: [], stop: 'done', canRevert: true, canRetry: false, revertError: null, saveNote: null, summarised: false };
    };
    expect(await paragraphs([failed('consolidateTracks', { trackIds: ['gone'] }), failed('addShape', { shape: 'rectangle', bounds: { width: 10, height: 10 }, insertAfterItemId: 'gone' }),
      { ...failed('consolidateTracks', {}), user: 'Go on.', rows: [{ kind: 'error', code: 'PROVIDER_UNREACHABLE', text: 'No connection.', retry: true }], canRetry: true }])).toEqual([
      'consolidateTracks', 'TRACK_NOT_FOUND: Unknown track id(s): gone',
      'addShape', 'INSERT_AFTER_NOT_FOUND: Item \'gone\' not found on the timeline. Read context for current item ids.',
      'Go on.', 'No connection.', 'Retry',
    ]);
  });
});
