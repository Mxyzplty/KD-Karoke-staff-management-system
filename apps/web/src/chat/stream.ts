// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 4: streaming adapters for OpenAI, Anthropic and Gemini.
import { base, headers, originOf, ProviderError } from '../settings/protocols';
import type { Target } from '../settings/protocols';
import { userParts } from './attachments';
import { cachedSystem, markCache } from './cache';
import { answerError, callIds, ChatProviderError, checked } from './errors';
import { imagePart, pictureParts, splitImages } from './images';
import { CHAT_MAX_TOKENS, isRecord, sendable } from './outgoing';
import type { ChatEvent, ChatMessage, ChatProvider, ChatRequest, SentMessage, TokenUsage } from './provider';
import { addState, REQUEST_LIMIT, TOO_LARGE } from './snapshot';
import { SYSTEM_TEXT } from './system';

export type SseEvent = { event?: string; data: string };
/** Joined tool-call text: empty is {}, invalid JSON goes out as the raw string, otherwise the parsed value (D-d). */
const parseInput = (text: string): unknown => {
  if (text === '') return {};
  try { return JSON.parse(text); } catch { return text; }
};

/** WHATWG SSE: CRLF, LF or CR line ends (a trailing \r is held for the next chunk), one TextDecoder so a split character
 *  survives, `:` comment lines ignored, one space after the colon stripped, data lines joined with \n, empty line dispatches. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = '', event: string | undefined, data: string[] = [];
  const dispatch = (): SseEvent | undefined => {
    const out = data.length ? { event, data: data.join('\n') } : undefined;
    event = undefined; data = [];
    return out;
  };
  const take = (line: string): SseEvent | undefined => {
    if (line === '') return dispatch();
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    return undefined;
  };
  try { for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    let start = 0;
    for (let i = 0; i < buffer.length; i++) {
      const c = buffer.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      if (c === 13 && i === buffer.length - 1 && !done) break; // hold a possible \r\n until the next chunk or EOF
      const line = buffer.slice(start, i);
      if (c === 13 && buffer.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
      const emit = take(line);
      if (emit) yield emit;
    }
    buffer = buffer.slice(start);
    if (done) break;
  } } finally { reader.cancel().catch(() => {}); } // a reply that fails or is left early closes its connection
}

// ---- request builders (history and tool list per protocol; D-a, D-b) ----
/** OpenAI: a tool message holds text only, so the pictures of a run of tool results follow it in one user message. A user message
 *  right after a user message is joined to it: some chat templates refuse two in a row. */
function openaiMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let pictures: unknown[] = [];
  const flush = () => { if (pictures.length) { out.push({ role: 'user', content: pictures }); pictures = []; } };
  const addUser = (content: string | unknown[]) => {
    const last = out.at(-1) as { role: string; content: string | unknown[] } | undefined;
    if (last?.role !== 'user') out.push({ role: 'user', content });
    else if (typeof last.content === 'string' && typeof content === 'string') last.content += `\n\n${content}`;
    else last.content = [last.content, content].flatMap(c => typeof c === 'string' ? [{ type: 'text', text: c }] : c);
  };
  for (const m of messages) {
    if (m.role === 'tool') {
      const { result, images } = splitImages(m.result);
      out.push({ role: 'tool', tool_call_id: m.id, content: JSON.stringify(result) });
      pictures.push(...pictureParts('openai', m.id, images));
      continue;
    }
    flush();
    if (m.role === 'user') addUser(m.attachments ? userParts('openai', m) : m.text);
    else out.push({
      role: 'assistant', content: m.text || null,
      ...(m.calls.length ? { tool_calls: m.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
    });
  }
  flush();
  return out;
}
/** Only Anthropic's own server gets cache marks and its reasoning back; another compatible server gets the body as before (lane A, 23 Dec). */
const isAnthropic = (url: string) => originOf(url) === 'https://api.anthropic.com';
/** Anthropic folds a run of tool results, then the guidance text, into one user message (D-b); pictures stay in their own result.
 *  A reply of this turn with reasoning goes back as it came (`content`): the server checks that its blocks are whole and in order. */
function anthropicMessages(messages: SentMessage[]): unknown[] {
  const out: unknown[] = [];
  let results: unknown[] | null = null, texts: unknown[] = [];
  const flush = () => { if (results) { out.push({ role: 'user', content: [...results, ...texts] }); results = null; texts = []; } };
  for (const m of messages) {
    if (m.role === 'assistant') {
      flush();
      out.push({ role: 'assistant', content: m.content ?? [
        ...(m.text ? [{ type: 'text', text: m.text }] : []),
        ...m.calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
      ] });
    } else if (m.role === 'tool') {
      const { result, images } = splitImages(m.result), text = JSON.stringify(result);
      (results ??= []).push({ type: 'tool_result', tool_use_id: m.id, content: images.length ? [{ type: 'text', text }, ...images.map(image => imagePart('anthropic', image))] : text });
    }
    else { results ??= []; texts.push(...userParts('anthropic', m)); }
  }
  flush();
  return out;
}
/** Gemini folds the functionResponse parts, then their pictures, then the text, into one user content; the name comes from the call with that id (D-b). */
function geminiContents(messages: ChatMessage[]): unknown[] {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === 'assistant') for (const c of m.calls) names.set(c.id, c.name);
  const out: unknown[] = [];
  let responses: unknown[] | null = null, pictures: unknown[] = [], texts: unknown[] = [];
  const flush = () => { if (responses) { out.push({ role: 'user', parts: [...responses, ...pictures, ...texts] }); responses = null; pictures = []; texts = []; } };
  for (const m of messages) {
    if (m.role === 'assistant') {
      flush();
      out.push({ role: 'model', parts: [
        ...(m.text ? [{ text: m.text }] : []),
        ...m.calls.map(c => ({ functionCall: { id: c.id, name: c.name, args: c.input }, ...(c.signature ? { thoughtSignature: c.signature } : {}) })),
      ] });
    } else if (m.role === 'tool') {
      const { result, images } = splitImages(m.result);
      (responses ??= []).push({ functionResponse: { id: m.id, name: names.get(m.id) ?? '', response: result } });
      pictures.push(...pictureParts('gemini', m.id, images));
    }
    else { responses ??= []; texts.push(...userParts('gemini', m)); }
  }
  flush();
  return out;
}
/** The request's messages as one protocol has them, each with the state text that stands behind it. They are built in parts that end at
 *  a state, so a later message is never joined to an earlier part: that stays as the request before sent it. */
function withStates(protocol: Target['protocol'], { messages, kept, editorState }: ChatRequest, build: (messages: SentMessage[]) => unknown[]): unknown[] {
  const list = sendable(messages.map((m, i) => ({ ...m, ...kept?.[i] }))), out: unknown[] = [];
  let start = 0;
  for (const [i, m] of list.entries()) {
    const last = i === list.length - 1, state = last ? editorState : m.state;
    if (last || state !== undefined) { out.push(...addState(protocol, build(list.slice(start, i + 1)), state)); start = i + 1; }
  }
  return out;
}
function buildRequest(target: Target, request: ChatRequest): { url: string; body: unknown } {
  const b = base(target.baseUrl);
  if (target.protocol === 'anthropic') {
    const cache = isAnthropic(target.baseUrl), messages = withStates('anthropic', request, anthropicMessages);
    return {
      url: `${b}/v1/messages`,
      body: { model: target.model, max_tokens: CHAT_MAX_TOKENS, stream: true, system: cache ? cachedSystem(SYSTEM_TEXT) : SYSTEM_TEXT,
        messages: cache ? markCache(messages, request.editorState !== undefined) : messages,
        tools: request.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) },
    };
  }
  if (target.protocol === 'gemini') return {
    url: `${b}/v1beta/models/${encodeURIComponent(target.model)}:streamGenerateContent?alt=sse`,
    body: { systemInstruction: { parts: [{ text: SYSTEM_TEXT }] }, contents: withStates('gemini', request, geminiContents),
      tools: [{ functionDeclarations: request.tools.map(t => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }] },
  };
  return {
    url: `${b}/chat/completions`,
    body: { model: target.model, stream: true,
      // OpenAI sends usage only when asked (plan v2 §5.2, Q2 (b)); another compatible server gets the body as before.
      ...(originOf(target.baseUrl) === 'https://api.openai.com' ? { stream_options: { include_usage: true } } : {}),
      messages: [{ role: 'system', content: SYSTEM_TEXT }, ...withStates('openai', request, openaiMessages)],
      tools: request.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) },
  };
}

// ---- event readers (SSE events to ChatEvents) ----
const earlyEnd = (url: string) => new ChatProviderError('STREAM_DROPPED', `${originOf(url)} ended the response stream early.`);
/** OpenAI: content deltas are text; tool_calls are keyed by index; toolEnd for every open call at the first non-null
 *  finish_reason or at [DONE], in index order; [DONE] stops (lane A's choices on toolEnd and ids). */
