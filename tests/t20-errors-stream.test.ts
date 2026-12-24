// SPDX-License-Identifier: AGPL-3.0-only
// T20 errors slice, the streaming side (ticket rows 23, 25; notes l.125, 127-129, 131-133). Each test drives streamProvider with a
// fetcher that answers from memory, once per protocol; no request leaves the process. S8 calls `checked` itself: a normal reply
// must pass it unchanged.
import { describe, expect, it } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import { checked, ChatProviderError } from '../apps/web/src/chat/errors';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatEvent, ChatMessage } from '../apps/web/src/chat/provider';
import { createSender, TOO_LARGE } from '../apps/web/src/chat/snapshot';
import { streamProvider, type SseEvent } from '../apps/web/src/chat/stream';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Target } from '../apps/web/src/settings/protocols';
import type { Connection } from '../apps/web/src/settings/providers';

type Protocol = Target['protocol'];
const TARGETS: Record<Protocol, Target> = {
  openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', key: 'sk-1' },
  anthropic: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'ak-1' },
  gemini: { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'gk-1' },
};
const PROTOCOLS: Protocol[] = ['openai', 'anthropic', 'gemini'];
const URL_OF: Record<Protocol, string> = {
  openai: 'https://api.openai.com/v1/chat/completions', anthropic: 'https://api.anthropic.com/v1/messages',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/models/gem-x:streamGenerateContent?alt=sse',
};

/** The SSE text of a list of data values; a string is sent as is. Anthropic's lines carry the event name too. */
const sse = (...events: unknown[]) => events.map(e => {
  const type = (e as { type?: unknown } | null)?.type;
  return `${typeof type === 'string' ? `event: ${type}\n` : ''}data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`;
}).join('');
const chunk = (delta: object, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });
const START = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 20, output_tokens: 1 } } };
const textBlock = (text: string) => [
  { type: 'content_block_start', index: 0, content_block: { type: 'text' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'content_block_stop', index: 0 }];
const toolBlock = (index: number, id: string | undefined, name: string, input: string) => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
  { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: input } }, { type: 'content_block_stop', index }];
const parts = (list: object[], finishReason?: string, usageMetadata?: object) => ({ candidates: [{ content: { parts: list }, ...(finishReason ? { finishReason } : {}) }], ...(usageMetadata ? { usageMetadata } : {}) });

/** The first text of a reply, with no end. */
const HALF: Record<Protocol, unknown[]> = {
  openai: [chunk({ content: 'Caf' })], anthropic: [START, ...textBlock('Caf').slice(0, 2)], gemini: [parts([{ text: 'Caf' }])],
};
/** A whole reply: text, one call, the usage, the end. */
const WHOLE: Record<Protocol, unknown[]> = {
  openai: [chunk({ content: 'Café' }), chunk({ tool_calls: [{ index: 0, id: 'd1', type: 'function', function: { name: 'context', arguments: '{}' } }] }), chunk({}, 'tool_calls'),
    { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } }, '[DONE]'],
  anthropic: [START, ...textBlock('Café'), ...toolBlock(1, 'd1', 'context', '{}'), { type: 'ping' }, { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } }, { type: 'message_stop' }],
  gemini: [parts([{ text: 'Café' }]), parts([{ functionCall: { id: 'd1', name: 'context', args: {} } }], 'STOP', { promptTokenCount: 30, candidatesTokenCount: 11 })],
};
const WHOLE_EVENTS: Record<Protocol, ChatEvent[]> = {
  openai: [{ type: 'text', text: 'Café' }, { type: 'toolStart', id: 'd1', name: 'context' }, { type: 'toolInput', id: 'd1', delta: '{}' }, { type: 'toolEnd', id: 'd1', input: {} },
    { type: 'usage', input: 12, output: 7 }, { type: 'stop', reason: 'tool_calls' }],
  anthropic: [{ type: 'usage', input: 20, output: 0 }, { type: 'text', text: 'Café' }, { type: 'toolStart', id: 'd1', name: 'context' }, { type: 'toolInput', id: 'd1', delta: '{}' }, { type: 'toolEnd', id: 'd1', input: {} },
    { type: 'usage', input: 20, output: 9 }, { type: 'stop', reason: 'tool_calls' }],
  gemini: [{ type: 'text', text: 'Café' }, { type: 'toolStart', id: 'd1', name: 'context' }, { type: 'toolEnd', id: 'd1', input: {} },
    { type: 'usage', input: 30, output: 11 }, { type: 'stop', reason: 'tool_calls' }],
};

