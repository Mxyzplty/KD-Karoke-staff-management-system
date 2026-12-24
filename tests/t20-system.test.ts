// SPDX-License-Identifier: AGPL-3.0-only
// T20, the system text and what goes out (ticket part I, rows 35, 36; plan: scratch `t20-system-plan (C).md`). Y1-Y5 read the text in
// the request bodies, Y6-Y7 are guards on the store and the meter, Y8 reads the text itself, Y9-Y12 the output limit and `sendable`.
// Y7 is green from the start. Y6 is red against the stub only at its first check, that the request carried the text.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import { createChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatMessage, ChatRequest } from '../apps/web/src/chat/provider';
import { conversationKey, type ConversationRow } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { SYSTEM_TEXT } from '../apps/web/src/chat/system';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { turnRequest } from '../apps/web/src/settings/protocols';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage } from './t20-mock';

const openai: Target = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', key: 'k' };
const anthropic: Target = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'k' };
const gemini: Target = { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'k' };
const TARGETS = [openai, anthropic, gemini];
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };

// ---- SSE replies: 100 tokens in, 20 out
const sse = (...events: (string | Record<string, unknown>)[]) =>
  events.map(e => typeof e === 'string' ? `data: ${e}\n\n` : `${e.type ? `event: ${String(e.type)}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('');
const openaiReply = (delta: object, finish_reason: string) =>
  sse({ choices: [{ index: 0, delta, finish_reason }] }, { choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } }, '[DONE]');
const anthropicReply = (content_block: object, delta: object) => sse(
  { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: {}, usage: { output_tokens: 20 } }, { type: 'message_stop' });
const geminiReply = (part: object) => sse({ candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20 } });
const textReply = ({ protocol }: Target, text: string) => protocol === 'openai' ? openaiReply({ content: text }, 'stop')
  : protocol === 'anthropic' ? anthropicReply({ type: 'text' }, { type: 'text_delta', text }) : geminiReply({ text });
/** One deleteItems call `d1`; `args` is its JSON text, which may be cut (Gemini sends whole calls only). */
const callReply = ({ protocol }: Target, args: string) => protocol === 'openai'
  ? openaiReply({ tool_calls: [{ index: 0, id: 'd1', type: 'function', function: { name: 'deleteItems', arguments: args } }] }, 'tool_calls')
  : protocol === 'anthropic' ? anthropicReply({ type: 'tool_use', id: 'd1', name: 'deleteItems', input: {} }, { type: 'input_json_delta', partial_json: args })
    : geminiReply({ functionCall: { id: 'd1', name: 'deleteItems', args: JSON.parse(args) } });

/** Records each request's body as text and answers it with the next reply. */
function recorder(replies: string[]) {
  const bodies: string[] = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const reply = replies[bodies.push(String(init?.body)) - 1];
    if (reply === undefined) throw new Error(`no scripted reply for request ${bodies.length}`);
    return new Response(reply);
  }) as typeof fetch;
  return { bodies, fetcher };
}
/** The body of one request. */
async function sent(target: Target, request: Partial<ChatRequest>): Promise<string> {
  const { bodies, fetcher } = recorder([textReply(target, 'ok')]);
  for await (const _ of streamProvider(target, fetcher).stream({ messages: [{ role: 'user', text: 'Hi.' }], tools: CHAT_TOOLS, ...request })) { /* not this test's concern */ }
  return bodies[0];
}
/** One loop turn; `calls` are the calls that reached the executor. */
async function turn(target: Target, replies: string[]) {
  const { bodies, fetcher } = recorder(replies), calls: Call[] = [];
  const result = await runTurn({
    model: { connection: LOCAL, model: 'm' }, provider: streamProvider(target, fetcher), executor: { execute: async call => { calls.push(call); return { success: true }; } },
    tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1', messages: [{ role: 'user', text: 'Delete the clip.' }],
  });
  expect(result.stop).toBe('done');
  return { result, calls, bodies };
}