async function* openaiEvents(src: AsyncGenerator<SseEvent>, url: string, own: (id: unknown) => string): AsyncGenerator<ChatEvent> {
  const calls = new Map<number, { id: string; name: string; args: string }>(), order: number[] = [];
  let finished = false, ended = false;
  function* flush(): Generator<ChatEvent> {
    if (finished) return;
    finished = true;
    for (const i of order.sort((a, b) => a - b)) { const c = calls.get(i)!; yield { type: 'toolEnd', id: c.id, input: parseInput(c.args) }; }
  }
  for await (const { data } of src) {
    if (data === '[DONE]') { yield* flush(); yield { type: 'stop', reason: order.length ? 'tool_calls' : 'end' }; ended = true; continue; }
    const json = JSON.parse(data), choice = json.choices?.[0], delta = choice?.delta;
    if (delta?.content) yield { type: 'text', text: delta.content };
    for (const tc of delta?.tool_calls ?? []) {
      const i = tc.index;
      if (!calls.has(i)) {
        const entry = { id: own(tc.id), name: tc.function?.name ?? '', args: '' };
        calls.set(i, entry); order.push(i);
        yield { type: 'toolStart', id: entry.id, name: entry.name };
      }
      const args = tc.function?.arguments;
      if (args !== undefined) { const c = calls.get(i)!; c.args += args; yield { type: 'toolInput', id: c.id, delta: args }; }
    }
    if (choice?.finish_reason != null) yield* flush();
    if (json.usage) yield { type: 'usage', input: json.usage.prompt_tokens ?? 0, output: json.usage.completion_tokens ?? 0 };
  }
  if (!ended) throw earlyEnd(url);
}
/** Anthropic: message_start gives the input counts at once, with output 0 (row 17), message_delta the output; a tool_use block gives toolStart, input_json_delta
 *  joins the input, content_block_stop gives toolEnd; message_stop stops; an error event throws; ping is ignored (D-e). A reply with
 *  reasoning from Anthropic's own server gives its whole content with the stop: thinking and signature joined from their deltas, any
 *  other block as received, and a call with our id and an object input, as its result and `sendable` have them. */
async function* anthropicEvents(src: AsyncGenerator<SseEvent>, url: string, own: (id: unknown) => string): AsyncGenerator<ChatEvent> {
  const blocks = new Map<number, { id: string; name: string; args: string; tool: boolean }>(), content = new Map<number, Record<string, any>>();
  const join = (index: number, key: string, delta: string) => { const block = content.get(index); if (block) block[key] = (block[key] ?? '') + delta; };
  let known: TokenUsage = { input: 0, output: 0 }, hadCall = false, ended = false;
  // The last known value of each count, never a sum: message_delta's counts are cumulative. A cache count the server never sent is left out.
  const usage = (sent: any, output: number): ChatEvent => {
    const cacheRead = sent.cache_read_input_tokens ?? known.cacheRead, cacheWrite = sent.cache_creation_input_tokens ?? known.cacheWrite;
    known = { input: sent.input_tokens ?? known.input, output, ...(cacheRead === undefined ? {} : { cacheRead }), ...(cacheWrite === undefined ? {} : { cacheWrite }) };
    return { type: 'usage', ...known };
  };
  for await (const { data } of src) {
    const json = JSON.parse(data);
    if (json.type === 'message_start') { if (json.message?.usage) yield usage(json.message.usage, 0); }
    else if (json.type === 'content_block_start') {
      const cb = json.content_block;
      if (cb?.type === 'tool_use') {
        const entry = { id: own(cb.id), name: cb.name, args: '', tool: true };
        blocks.set(json.index, entry); content.set(json.index, { ...cb, id: entry.id, input: {} }); hadCall = true;
        yield { type: 'toolStart', id: entry.id, name: entry.name };
      } else { blocks.set(json.index, { id: '', name: '', args: '', tool: false }); content.set(json.index, { ...cb }); }
    } else if (json.type === 'content_block_delta') {
      const d = json.delta;
      if (d?.type === 'text_delta') { join(json.index, 'text', d.text); yield { type: 'text', text: d.text }; }
      else if (d?.type === 'thinking_delta') join(json.index, 'thinking', d.thinking);
      else if (d?.type === 'signature_delta') join(json.index, 'signature', d.signature);
      else if (d?.type === 'input_json_delta') {
        const b = blocks.get(json.index);
        if (b) { b.args += d.partial_json; if (d.partial_json !== '') yield { type: 'toolInput', id: b.id, delta: d.partial_json }; }
      }
    } else if (json.type === 'content_block_stop') {
      const b = blocks.get(json.index);
      if (b?.tool) {
        const input = parseInput(b.args);
        if (isRecord(input)) content.get(json.index)!.input = input;
        yield { type: 'toolEnd', id: b.id, input };
      }
    } else if (json.type === 'message_delta') {
      if (json.usage) yield usage(json.usage, json.usage.output_tokens ?? known.output);
    } else if (json.type === 'message_stop') {
      // The server refuses a text of blanks only.
      const whole = [...content.values()].filter(block => block.type !== 'text' || block.text?.trim());
      const reasoned = isAnthropic(url) && whole.some(block => block.type === 'thinking' || block.type === 'redacted_thinking');
      yield { type: 'stop', reason: hadCall ? 'tool_calls' : 'end', ...(reasoned ? { content: whole } : {}) };
      ended = true;
    } else if (json.type === 'error') throw new ProviderError(String(json.error?.message ?? 'stream error'));
  }
  if (!ended) throw earlyEnd(url);
}
/** Gemini: each chunk's parts carry text and whole functionCalls (toolStart then toolEnd at once, with the signature);
 *  then usageMetadata gives usage and a finishReason stops (ruling B, design choice 2; a missing id gets a UUID, D-c). */