/** A fetcher that answers each request with the next body, and keeps the request bodies. `cut` ends the body with a read error;
 *  `open` leaves it open and records its cancel. */
type Body = { text: string; cut?: Error; open?: boolean };
function server(...bodies: Body[]) {
  const requests: any[] = [], cancelled: unknown[] = [];
  let next = 0;
  const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body), (key, value) => key === 'cache_control' ? undefined : value)); // without cache marks: t20-cache.test.ts reads those
    const { text, cut, open } = bodies[next++];
    let sent = false;
    return new Response(new ReadableStream<Uint8Array>({
      // The error comes on the read after the text: an error at once would drop the text still in the stream's queue.
      pull(controller) {
        if (!sent) { sent = true; controller.enqueue(new TextEncoder().encode(text)); return undefined; }
        if (cut) controller.error(cut);
        else if (!open) controller.close();
        else return new Promise<void>(() => {});
        return undefined;
      },
      cancel(reason) { cancelled.push(reason); },
    }));
  }) as unknown as typeof fetch;
  return { fetcher, requests, cancelled };
}
/** The events of one reply, and the error that ended it (null with none). */
async function read(protocol: Protocol, body: Body, messages: ChatMessage[] = [{ role: 'user', text: 'Hi.' }]) {
  const s = server(body), events: ChatEvent[] = [];
  let error: any = null;
  try { for await (const event of streamProvider(TARGETS[protocol], s.fetcher).stream({ messages, tools: [] })) events.push(event); } catch (e) { error = e; }
  return { events, error, ...s };
}

