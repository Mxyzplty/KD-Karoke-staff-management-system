// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 4, streaming adapters (slice 4 plan §1, §2, §3 D-b to D-g, §5; lane A's 09:31 rulings S1 (a), S2 (b), the D-b order;
// tickets l.228 "streamed replies", ticket rows 6, 15, 17, 27, base for [P] rows 35 and 37). Each test drives streamProvider through a
// recording fetcher that answers with SSE text cut mid-line and mid-`é`. Each test's first assertion is one a stub that yields
// nothing, or throws, cannot meet. afterEach checks that every recorded request went to the target's own origin (plan §1, l.251).
import { afterEach, describe, expect, it } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { runTurn, type ToolExecutor } from '../apps/web/src/chat/loop';
import type { ChatEvent, ChatMessage, ChatProvider, ChatRequest, ChatTool } from '../apps/web/src/chat/provider';
import { streamProvider } from '../apps/web/src/chat/stream';
import { SYSTEM_TEXT } from '../apps/web/src/chat/system';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { originOf, ProviderError, runTurn as runOne, turnRequest } from '../apps/web/src/settings/protocols';
import type { Target } from '../apps/web/src/settings/protocols';
import type { Connection } from '../apps/web/src/settings/providers';

const openai: Target = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1/', model: 'gpt-x', key: 'sk-1' };
const anthropic: Target = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'ak-1' };
const gemini: Target = { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem/x', key: 'gk-1' };
const TARGETS = [openai, anthropic, gemini];
const t21Headers = (t: Target) => turnRequest(t, { user: 'x' }).init.headers as Record<string, string>;

// ---- the recording fetcher ----
type Reply = { sse: string; hold?: boolean } | { status: number; json: unknown } | { fail: Error };
interface Recorded { url: string; headers: Record<string, string>; body: any }
const bytes = (text: string) => new TextEncoder().encode(text);
/** Hard cuts: every 11 bytes (always mid-line), plus one between the two bytes of the first `é`. */
function cutsOf(sse: string): number[] {
  const length = bytes(sse).length, cuts = new Set<number>();
  for (let at = 11; at < length; at += 11) cuts.add(at);
  const e = sse.indexOf('é');
  if (e >= 0) cuts.add(bytes(sse.slice(0, e)).length + 1);
  return [...cuts].sort((a, b) => a - b);
}
function chunked(data: Uint8Array, cuts: number[]): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  let from = 0;
  for (const cut of [...cuts, data.length]) { if (cut > from) chunks.push(data.slice(from, cut)); from = cut; }
  return chunks;
}
const recorders: { target: Target; requests: Recorded[] }[] = [];
afterEach(() => {
  for (const { target, requests } of recorders.splice(0)) for (const r of requests) expect(originOf(r.url)).toBe(originOf(target.baseUrl));
});
/** Records each request's url, headers and parsed body (without cache marks: t20-cache.test.ts reads those), and answers it with the next reply. A held reply sends its text as one
 *  chunk and stays open; the request's signal then errors the body, as a real fetch does on abort. */
function recorder(target: Target, replies: Reply[]) {
  const requests: Recorded[] = [];
  recorders.push({ target, requests });
  let next = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requests.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: JSON.parse(String(init?.body), (key, value) => key === 'cache_control' ? undefined : value) });
    const reply = replies[next++];
    if (!reply) throw new Error(`no scripted reply for request ${next}`);
    if ('fail' in reply) throw reply.fail;
    const signal = init?.signal;
    const chunks = 'json' in reply ? [bytes(JSON.stringify(reply.json))] : reply.hold ? [bytes(reply.sse)] : chunked(bytes(reply.sse), cutsOf(reply.sse));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        if ('sse' in reply && reply.hold) signal?.addEventListener('abort', () => controller.error(signal?.reason), { once: true });
        else controller.close();
      },
    });
    return new Response(body, { status: 'status' in reply ? reply.status : 200 });
  }) as unknown as typeof fetch;
  return { requests, fetcher };
}
async function collect(provider: ChatProvider, request: ChatRequest, signal?: AbortSignal): Promise<ChatEvent[]> {
  const events: ChatEvent[] = [];
  for await (const event of provider.stream(request, signal)) events.push(event);
  return events;
}