// ---- reading a body
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);
/** How often the text is in a JSON body; an empty text counts as 0. */
const count = (body: string) => SYSTEM_TEXT ? body.split(escaped(SYSTEM_TEXT)).length - 1 : 0;
/** The text in the protocol's own field. */
function systemOf({ protocol }: Target, body: string): unknown {
  const json = JSON.parse(body);
  if (protocol === 'anthropic') return json.system[0].text;
  if (protocol === 'gemini') return json.systemInstruction?.parts[0].text;
  return json.messages[0].role === 'system' ? json.messages[0].content : undefined;
}
/** The conversation's messages, without OpenAI's system message and Anthropic's cache marks. */
const conversationOf = (body: string): any[] => { const json = JSON.parse(body, (key, value) => key === 'cache_control' ? undefined : value); return (json.messages ?? json.contents).filter((m: { role: string }) => m.role !== 'system'); };
/** The inputs of the body's tool calls; OpenAI's are the JSON text. */
const inputsOf = ({ protocol }: Target, body: string): unknown[] => conversationOf(body).flatMap(m =>
  protocol === 'openai' ? (m.tool_calls ?? []).map((c: any) => c.function.arguments)
    : protocol === 'anthropic' ? m.content.flatMap((b: any) => b.type === 'tool_use' ? [b.input] : [])
      : m.parts.flatMap((p: any) => p.functionCall ? [p.functionCall.args] : []));
const resultsOf = ({ protocol }: Target, body: string): unknown[] => conversationOf(body).flatMap(m =>
  protocol === 'openai' ? (m.role === 'tool' ? [JSON.parse(m.content)] : [])
    : protocol === 'anthropic' ? m.content.flatMap((b: any) => b.type === 'tool_result' ? [JSON.parse(b.content)] : [])
      : m.parts.flatMap((p: any) => p.functionResponse ? [p.functionResponse.response] : []));

// ---- the panel's controller over a test database
const opened: ProjectStore[] = [];
const closing: (() => void)[] = [];
function setup() {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => useIds());
afterEach(async () => { for (const close of closing.splice(0)) close(); for (const db of opened.splice(0)) await db.close(); resetIds(); });
async function panel(db: ProjectStore, target: Target, replies: string[]) {
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'm' } }, speech: 'local' });
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] }));
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const { bodies, fetcher } = recorder(replies);
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider: streamProvider(target, fetcher) });
  closing.push(() => { controller.unmount(); executor.watcher.stop(); });
  await controller.mount();
  const send = async (text: string) => {
    expect(controller.send(text)).toBe(true);
    await controller.settled();
    expect(controller.getState().turns.at(-1)?.stop).toBe('done');
  };
  return { controller, bodies, send };
}