describe('a broken reply', () => {
  it.each(PROTOCOLS)('S1 (row 23, l.125) %s: a read error mid-reply is STREAM_DROPPED with our own words; the text before it still arrives', async protocol => {
    const { events, error } = await read(protocol, { text: sse(...HALF[protocol]), cut: new TypeError('network error 0x80 at socket') });
    expect(events.filter(e => e.type === 'text')).toEqual([{ type: 'text', text: 'Caf' }]);
    expect(error).toBeInstanceOf(ChatProviderError);
    expect(error.code).toBe('STREAM_DROPPED');
    expect(error.message).not.toContain('0x80');
  });
  it.each(PROTOCOLS)('S1b (row 23) %s: a reply that ends early is STREAM_DROPPED too', async protocol => {
    const { error } = await read(protocol, { text: sse(...HALF[protocol]) });
    expect(error?.code).toBe('STREAM_DROPPED');
  });
  it.each(PROTOCOLS)('S2 (l.127) %s: data that is not a JSON object is PROVIDER_ERROR in our own words, not the parser\'s', async protocol => {
    for (const bad of ['<html>502</html>', '7', 'null']) {
      const { error } = await read(protocol, { text: sse(...HALF[protocol], bad) });
      expect(error?.code, bad).toBe('PROVIDER_ERROR');
      expect(error.message, bad).toBe(`${new URL(TARGETS[protocol].baseUrl).origin} sent a reply that can't be read.`);
    }
  });
  it.each<[Protocol, object, string]>([
    ['openai', { error: { message: 'The server had an error.', type: 'server_error', code: null } }, 'PROVIDER_SERVER_ERROR'],
    ['openai', { error: { message: 'Slow down.', code: 'rate_limit_exceeded' } }, 'PROVIDER_RATE_LIMIT'],
    ['anthropic', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 'PROVIDER_SERVER_ERROR'],
    ['anthropic', { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, 'PROVIDER_AUTH'],
    ['gemini', { error: { code: 503, message: 'The model is overloaded.', status: 'UNAVAILABLE' } }, 'PROVIDER_SERVER_ERROR'],
    ['gemini', { error: { code: 429, message: 'Quota exceeded.', status: 'RESOURCE_EXHAUSTED' } }, 'PROVIDER_RATE_LIMIT'],
  ])('S3 (l.128) %s: an error object inside the stream %j is %s, with the server\'s line', async (protocol, body, code) => {
    const { error } = await read(protocol, { text: sse(...HALF[protocol], body) });
    expect(error?.code).toBe(code);
    expect(error.message).toContain((body as { error: { message: string } }).error.message);
  });
});

describe('a reply that finishes as a failure (row 25)', () => {
  const usage = { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } };
  const openCall = chunk({ tool_calls: [{ index: 0, id: 'd1', type: 'function', function: { name: 'context', arguments: '{}' } }] });
  const REPLIES: [string, Protocol, unknown[], unknown[], string][] = [
    ['content_filter', 'openai', [chunk({ content: 'Caf' }), openCall, chunk({}, 'content_filter')], [usage, '[DONE]'], 'PROVIDER_REFUSED'],
    ['refusal text', 'openai', [chunk({ refusal: 'I can\'t ' }), chunk({ refusal: 'help with that.' }), chunk({}, 'stop')], [usage, '[DONE]'], 'PROVIDER_REFUSED'],
    ['refusal', 'anthropic', [START, ...textBlock('Caf'), { type: 'message_delta', delta: { stop_reason: 'refusal' }, usage: { output_tokens: 7 } }], [{ type: 'message_stop' }], 'PROVIDER_REFUSED'],
    ['context window', 'anthropic', [START, ...textBlock('Caf'), { type: 'message_delta', delta: { stop_reason: 'model_context_window_exceeded' }, usage: { output_tokens: 7 } }], [{ type: 'message_stop' }], 'PROVIDER_CONTEXT_TOO_LONG'],
    ['SAFETY', 'gemini', [parts([{ text: 'Caf' }], 'SAFETY', { promptTokenCount: 12, candidatesTokenCount: 7 })], [], 'PROVIDER_REFUSED'],
    ['blocked prompt', 'gemini', [{ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 7 } }], [], 'PROVIDER_REFUSED'],
    ['MALFORMED_FUNCTION_CALL', 'gemini', [parts([], 'MALFORMED_FUNCTION_CALL', { promptTokenCount: 12, candidatesTokenCount: 7 })], [], 'PROVIDER_BAD_TOOL_CALL'],
  ];
  it.each(REPLIES)('S4 %s (%s): the failure, never an early end, whether or not the server sends more after the finish; the usage arrives', async (_name, protocol, reply, rest, code) => {
    const nothingAfter = await read(protocol, { text: sse(...reply) });
    expect(nothingAfter.error?.code).toBe(code);
    const whole = await read(protocol, { text: sse(...reply, ...rest) });
    expect(whole.error?.code).toBe(code);
    expect(whole.events.filter(e => e.type === 'usage').at(-1)).toMatchObject({ type: 'usage', output: 7 });
  });
  it('S4b: a refusal\'s own words are in the message, and its calls never run', async () => {
    const said = await read('openai', { text: sse(...REPLIES[1][2]) });
    expect(said.error?.message).toContain('I can\'t help with that.');
    const calls: Call[] = [], s = server({ text: sse(...REPLIES[0][2], ...REPLIES[0][3]) });
    const result = await turn('openai', s.fetcher, calls);
    expect(result.rows.at(-1)).toMatchObject({ kind: 'error', code: 'PROVIDER_REFUSED' });
    expect(calls).toEqual([]);
  });
});