async function* geminiEvents(src: AsyncGenerator<SseEvent>, url: string, own: (id: unknown) => string): AsyncGenerator<ChatEvent> {
  let hadCall = false, ended = false;
  for await (const { data } of src) {
    const json = JSON.parse(data), cand = json.candidates?.[0];
    for (const part of cand?.content?.parts ?? []) {
      if (typeof part.text === 'string') yield { type: 'text', text: part.text };
      if (part.functionCall) {
        const fc = part.functionCall, id = own(fc.id);
        hadCall = true;
        yield { type: 'toolStart', id, name: fc.name };
        yield { type: 'toolEnd', id, input: fc.args ?? {}, ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}) };
      }
    }
    if (json.usageMetadata) yield { type: 'usage', input: json.usageMetadata.promptTokenCount ?? 0, output: (json.usageMetadata.candidatesTokenCount ?? 0) + (json.usageMetadata.thoughtsTokenCount ?? 0) };
    if (cand?.finishReason) { yield { type: 'stop', reason: hadCall ? 'tool_calls' : 'end' }; ended = true; }
  }
  if (!ended) throw earlyEnd(url);
}
const EVENTS: Record<Target['protocol'], (src: AsyncGenerator<SseEvent>, url: string, own: (id: unknown) => string) => AsyncGenerator<ChatEvent>> = {
  openai: openaiEvents, anthropic: anthropicEvents, gemini: geminiEvents,
};

/** One streamed turn. The fetch call shape matches runTurn: a pre-aborted signal still calls fetch (design choice 4); a
 *  rejected fetch rethrows an abort as is, else throws runTurn's "Could not reach"; a non-ok response throws runTurn's
 *  detail; an abort mid-stream passes through unchanged (D-f). Every failure is a ChatProviderError (errors.ts). */
async function* run(target: Target, fetcher: typeof fetch, request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ChatEvent> {
  const { url, body } = buildRequest(target, request), json = JSON.stringify(body);
  if (new TextEncoder().encode(json).length > REQUEST_LIMIT) throw new ChatProviderError('REQUEST_TOO_LARGE', TOO_LARGE, 413);
  let response: Response;
  try { response = await fetcher(url, { method: 'POST', headers: headers(target), body: json, signal }); }
  catch (e) {
    if (signal?.aborted) throw e;
    throw new ChatProviderError('PROVIDER_UNREACHABLE', `Could not reach ${originOf(url)}. A local server must allow this page's origin (CORS); see the help section "Local model servers".`);
  }
  if (!response.ok) throw answerError(target, url, response.status, await response.json().catch(() => null));
  const stream = response.body;
  if (!stream) throw earlyEnd(url);
  yield* EVENTS[target.protocol](checked(target, url, sse(stream), signal), url, callIds(request.messages));
}

export function streamProvider(target: Target, fetcher: typeof fetch = fetch): ChatProvider {
  return { stream: (request, signal) => run(target, fetcher, request, signal) };
}