// ---- SSE text ----
/** OpenAI and Gemini: one `data:` line per event; a string is sent as is ([DONE]). */
const dataLines = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
/** Anthropic: `event: <type>` then `data: <json>` with the same type. */
const named = (...events: Record<string, unknown>[]) => events.map(e => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const chunk = (delta: object, finish?: string) => ({ choices: [{ index: 0, delta, finish_reason: finish ?? null }] });
const fragment = (index: number, part: { id?: string; name?: string; arguments?: string }) => ({ tool_calls: [{
  index, ...(part.id ? { id: part.id, type: 'function' } : {}),
  function: { ...(part.name ? { name: part.name } : {}), ...(part.arguments !== undefined ? { arguments: part.arguments } : {}) } }] });
const textBlock = (index: number, ...texts: string[]) => [
  { type: 'content_block_start', index, content_block: { type: 'text' } },
  ...texts.map(text => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } })),
  { type: 'content_block_stop', index },
];
const toolBlock = (index: number, id: string, name: string, ...partials: string[]) => [
  { type: 'content_block_start', index, content_block: { type: 'tool_use', id, name, input: {} } },
  ...partials.map(partial_json => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })),
  { type: 'content_block_stop', index },
];
const parts = (list: object[], finishReason?: string, usageMetadata?: object) =>
  ({ candidates: [{ content: { parts: list }, ...(finishReason ? { finishReason } : {}) }], ...(usageMetadata ? { usageMetadata } : {}) });
/** Anthropic's documented `message_start`: a Message with empty content; input tokens are counted here. */
const START = { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], model: 'claude-x', stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } };
const OK: Record<Target['protocol'], string> = {
  openai: dataLines(chunk({ content: 'ok' }, 'stop'), '[DONE]'),
  anthropic: named(START, ...textBlock(0, 'ok'), { type: 'message_delta', delta: {} }, { type: 'message_stop' }),
  gemini: dataLines(parts([{ text: 'ok' }], 'STOP')),
};

// ---- one history: a user message, an assistant call pair, a result, a skipped result, then guidance (D-b) ----
const TOOL: ChatTool = { name: 'deleteItems', description: 'Deletes items.', inputSchema: { type: 'object', properties: { itemIds: { type: 'array', items: { type: 'string' } } }, required: ['itemIds'] } };
const RESULT: ToolResult = { success: true, items: 1 };
const SKIPPED: ToolResult = { success: false, error: 'Skipped after new guidance from the user.' };
const history = (assistant: ChatMessage): ChatRequest => ({
  messages: [
    { role: 'user', text: 'Clean up the clip.' },
    assistant,
    { role: 'tool', id: 'c1', result: RESULT },
    { role: 'tool', id: 'd1', result: SKIPPED },
    { role: 'user', text: 'Keep the title.' },
  ],
  tools: [TOOL],
});
const REQUEST = history({ role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }, { id: 'd1', name: 'deleteItems', input: { itemIds: ['v1'] } }] });
const SIMPLE: ChatRequest = { messages: [{ role: 'user', text: 'Hi.' }], tools: [TOOL] };
/** One request whose reply is the protocol's minimal text answer; a reading error is not this test's concern. */
async function sent(target: Target, request: ChatRequest) {
  const rec = recorder(target, [{ sse: OK[target.protocol] }]);
  await collect(streamProvider(target, rec.fetcher), request).catch(() => undefined);
  return rec.requests;
}
const events = async (target: Target, sse: string, request: ChatRequest = SIMPLE) => {
  const rec = recorder(target, [{ sse }]);
  return collect(streamProvider(target, rec.fetcher), request);
};