describe('a reply cut at the model\'s length limit (row 25)', () => {
  const openCall = chunk({ tool_calls: [{ index: 0, id: 'd1', type: 'function', function: { name: 'context', arguments: '{}' } }] });
  const limit = [{ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 7 } }, { type: 'message_stop' }];
  const thinking = [{ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Hm' } }, { type: 'content_block_stop', index: 0 }];
  const usage = { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } }, count = { promptTokenCount: 12, candidatesTokenCount: 7 };
  /** The finish, a reply with text and a whole call before the cut, and one with only thinking. */
  const CUTS: [string, Protocol, unknown[], unknown[]][] = [
    ['length', 'openai', [chunk({ content: 'Caf' }), openCall, chunk({}, 'length'), usage, '[DONE]'], [chunk({ reasoning_content: 'Hm' }), chunk({}, 'length'), usage, '[DONE]']],
    ['max_tokens', 'anthropic', [START, ...textBlock('Caf'), ...toolBlock(1, 'd1', 'context', '{}'), ...limit], [START, ...thinking, ...limit]],
    ['MAX_TOKENS', 'gemini', [parts([{ text: 'Caf' }, { functionCall: { id: 'd1', name: 'context', args: {} } }], 'MAX_TOKENS', count)], [parts([], 'MAX_TOKENS', count)]],
    ['CONTINUATION', 'gemini', [parts([{ text: 'Caf' }, { functionCall: { id: 'd1', name: 'context', args: {} } }], 'CONTINUATION', count)], [parts([], 'CONTINUATION', count)]],
  ];
  it.each(CUTS)('S11 %s (%s): the row shows, the text so far stays, no call of the reply runs, and the usage arrives; with only thinking there is no message', async (finish, protocol, reply, silent) => {
    const row = { kind: 'error', code: 'PROVIDER_REPLY_CUT', retry: false,
      text: `The reply reached the model's length limit and was cut off. Its tool calls were not run. ${new URL(TARGETS[protocol].baseUrl).origin} ended the reply: ${finish}` };
    const calls: Call[] = [], result = await turn(protocol, server({ text: sse(...reply) }).fetcher, calls);
    expect(result.rows).toEqual([{ kind: 'text', text: 'Caf' }, row]);
    expect(result.messages).toEqual([{ role: 'assistant', text: 'Caf', calls: [] }]);
    expect(result).toMatchObject({ stop: 'error', usage: { output: 7 } });
    expect(calls).toEqual([]);
    const thought = await turn(protocol, server({ text: sse(...silent) }).fetcher, calls);
    expect(thought).toMatchObject({ stop: 'error', rows: [row], messages: [] });
  });
});

/** Every finishReason of Gemini's page for a text or tool reply, without STOP and the two above; the image reasons are left out. */
it.each([
  ['SAFETY', 'PROVIDER_REFUSED'], ['RECITATION', 'PROVIDER_REFUSED'], ['BLOCKLIST', 'PROVIDER_REFUSED'], ['PROHIBITED_CONTENT', 'PROVIDER_REFUSED'], ['SPII', 'PROVIDER_REFUSED'], ['ESCALATION', 'PROVIDER_REFUSED'],
  ['MALFORMED_FUNCTION_CALL', 'PROVIDER_BAD_TOOL_CALL'], ['UNEXPECTED_TOOL_CALL', 'PROVIDER_BAD_TOOL_CALL'],
  ['LANGUAGE', 'PROVIDER_ERROR'], ['OTHER', 'PROVIDER_ERROR'], ['TOO_MANY_TOOL_CALLS', 'PROVIDER_ERROR'], ['MISSING_THOUGHT_SIGNATURE', 'PROVIDER_ERROR'], ['MALFORMED_RESPONSE', 'PROVIDER_ERROR'], ['PUP_LIMITED_DISABLED', 'PROVIDER_ERROR'],
])('S12 (row 25) Gemini\'s %s ends in a %s row that names it, never in a silent end', async (reason, code) => {
  const result = await turn('gemini', server({ text: sse(parts([], reason)) }).fetcher, []);
  expect(result.rows).toEqual([expect.objectContaining({ kind: 'error', code, text: expect.stringMatching(new RegExp(` ended the reply: ${reason}$`)) })]);
});