describe('the system text in the request (rows 35, 36)', () => {
  it('Y1: Anthropic: top-level system, once in the body', async () => {
    const body = await sent(anthropic, { editorState: 'STATE' });
    expect(count(body)).toBe(1);
    expect(JSON.parse(body).system).toEqual([{ type: 'text', text: SYSTEM_TEXT, cache_control: { type: 'ephemeral' } }]);
  });

  it('Y2: Gemini: systemInstruction with one text part, once in the body', async () => {
    const body = await sent(gemini, { editorState: 'STATE' });
    expect(count(body)).toBe(1);
    expect(JSON.parse(body).systemInstruction).toEqual({ parts: [{ text: SYSTEM_TEXT }] });
  });

  it('Y3: OpenAI: the first message, with the role system, once in the body', async () => {
    const body = await sent(openai, { editorState: 'STATE' });
    expect(count(body)).toBe(1);
    expect(JSON.parse(body).messages).toEqual([{ role: 'system', content: SYSTEM_TEXT }, { role: 'user', content: 'Hi.\n\nSTATE' }]);
  });

  it.each(TARGETS)('Y4: $protocol: after a tool round the 2nd request has it once', async target => {
    const { bodies, calls } = await turn(target, [callReply(target, '{"itemIds":["v1"]}'), textReply(target, 'Deleted.')]);
    expect(calls).toHaveLength(1);
    expect(bodies.map(count)).toEqual([1, 1]);
    expect(systemOf(target, bodies[1])).toBe(SYSTEM_TEXT);
  });

  it.each(TARGETS)('Y5: $protocol: after a reload the next request has it once, with the earlier turn', async target => {
    const db = setup();
    await (await panel(db, target, [textReply(target, 'One clip.')])).send('How many clips?');
    const again = await panel(db, target, [textReply(target, 'Four seconds.')]);
    await again.send('How long is it?');
    expect(again.bodies).toHaveLength(1);
    expect(again.bodies[0]).toContain('How many clips?');
    expect(again.bodies[0]).toContain('One clip.');
    expect(count(again.bodies[0])).toBe(1);
    expect(systemOf(target, again.bodies[0])).toBe(SYSTEM_TEXT);
  });

  it('Y6 (guard): the stored conversation and the controller\'s state hold no line of it', async () => {
    const db = setup(), p = await panel(db, openai, [textReply(openai, 'One clip.')]);
    await p.send('How many clips?');
    expect(count(p.bodies[0])).toBe(1);
    const row = await db.row<ConversationRow>('settings', conversationKey('p1', p.controller.getState().conversationId!));
    expect(row?.conversation.turns).toHaveLength(1);
    const kept = JSON.stringify(row) + JSON.stringify(p.controller.getState());
    // The short heading lines are left out: such a word could be anywhere.
    expect(SYSTEM_TEXT.split('\n').filter(line => line.length > 20 && kept.includes(escaped(line)))).toEqual([]);
  });

  it.each(TARGETS)('Y7 (guard): $protocol: the meter shows the provider\'s input + output, and the editor state is the last text of the last message', async target => {
    const p = await panel(setup(), target, [textReply(target, 'One clip.')]);
    await p.send('How many clips?');
    expect(p.controller.getState().meter?.used).toBe(120);
    const last = JSON.parse(p.bodies[0])[target.protocol === 'gemini' ? 'contents' : 'messages'].at(-1);
    const text: string = target.protocol === 'openai' ? last.content : (last.content ?? last.parts).at(-1).text;
    expect(last.role).toBe('user');
    expect(text).toMatch(/Editor state at this moment[^]*"playheadSeconds":0[^]*\}$/);
  });

  it('Y8: it has 1 to 60 lines, and every tool it names is in the list', () => {
    expect(SYSTEM_TEXT.trim()).not.toBe('');
    expect(SYSTEM_TEXT.split('\n').length).toBeLessThanOrEqual(60);
    const names = [...SYSTEM_TEXT.matchAll(/`([^`]*)`|\b([a-z]+[A-Z]\w*)/g)].map(m => m[1] ?? m[2]);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter(name => !CHAT_TOOLS.some(t => t.name === name))).toEqual([]);
  });
});

describe('what goes out (lane A, 23 Dec 17:10)', () => {
  it('Y9: Anthropic\'s max_tokens is 32,000 in the chat and stays 4096 in T21\'s Test', async () => {
    expect(JSON.parse(await sent(anthropic, {})).max_tokens).toBe(32_000);
    expect(JSON.parse(turnRequest(anthropic, { user: 'x' }).init.body as string).max_tokens).toBe(4096);
  });

  const CUT = '{"itemIds":["v';
  const EMPTY = (target: Target) => target.protocol === 'openai' ? '{}' : {};
  const REFUSED = { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for deleteItems' };

  it.each(TARGETS)('Y10: $protocol: an input that is no object goes out as an empty one; a good input and the results stay, and the given messages are not changed', async target => {
    const good = { itemIds: ['v1'] }, inputs: unknown[] = [CUT, ['v1'], null, good];
    const messages: ChatMessage[] = [
      { role: 'user', text: 'Delete the clip.' }, { role: 'assistant', text: '', calls: inputs.map((input, i) => ({ id: `d${i}`, name: 'deleteItems', input })) },
      ...inputs.map((_, i): ChatMessage => ({ role: 'tool', id: `d${i}`, result: i < 3 ? REFUSED : { success: true } })),
    ];
    const before = structuredClone(messages), body = await sent(target, { messages });
    const empty = EMPTY(target);
    expect(inputsOf(target, body)).toEqual([empty, empty, empty, target.protocol === 'openai' ? JSON.stringify(good) : good]);
    expect(resultsOf(target, body)).toEqual([REFUSED, REFUSED, REFUSED, { success: true }]);
    expect(messages).toEqual(before);
  });

  it.each([openai, anthropic])('Y10 (loop): $protocol: the request after a cut call has the empty input and the refusal; the turn keeps the raw text', async target => {
    const { result, calls, bodies } = await turn(target, [callReply(target, CUT), textReply(target, 'That call was cut off.')]);
    expect(bodies).toHaveLength(2);
    expect(inputsOf(target, bodies[1])).toEqual([EMPTY(target)]);
    expect(resultsOf(target, bodies[1])).toEqual([expect.objectContaining(REFUSED)]);
    expect(calls).toEqual([]);
    expect(result.messages[0]).toMatchObject({ role: 'assistant', calls: [{ id: 'd1', input: CUT }] });
  });

  it.each(TARGETS)('Y11: $protocol: an empty assistant message is left out, both user texts stay in order and the roles are valid, also after a tool round', async target => {
    const user = (text: string): ChatMessage => ({ role: 'user', text }), empty: ChatMessage = { role: 'assistant', text: '', calls: [] };
    const plain = conversationOf(await sent(target, { messages: [user('One.'), empty, user('Two.')] }));
    const round: ChatMessage[] = [user('One.'), { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true } }];
    const after = conversationOf(await sent(target, { messages: [...round, empty, user('Two.')] }));
    if (target.protocol === 'openai') {
      expect(plain).toEqual([{ role: 'user', content: 'One.\n\nTwo.' }]);
      expect(after.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
      expect(after[3]).toEqual({ role: 'user', content: 'Two.' });
    } else if (target.protocol === 'anthropic') {
      expect(plain).toEqual([{ role: 'user', content: [{ type: 'text', text: 'One.' }, { type: 'text', text: 'Two.' }] }]);
      expect(after.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(after[2].content).toEqual([expect.objectContaining({ type: 'tool_result', tool_use_id: 'c1' }), { type: 'text', text: 'Two.' }]);
    } else {
      expect(plain).toEqual([{ role: 'user', parts: [{ text: 'One.' }, { text: 'Two.' }] }]);
      expect(after.map(m => m.role)).toEqual(['user', 'model', 'user']);
      expect(after[2].parts).toEqual([{ functionResponse: { id: 'c1', name: 'context', response: { success: true } } }, { text: 'Two.' }]);
    }
  });

  it.each(TARGETS)('Y12: $protocol: a text of blanks only counts as no text; its message\'s calls and picture still go out, and the given messages are not changed', async target => {
    const { protocol } = target, call = { id: 'c1', name: 'context', input: {} };
    const messages: ChatMessage[] = [
      { role: 'user', text: 'One.' }, { role: 'assistant', text: ' \n', calls: [] }, { role: 'user', text: 'Two.' },
      { role: 'assistant', text: ' ', calls: [call] }, { role: 'tool', id: 'c1', result: { success: true } }, { role: 'user', text: '\n' }, { role: 'user', text: 'Three.' },
    ];
    const before = structuredClone(messages), body = await sent(target, { messages }), out = conversationOf(body);
    // Every text of the user and the assistant, so a blank one would show here.
    expect(out.flatMap(m => m.role === 'tool' ? [] : typeof m.content === 'string' ? [m.content] : (m.content ?? m.parts ?? []).flatMap((p: any) => typeof p.text === 'string' ? [p.text] : [])))
      .toEqual(protocol === 'openai' ? ['One.\n\nTwo.', 'Three.'] : ['One.', 'Two.', 'Three.']);
    expect(out.map(m => m.role)).toEqual(protocol === 'openai' ? ['user', 'assistant', 'tool', 'user'] : ['user', protocol === 'gemini' ? 'model' : 'assistant', 'user']);
    expect(out.find(m => m.role === 'assistant' || m.role === 'model')).toEqual(
      protocol === 'openai' ? { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'context', arguments: '{}' } }] }
        : protocol === 'anthropic' ? { role: 'assistant', content: [{ type: 'tool_use', ...call }] }
          : { role: 'model', parts: [{ functionCall: { id: 'c1', name: 'context', args: {} } }] });
    expect(resultsOf(target, body)).toEqual([{ success: true }]);
    expect(messages).toEqual(before);
    // A request of its own: `sendable` leaves this message as it is, and `userParts` gives a blank text beside a file no text part. The panel refuses such a message.
    const picture: ChatMessage = { role: 'user', text: ' ', attachments: [{ id: 'p1', name: 'p1.png', type: 'image/png', size: 3, data: 'QUJD' }] };
    const [message] = conversationOf(await sent(target, { messages: [picture] }));
    expect(message.role).toBe('user');
    expect(JSON.stringify((message.content ?? message.parts)[0])).toContain('QUJD');
  });
});