describe('OpenAI-compatible streaming', () => {
  it('the request: /chat/completions, bearer key, stream true, function tools, the history with null content, one tool message per result, then the guidance', async () => {
    const requests = await sent(openai, REQUEST);
    expect(requests).toHaveLength(1);
    const [r] = requests;
    expect(r.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(r.headers).toMatchObject(t21Headers(openai));
    expect(r.headers.authorization).toBe('Bearer sk-1');
    expect(r.body).toMatchObject({ model: 'gpt-x', stream: true });
    // T20 slice 3 (C8 assertion-only edit): the request now asks for usage, so the old "no stream_options" pin is this positive pin; S21 pins that a non-OpenAI origin sends none (plan v2 Q2 (b), lane A 30 Nov 05:14).
    expect(r.body.stream_options).toEqual({ include_usage: true });
    expect('max_tokens' in r.body).toBe(false);
    expect(r.body.tools).toEqual([{ type: 'function', function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.inputSchema } }]);
    // Lane A, 23 Dec 17:10: the system text is the first message; the rest is as before.
    const [system, ...messages]: any[] = r.body.messages;
    expect(system).toEqual({ role: 'system', content: SYSTEM_TEXT });
    expect(messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool', 'user']);
    expect(messages[0]).toEqual({ role: 'user', content: 'Clean up the clip.' });
    expect(messages[1].content).toBeNull();
    expect(messages[1].tool_calls.map((c: { id: string; type: string; function: { name: string } }) => [c.id, c.type, c.function.name]))
      .toEqual([['c1', 'function', 'context'], ['d1', 'function', 'deleteItems']]);
    expect(messages[1].tool_calls.map((c: { function: { arguments: string } }) => JSON.parse(c.function.arguments))).toEqual([{}, { itemIds: ['v1'] }]);
    expect(messages.slice(2, 4).map((m: { tool_call_id: string; content: string }) => [m.tool_call_id, JSON.parse(m.content)])).toEqual([['c1', RESULT], ['d1', SKIPPED]]);
    expect(messages[4]).toEqual({ role: 'user', content: 'Keep the title.' });
  });

  // Test 2's reply and events, shared with the CRLF test. The usage chunk stands for a server that sends usage without
  // stream_options (D-g); OpenAI itself sends it only with stream_options.include_usage (review finding 6).
  const REPLY = [
    chunk({ content: 'Caf' }), chunk({ content: 'é au lait' }),
    chunk(fragment(0, { id: 'd1', name: 'deleteItems' })), chunk(fragment(0, { arguments: '{"itemIds":' })), chunk(fragment(0, { arguments: '["v1"]}' })),
    chunk({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 12, completion_tokens: 7 } }, '[DONE]'];
  const REPLY_EVENTS: ChatEvent[] = [
    { type: 'text', text: 'Caf' },
    { type: 'text', text: 'é au lait' },
    { type: 'toolStart', id: 'd1', name: 'deleteItems' },
    { type: 'toolInput', id: 'd1', delta: '{"itemIds":' },
    { type: 'toolInput', id: 'd1', delta: '["v1"]}' },
    { type: 'toolEnd', id: 'd1', input: { itemIds: ['v1'] } },
    { type: 'usage', input: 12, output: 7 },
    { type: 'stop', reason: 'tool_calls' },
  ];

  it('events from chunks cut mid-line and mid-character: text in order, one call in fragments, usage, then stop tool_calls', async () => {
    expect(await events(openai, dataLines(...REPLY))).toEqual(REPLY_EVENTS);
  });

  it('the same reply with CRLF line ends and a comment line between two events gives the same events (SSE line rules)', async () => {
    const lines = REPLY.map(e => dataLines(e).replaceAll('\n', '\r\n'));
    lines.splice(4, 0, ': keep-alive\r\n\r\n');
    expect(await events(openai, lines.join(''))).toEqual(REPLY_EVENTS);
  });

  it('two calls with interleaved index 0 and 1: each keeps its own input, and toolEnd comes in index order', async () => {
    const sse = dataLines(
      chunk(fragment(0, { id: 'c1', name: 'context' })), chunk(fragment(1, { id: 'd1', name: 'deleteItems' })),
      chunk(fragment(1, { arguments: '{"itemIds"' })), chunk(fragment(0, { arguments: '{}' })), chunk(fragment(1, { arguments: ':["v1"]}' })),
      chunk({}, 'tool_calls'), '[DONE]');
    const list = await events(openai, sse);
    expect(list.filter(e => e.type === 'toolEnd')).toEqual([
      { type: 'toolEnd', id: 'c1', input: {} },
      { type: 'toolEnd', id: 'd1', input: { itemIds: ['v1'] } },
    ]);
    expect(list.filter(e => e.type === 'toolStart')).toEqual([{ type: 'toolStart', id: 'c1', name: 'context' }, { type: 'toolStart', id: 'd1', name: 'deleteItems' }]);
    expect(list.filter(e => e.type === 'toolInput')).toEqual([
      { type: 'toolInput', id: 'd1', delta: '{"itemIds"' },
      { type: 'toolInput', id: 'c1', delta: '{}' },
      { type: 'toolInput', id: 'd1', delta: ':["v1"]}' },
    ]);
    expect(list.at(-1)).toEqual({ type: 'stop', reason: 'tool_calls' });
  });

  it('a text-only reply gives stop end', async () => {
    expect(await events(openai, dataLines(chunk({ content: 'Hi.' }, 'stop'), '[DONE]'))).toEqual([{ type: 'text', text: 'Hi.' }, { type: 'stop', reason: 'end' }]);
  });
});

describe('Anthropic Messages streaming', () => {
  it('the request: /v1/messages, x-api-key, stream true, the chat\'s max_tokens, input_schema tools, tool_use blocks, then results, skipped result and guidance in one user message (D-b)', async () => {
    const requests = await sent(anthropic, REQUEST);
    expect(requests).toHaveLength(1);
    const [r] = requests;
    expect(r.url).toBe('https://api.anthropic.com/v1/messages');
    expect(r.headers).toMatchObject(t21Headers(anthropic));
    expect(r.headers['x-api-key']).toBe('ak-1');
    expect(r.body).toMatchObject({ model: 'claude-x', stream: true });
    // Lane A, 23 Dec 17:10: the chat has its own limit; this replaces S2 (b), T21's number.
    expect(r.body.max_tokens).toBe(32_000);
    expect(r.body.tools).toEqual([{ name: TOOL.name, description: TOOL.description, input_schema: TOOL.inputSchema }]);
    const messages: any[] = r.body.messages;
    expect(messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[1].content).toEqual([
      { type: 'tool_use', id: 'c1', name: 'context', input: {} },
      { type: 'tool_use', id: 'd1', name: 'deleteItems', input: { itemIds: ['v1'] } },
    ]);
    const folded: any[] = messages[2].content;
    expect(folded.map((b: { type: string; tool_use_id?: string }) => [b.type, b.tool_use_id])).toEqual([['tool_result', 'c1'], ['tool_result', 'd1'], ['text', undefined]]);
    expect(folded.slice(0, 2).map((b: { content: string }) => JSON.parse(b.content))).toEqual([RESULT, SKIPPED]);
    expect(folded[2]).toEqual({ type: 'text', text: 'Keep the title.' });
  });

  it('events: split text_delta, a tool_use block with input_json_delta fragments, ping, input tokens from message_start and output tokens from message_delta, then stop tool_calls', async () => {
    const sse = named(
      START, { type: 'ping' },
      ...textBlock(0, 'Caf', 'é'),
      ...toolBlock(1, 'd1', 'deleteItems', '{"itemIds":', '["v1"]}'),
      { type: 'ping' },
      { type: 'message_delta', delta: {}, usage: { output_tokens: 9 } }, { type: 'message_stop' });
    const list = await events(anthropic, sse);
    // The number of usage events is not pinned (D-g); the last one carries the totals.
    expect(list.filter(e => e.type !== 'usage')).toEqual([
      { type: 'text', text: 'Caf' },
      { type: 'text', text: 'é' },
      { type: 'toolStart', id: 'd1', name: 'deleteItems' },
      { type: 'toolInput', id: 'd1', delta: '{"itemIds":' },
      { type: 'toolInput', id: 'd1', delta: '["v1"]}' },
      { type: 'toolEnd', id: 'd1', input: { itemIds: ['v1'] } },
      { type: 'stop', reason: 'tool_calls' },
    ]);
    expect(list.filter(e => e.type === 'usage').at(-1)).toEqual({ type: 'usage', input: 20, output: 9 });
  });

  it('a tool_use block with no input_json_delta, and one whose only input_json_delta is empty, each give toolEnd input {}', async () => {
    const list = await events(anthropic, named(START, ...toolBlock(0, 'c1', 'context'), ...toolBlock(1, 'c2', 'context', ''), { type: 'message_delta', delta: {} }, { type: 'message_stop' }));
    expect(list.filter(e => e.type === 'toolEnd')).toEqual([{ type: 'toolEnd', id: 'c1', input: {} }, { type: 'toolEnd', id: 'c2', input: {} }]);
    // An adapter may pass the empty delta through as a toolInput.
    expect(list.filter(e => e.type === 'toolInput' && e.delta !== '')).toEqual([]);
    expect(list.at(-1)).toEqual({ type: 'stop', reason: 'tool_calls' });
  });
});

describe('Gemini streaming', () => {
  it('the request: streamGenerateContent?alt=sse with the model encoded, x-goog-api-key, parametersJsonSchema tools, model parts with the signature on its call, then one user content of functionResponse parts and the guidance', async () => {
    const request = history({ role: 'assistant', text: 'Checking.', calls: [
      { id: 'c1', name: 'context', input: {}, signature: 'sig-0' },
      { id: 'd1', name: 'deleteItems', input: { itemIds: ['v1'] } },
    ] });
    const requests = await sent(gemini, request);
    expect(requests).toHaveLength(1);
    const [r] = requests;
    expect(r.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gem%2Fx:streamGenerateContent?alt=sse');
    expect(r.headers).toMatchObject(t21Headers(gemini));
    expect(r.headers['x-goog-api-key']).toBe('gk-1');
    expect(r.body.tools).toEqual([{ functionDeclarations: [{ name: TOOL.name, description: TOOL.description, parametersJsonSchema: TOOL.inputSchema }] }]);
    expect('parameters' in r.body.tools[0].functionDeclarations[0]).toBe(false);
    expect(r.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Clean up the clip.' }] },
      { role: 'model', parts: [
        { text: 'Checking.' },
        { functionCall: { id: 'c1', name: 'context', args: {} }, thoughtSignature: 'sig-0' },
        { functionCall: { id: 'd1', name: 'deleteItems', args: { itemIds: ['v1'] } } },
      ] },
      { role: 'user', parts: [
        { functionResponse: { id: 'c1', name: 'context', response: RESULT } },
        { functionResponse: { id: 'd1', name: 'deleteItems', response: SKIPPED } },
        { text: 'Keep the title.' },
      ] },
    ]);
  });

  it('events: whole function calls in one chunk give toolStart then toolEnd with the signature; a call with no id gets one stable id (D-c); usage, then stop tool_calls', async () => {
    const sse = dataLines(
      parts([{ text: 'Caf' }]), parts([{ text: 'é' }]),
      parts([
        { functionCall: { id: 'g1', name: 'deleteItems', args: { itemIds: ['v1'] } }, thoughtSignature: 'sig-A' },
        { functionCall: { name: 'context', args: {} } },
      ], 'STOP', { promptTokenCount: 30, candidatesTokenCount: 11 }));
    // toolInput, if the adapter sends any, is not pinned here (the brief names toolStart then toolEnd).
    const list = (await events(gemini, sse)).filter(e => e.type !== 'toolInput');
    expect(list.slice(0, 4)).toEqual([
      { type: 'text', text: 'Caf' },
      { type: 'text', text: 'é' },
      { type: 'toolStart', id: 'g1', name: 'deleteItems' },
      { type: 'toolEnd', id: 'g1', input: { itemIds: ['v1'] }, signature: 'sig-A' },
    ]);
    const [start, end] = list.slice(4, 6);
    expect(start).toMatchObject({ type: 'toolStart', name: 'context' });
    const made = (start as { id: string }).id;
    expect(typeof made === 'string' && made.length > 0 && made !== 'g1').toBe(true);
    expect(end).toEqual({ type: 'toolEnd', id: made, input: {} });
    expect(list.slice(6)).toEqual([{ type: 'usage', input: 30, output: 11 }, { type: 'stop', reason: 'tool_calls' }]);
  });

  it('a call in one chunk, then the finishReason in a later chunk with an empty text part: toolStart, toolEnd with the signature, usage, then stop tool_calls (review ruling B)', async () => {
    const sse = dataLines(
      parts([{ functionCall: { id: 'g1', name: 'context', args: {} }, thoughtSignature: 'sig-B' }]),
      parts([{ text: '' }], 'STOP', { promptTokenCount: 5, candidatesTokenCount: 2 }));
    // toolInput is not pinned, as in the test above; an empty text event is allowed.
    const list = (await events(gemini, sse)).filter(e => e.type !== 'toolInput' && !(e.type === 'text' && e.text === ''));
    expect(list).toEqual([
      { type: 'toolStart', id: 'g1', name: 'context' },
      { type: 'toolEnd', id: 'g1', input: {}, signature: 'sig-B' },
      { type: 'usage', input: 5, output: 2 },
      { type: 'stop', reason: 'tool_calls' },
    ]);
  });
});

describe('shared behaviour', () => {
  it('arguments that are not valid JSON reach toolEnd as the raw string (OpenAI and Anthropic; D-d, row 27)', async () => {
    const fromOpenai = await events(openai, dataLines(chunk(fragment(0, { id: 'd1', name: 'deleteItems' })), chunk(fragment(0, { arguments: '{"itemIds":[' })), chunk({}, 'tool_calls'), '[DONE]'));
    expect(fromOpenai.filter(e => e.type === 'toolEnd')).toEqual([{ type: 'toolEnd', id: 'd1', input: '{"itemIds":[' }]);
    const fromAnthropic = await events(anthropic, named(START, ...toolBlock(0, 'd1', 'deleteItems', '{"itemIds":['), { type: 'message_delta', delta: {} }, { type: 'message_stop' }));
    expect(fromAnthropic.filter(e => e.type === 'toolEnd')).toEqual([{ type: 'toolEnd', id: 'd1', input: '{"itemIds":[' }]);
  });

  it('a 401 rejects with the ProviderError runTurn gives for the same response: same status and message (D-f)', async () => {
    const answer = { error: { message: 'Incorrect API key provided.' } };
    for (const target of TARGETS) {
      const rec = recorder(target, [{ status: 401, json: answer }]);
      const error = await collect(streamProvider(target, rec.fetcher), SIMPLE).then(() => null, (e: unknown) => e);
      const expected: ProviderError = await runOne(target, { user: 'x' }, async () => new Response(JSON.stringify(answer), { status: 401 })).catch((e: ProviderError) => e) as ProviderError;
      expect(error, target.protocol).toBeInstanceOf(ProviderError);
      expect((error as ProviderError).status, target.protocol).toBe(401);
      expect((error as ProviderError).message, target.protocol).toBe(expected.message);
    }
  });

  it('a rejected fetch gives runTurn\'s "Could not reach" message; with a pre-aborted signal the fetch\'s own error is rethrown (D-f)', async () => {
    for (const target of TARGETS) {
      const down = new TypeError('Failed to fetch');
      const rec = recorder(target, [{ fail: down }]);
      const error = await collect(streamProvider(target, rec.fetcher), SIMPLE).then(() => null, (e: unknown) => e);
      const expected = await runOne(target, { user: 'x' }, async () => { throw down; }).catch((e: Error) => e) as Error;
      expect(error, target.protocol).toBeInstanceOf(ProviderError);
      expect((error as Error).message, target.protocol).toBe(expected.message);
    }
    const controller = new AbortController();
    controller.abort();
    const down = new TypeError('Failed to fetch');
    const rec = recorder(openai, [{ fail: down }]);
    await expect(collect(streamProvider(openai, rec.fetcher), SIMPLE, controller.signal)).rejects.toBe(down);
  });

  it('an abort mid-stream ends the iteration with a rejection; until the abort the stream stays open (row 17)', async () => {
    const controller = new AbortController();
    const rec = recorder(openai, [{ sse: dataLines(chunk({ content: 'Hel' })), hold: true }]);
    const provider: ChatProvider = streamProvider(openai, rec.fetcher);
    const iterator = provider.stream(SIMPLE, controller.signal)[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: { type: 'text', text: 'Hel' } });
    let settled = false;
    const pending = iterator.next();
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    controller.abort();
    const outcome = await Promise.race([pending.then(() => 'resolved', () => 'rejected'), new Promise<string>(resolve => setTimeout(() => resolve('still pending 500 ms after abort'), 500))]);
    expect(outcome).toBe('rejected');
  });

  it('an early end is a ProviderError (OpenAI with no [DONE], Anthropic with no message_stop, Gemini with no finishReason); so is an Anthropic error event, with its message', async () => {
    const cut: [Target, string][] = [
      [openai, dataLines(chunk({ content: 'Caf' }))],
      [anthropic, named(START, { type: 'content_block_start', index: 0, content_block: { type: 'text' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Caf' } })],
      [gemini, dataLines(parts([{ text: 'Caf' }]))],
    ];
    for (const [target, sse] of cut) {
      const error = await events(target, sse).then(() => null, (e: unknown) => e);
      expect(error, target.protocol).toBeInstanceOf(ProviderError);
    }
    const overloaded = named(START, ...textBlock(0, 'Caf'), { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
    const error = await events(anthropic, overloaded).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as Error).message).toContain('Overloaded');
  });
});

describe('a loop turn through streamProvider', () => {
  const CHAT_MODEL: { connection: Connection; model: string } = { connection: { id: 'c', label: 'Mine', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' }, model: 'gpt-x' };
  async function loopTurn(target: Target, replies: string[]) {
    const rec = recorder(target, replies.map(sse => ({ sse })));
    const calls: Call[] = [];
    const executor: ToolExecutor = { execute: async (call: Call) => { calls.push(call); return { success: true }; } };
    const result = await runTurn({
      model: CHAT_MODEL, provider: streamProvider(target, rec.fetcher), executor, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
      messages: [{ role: 'user', text: 'Delete the clip.' }],
    });
    return { result, calls, requests: rec.requests };
  }

  it('OpenAI: a deleteItems call runs, and the 2nd request carries its tool message; the turn ends done', async () => {
    const r = await loopTurn(openai, [
      dataLines(chunk(fragment(0, { id: 'd1', name: 'deleteItems' })), chunk(fragment(0, { arguments: '{"itemIds":["v1"]}' })), chunk({}, 'tool_calls'), '[DONE]'),
      dataLines(chunk({ content: 'Deleted the clip.' }, 'stop'), '[DONE]'),
    ]);
    expect(r.requests).toHaveLength(2);
    expect(r.result.stop).toBe('done');
    expect(r.calls).toEqual([expect.objectContaining({ callId: 'd1', toolName: 'deleteItems', input: { itemIds: ['v1'] } })]);
    const tool = r.requests[1].body.messages.find((m: { role: string }) => m.role === 'tool');
    expect(tool).toMatchObject({ role: 'tool', tool_call_id: 'd1' });
    expect(JSON.parse(tool.content)).toEqual({ success: true });
  });

  it('Gemini: the call\'s thoughtSignature comes back on the same part in the 2nd request (S1 (a), through the loop)', async () => {
    const r = await loopTurn(gemini, [
      dataLines(parts([{ functionCall: { id: 'g1', name: 'deleteItems', args: { itemIds: ['v1'] } }, thoughtSignature: 'sig-A' }], 'STOP')),
      dataLines(parts([{ text: 'Deleted.' }], 'STOP')),
    ]);
    expect(r.requests).toHaveLength(2);
    expect(r.result.stop).toBe('done');
    expect(r.requests[1].body.contents[1]).toEqual({ role: 'model', parts: [
      { functionCall: { id: 'g1', name: 'deleteItems', args: { itemIds: ['v1'] } }, thoughtSignature: 'sig-A' },
    ] });
    expect(r.requests[1].body.contents[2].parts[0].functionResponse).toMatchObject({ id: 'g1', name: 'deleteItems' });
  });
});

// T20 slice 3 (plan v2 §5.1, §5.2, §8.1, S19-S21): a missing count is 0 (notes l.53), and only OpenAI's own origin asks for
// usage with stream_options (Q2 (b)). Each row is red against commit 1's stubs at its first expect.
describe('slice 3: usage counts and stream_options', () => {
  it('S19 (notes l.53): Gemini, a chunk with usageMetadata but no candidatesTokenCount yields output 0', async () => {
    const list = await events(gemini, dataLines(parts([{ text: 'Hi.' }], 'STOP', { promptTokenCount: 9 })));
    expect(list.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', input: 9, output: 0 }]);
  });

  it('S20 (notes l.53): OpenAI, a usage chunk with no completion_tokens yields output 0', async () => {
    const list = await events(openai, dataLines(chunk({ content: 'Hi.' }, 'stop'), { choices: [], usage: { prompt_tokens: 9 } }, '[DONE]'));
    expect(list.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', input: 9, output: 0 }]);
  });

  it('S21 (Q2 (b)): an openai target at the Ollama base sends no stream_options; at https://api.openai.com/v1 it sends include_usage', async () => {
    const [local] = await sent({ ...openai, baseUrl: 'http://localhost:11434/v1' }, SIMPLE);
    expect('stream_options' in local.body).toBe(false);
    const [hosted] = await sent({ ...openai, baseUrl: 'https://api.openai.com/v1' }, SIMPLE);
    expect(hosted.body.stream_options).toEqual({ include_usage: true });
  });
});