it.each([
  ['both', { candidatesTokenCount: 11, thoughtsTokenCount: 5 }, 16], ['only the text', { candidatesTokenCount: 11 }, 11], ['only the thoughts', { thoughtsTokenCount: 5 }, 5], ['none', {}, 0],
])('S13 Gemini\'s output count is the text and the thoughts together: %s', async (_name, counts, output) => {
  const { events } = await read('gemini', { text: sse(parts([{ text: 'Hi' }], 'STOP', { promptTokenCount: 30, ...counts })) });
  expect(events.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', input: 30, output }]);
});

it.each(PROTOCOLS)('S5 (l.129) %s: when the reply fails, its open body is cancelled', async protocol => {
  const { error, cancelled } = await read(protocol, { text: sse(...HALF[protocol], '<html>'), open: true });
  expect(cancelled).toHaveLength(1);
  expect(error).toBeInstanceOf(ChatProviderError);
});

it.each(PROTOCOLS)('S6 (l.131, 132) %s: an assistant message with no text and no calls and a blank user text are not sent; the rest is', async protocol => {
  const empty = [{ role: 'user', text: 'First.' }, { role: 'assistant', text: '', calls: [] }, { role: 'user', text: ' \n' }, { role: 'assistant', text: ' ', calls: [] }, { role: 'user', text: 'Second.' }] satisfies ChatMessage[];
  const before = structuredClone(empty), { requests } = await read(protocol, { text: sse(...WHOLE[protocol]) }, empty);
  const { requests: clean } = await read(protocol, { text: sse(...WHOLE[protocol]) }, [{ role: 'user', text: 'First.' }, { role: 'user', text: 'Second.' }]);
  expect(requests[0]).toEqual(clean[0]);
  expect(JSON.stringify(requests[0])).toContain('Second.');
  expect(empty).toEqual(before);
});

it.each(PROTOCOLS)('S10 (row 31) %s: a user message with files stays when its text is blank, without a text part; one with an empty list of files does not', async protocol => {
  const file = { id: 'f1', name: 'one.png', type: 'image/png', size: 3, data: 'QUJD' };
  const { requests } = await read(protocol, { text: sse(...WHOLE[protocol]) }, [{ role: 'user', text: ' ', attachments: [] }, { role: 'assistant', text: 'Hello.', calls: [] }, { role: 'user', text: ' \n', attachments: [file] }]);
  const { requests: said } = await read(protocol, { text: sse(...WHOLE[protocol]) }, [{ role: 'assistant', text: 'Hello.', calls: [] }, { role: 'user', text: 'TEXT', attachments: [file] }]);
  expect(JSON.stringify(requests[0])).toContain('QUJD');
  expect(JSON.stringify(requests[0])).toBe(JSON.stringify(said[0]).replace(/,\{("type":"text",)?"text":"TEXT"\}/, ''));
});

describe('two user messages in a row are one message for an OpenAI-style server (row 25): some chat templates refuse the pair', () => {
  const part = (text: string) => ({ type: 'text', text }), picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } };
  const user = (text: string, files = false): ChatMessage => ({ role: 'user', text, ...(files ? { attachments: [{ id: 'f1', name: 'one.png', type: 'image/png', size: 3, data: 'QUJD' }] } : {}) });
  const SEEN: ChatMessage[] = [user('Look.'), { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'captureFrame', input: {} }] },
    { role: 'tool', id: 'c1', result: { success: true, content: [{ type: 'image', mimeType: 'image/png', base64: 'QUJD' }] } }];
  const SEEN_BODY = [{ role: 'user', content: 'Look.' }, { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'captureFrame', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ success: true, content: [part('[frame 1: see the attached picture]')] }) }];
  it.each<[string, ChatMessage[], unknown[]]>([
    ['text and text', [user('First.'), user('Second.'), user('Third.')], [{ role: 'user', content: 'First.\n\nSecond.\n\nThird.' }]],
    ['text and files', [user('First.'), user('Second.', true)], [{ role: 'user', content: [part('First.'), picture, part('Second.')] }]],
    ['files and text', [user('First.', true), user('Second.')], [{ role: 'user', content: [picture, part('First.'), part('Second.')] }]],
    ['the pictures of a tool result and text', [...SEEN, user('Go on.')], [...SEEN_BODY, { role: 'user', content: [part('Pictures of tool call c1, in order:'), picture, part('Go on.')] }]],
  ])('S17 %s', async (_name, messages, body) => {
    const before = structuredClone(messages), { requests } = await read('openai', { text: sse(...WHOLE.openai) }, messages);
    expect(requests[0].messages.slice(1)).toEqual(body);
    expect(messages).toEqual(before);
  });
});

/** One loop turn over the fetcher; `calls` gets every call the loop runs, each answered with its number. */
function turn(protocol: Protocol, fetcher: typeof fetch, calls: Call[], messages: ChatMessage[] = [{ role: 'user', text: 'Look.' }]) {
  const connection: Connection = { id: 'c', label: 'Mine', protocol, baseUrl: TARGETS[protocol].baseUrl };
  return runTurn({
    model: { connection, model: 'x' }, provider: streamProvider(TARGETS[protocol], fetcher), tools: CHAT_TOOLS, conversationId: 'c1', turnId: 't1', messages,
    executor: { execute: async call => { calls.push(call); return { success: true, number: calls.length }; } },
  });
}

const MB = 1024 * 1024;
it.each<[string, () => ChatMessage]>([
  ['the body', () => ({ role: 'user', text: 'x'.repeat(25 * MB) })],
  ['the files', () => ({ role: 'user', text: 'Look.', attachments: [{ id: 'f1', name: 'one.png', type: 'image/png', size: 19 * MB, data: 'QUJD' }] })],
])('S14 (rows 25, 31) %s over 25 MB: nothing is sent, the row has its own code, and the status stays 413', async (_name, message) => {
  const s = server(), messages = [message()], result = await turn('openai', s.fetcher, [], messages);
  expect(result.rows).toEqual([{ kind: 'error', code: 'REQUEST_TOO_LARGE', retry: false, text: `The request was not sent. ${TOO_LARGE}` }]);
  const send = createSender(streamProvider(TARGETS.openai, s.fetcher), undefined, () => {});
  const error = await (async () => { for await (const _ of send({ messages, tools: [] })) { /* no events */ } })().then(() => null, (e: unknown) => e);
  expect(error).toMatchObject({ code: 'REQUEST_TOO_LARGE', status: 413 });
  expect(s.requests).toEqual([]);
});

describe('a read error around the reply\'s end mark (row 23)', () => {
  const cut = new TypeError('network error');
  const LAST: [Protocol, unknown[]][] = [
    ['openai', [chunk({ content: 'ok' }, 'stop'), '[DONE]']], ['anthropic', [START, ...textBlock('ok'), { type: 'message_delta', delta: {} }, { type: 'message_stop' }]],
  ];
  it.each(LAST)('S15 %s: after the mark the reply is whole: nothing is thrown, and its call runs', async (protocol, last) => {
    const reply = await read(protocol, { text: sse(...WHOLE[protocol]), cut });
    expect(reply.error).toBeNull();
    expect(reply.events).toEqual(WHOLE_EVENTS[protocol]);
    const calls: Call[] = [], result = await turn(protocol, server({ text: sse(...WHOLE[protocol]), cut }, { text: sse(...last), cut }).fetcher, calls);
    expect(calls.map(c => c.callId)).toEqual(['d1']);
    expect(result.stop).toBe('done');
  });
  it.each(LAST)('S16 %s: before the mark the reply is dropped, and its call does not run', async protocol => {
    const calls: Call[] = [], body = { text: sse(...WHOLE[protocol].slice(0, -1)), cut };
    expect((await read(protocol, body)).error?.code).toBe('STREAM_DROPPED');
    expect((await turn(protocol, server(body).fetcher, calls)).stop).toBe('interrupted');
    expect(calls).toEqual([]);
  });
});

describe('call ids (l.133)', () => {
  /** Two calls in one reply with the ids as given. */
  const two: Record<Protocol, (a: string | undefined, b: string | undefined) => unknown[]> = {
    openai: (a, b) => [chunk({ tool_calls: [a, b].map((id, index) => ({ index, id, type: 'function', function: { name: 'context', arguments: '{}' } })) }), chunk({}, 'tool_calls'), '[DONE]'],
    anthropic: (a, b) => [START, ...toolBlock(0, a, 'context', '{}'), ...toolBlock(1, b, 'context', '{}'), { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }],
    gemini: (a, b) => [parts([a, b].map(id => ({ functionCall: { id, name: 'context', args: {} } })), 'STOP')],
  };
  const OK: Record<Protocol, unknown[]> = {
    openai: [chunk({ content: 'ok' }, 'stop'), '[DONE]'], anthropic: [START, ...textBlock('ok'), { type: 'message_delta', delta: {} }, { type: 'message_stop' }], gemini: [parts([{ text: 'ok' }], 'STOP')],
  };
  it.each(PROTOCOLS)('S7 %s: ids that repeat (in a reply, in a later reply, from the history) or are empty give every call its own execution key and its own result', async protocol => {
    const calls: Call[] = [];
    const history: ChatMessage[] = [
      { role: 'user', text: 'Before.' }, { role: 'assistant', text: '', calls: [{ id: 'old', name: 'context', input: {} }] }, { role: 'tool', id: 'old', result: { success: true, number: 0 } }, { role: 'user', text: 'Look.' }];
    const s = server({ text: sse(...two[protocol]('x', 'x')) }, { text: sse(...two[protocol]('', 'x')) }, { text: sse(...two[protocol]('old', '')) }, { text: sse(...OK[protocol]) });
    const result = await turn(protocol, s.fetcher, calls, history);
    expect(new Set(calls.map(c => c.executionKey)).size).toBe(6);
    expect(result.stop).toBe('done');
    const ids = [...history, ...result.messages].flatMap(m => m.role === 'assistant' ? m.calls.map(c => c.id) : []);
    expect(new Set(ids).size).toBe(7);
    expect(ids).not.toContain('');
    expect(ids[1]).toBe('x');
    // The history and each result carry the same id, in order.
    const results = result.messages.flatMap(m => m.role === 'tool' ? [[m.id, m.result.number]] : []);
    expect(results).toEqual(ids.slice(1).map((id, i) => [id, i + 1]));
  });
});

describe('a normal reply', () => {
  it.each(PROTOCOLS)('S8 %s: `checked` passes every event on as it came, and the reply\'s chat events, usage included, are the same as before', async protocol => {
    const events: SseEvent[] = WHOLE[protocol].map(e => ({ event: (e as { type?: string }).type, data: typeof e === 'string' ? e : JSON.stringify(e) }));
    async function* source() { yield* events; }
    const passed: SseEvent[] = [];
    for await (const event of checked(TARGETS[protocol], URL_OF[protocol], source())) passed.push(event);
    expect(passed).toEqual(events);
    const reply = await read(protocol, { text: sse(...WHOLE[protocol]) });
    expect(reply.error).toBeNull();
    expect(reply.events).toEqual(WHOLE_EVENTS[protocol]);
  });
  it('S9 (row 17): a read error after an abort passes the stream unchanged', async () => {
    const abort = new AbortController(), reason = new DOMException('stop', 'AbortError');
    const { fetcher } = server({ text: sse(...HALF.openai), cut: reason }), passed: ChatEvent[] = [];
    const error = await (async () => { for await (const e of streamProvider(TARGETS.openai, fetcher).stream({ messages: [{ role: 'user', text: 'Hi.' }], tools: [] }, abort.signal)) { passed.push(e); abort.abort(); } })().then(() => null, (e: unknown) => e);
    expect(passed).toHaveLength(1);
    expect(error).toBe(reason);
  });
});
