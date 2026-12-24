// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 4: streaming adapters for OpenAI, Anthropic and Gemini.
import { base, headers, MAX_TOKENS, originOf, ProviderError } from '../settings/protocols';
import type { Target } from '../settings/protocols';
import type { ChatEvent, ChatMessage, ChatProvider, ChatRequest } from './provider';

type SseEvent = { event?: string; data: string };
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
  for (;;) {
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
  }
}

// ---- request builders (history and tool list per protocol; D-a, D-b) ----
function openaiMessages(messages: ChatMessage[]): unknown[] {
  return messages.map(m => {
    if (m.role === 'user') return { role: 'user', content: m.text };
    if (m.role === 'tool') return { role: 'tool', tool_call_id: m.id, content: JSON.stringify(m.result) };
    return {
      role: 'assistant', content: m.text || null,
      ...(m.calls.length ? { tool_calls: m.calls.map(c => ({ id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } })) } : {}),
    };
  });
}
/** Anthropic folds a run of tool results, then the guidance text, into one user message (D-b). */
function anthropicMessages(messages: ChatMessage[]): unknown[] {
  const out: unknown[] = [];
  let results: unknown[] | null = null, texts: unknown[] = [];
  const flush = () => { if (results) { out.push({ role: 'user', content: [...results, ...texts] }); results = null; texts = []; } };
  for (const m of messages) {
    if (m.role === 'assistant') {
      flush();
      out.push({ role: 'assistant', content: [
        ...(m.text ? [{ type: 'text', text: m.text }] : []),
        ...m.calls.map(c => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
      ] });
    } else if (m.role === 'tool') { (results ??= []).push({ type: 'tool_result', tool_use_id: m.id, content: JSON.stringify(m.result) }); }
    else { results ??= []; texts.push({ type: 'text', text: m.text }); }
  }
  flush();
  return out;
}
/** Gemini folds the functionResponse parts, then the text, into one user content; the name comes from the call with that id (D-b). */
function geminiContents(messages: ChatMessage[]): unknown[] {
  const names = new Map<string, string>();
  for (const m of messages) if (m.role === 'assistant') for (const c of m.calls) names.set(c.id, c.name);
  const out: unknown[] = [];
  let responses: unknown[] | null = null, texts: unknown[] = [];
  const flush = () => { if (responses) { out.push({ role: 'user', parts: [...responses, ...texts] }); responses = null; texts = []; } };
  for (const m of messages) {
    if (m.role === 'assistant') {
      flush();
      out.push({ role: 'model', parts: [
        ...(m.text ? [{ text: m.text }] : []),
        ...m.calls.map(c => ({ functionCall: { id: c.id, name: c.name, args: c.input }, ...(c.signature ? { thoughtSignature: c.signature } : {}) })),
      ] });
    } else if (m.role === 'tool') { (responses ??= []).push({ functionResponse: { id: m.id, name: names.get(m.id) ?? '', response: m.result } }); }
    else { responses ??= []; texts.push({ text: m.text }); }
  }
  flush();
  return out;
}
function buildRequest(target: Target, request: ChatRequest): { url: string; body: unknown } {
  const b = base(target.baseUrl);
  if (target.protocol === 'anthropic') return {
    url: `${b}/v1/messages`,
    body: { model: target.model, max_tokens: MAX_TOKENS, stream: true, messages: anthropicMessages(request.messages),
      tools: request.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) },
  };
  if (target.protocol === 'gemini') return {
    url: `${b}/v1beta/models/${encodeURIComponent(target.model)}:streamGenerateContent?alt=sse`,
    body: { contents: geminiContents(request.messages),
      tools: [{ functionDeclarations: request.tools.map(t => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }] },
  };
  return {
    url: `${b}/chat/completions`,
    body: { model: target.model, stream: true, messages: openaiMessages(request.messages),
      tools: request.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) },
  };
}

// ---- event readers (SSE events to ChatEvents) ----
const earlyEnd = (url: string) => new ProviderError(`${originOf(url)} ended the response stream early.`);
/** OpenAI: content deltas are text; tool_calls are keyed by index; toolEnd for every open call at the first non-null
 *  finish_reason or at [DONE], in index order; [DONE] stops (lane A's choices on toolEnd and ids). */
async function* openaiEvents(src: AsyncGenerator<SseEvent>, url: string): AsyncGenerator<ChatEvent> {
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
        const entry = { id: tc.id ?? crypto.randomUUID(), name: tc.function?.name ?? '', args: '' };
        calls.set(i, entry); order.push(i);
        yield { type: 'toolStart', id: entry.id, name: entry.name };
      }
      const args = tc.function?.arguments;
      if (args !== undefined) { const c = calls.get(i)!; c.args += args; yield { type: 'toolInput', id: c.id, delta: args }; }
    }
    if (choice?.finish_reason != null) yield* flush();
    if (json.usage) yield { type: 'usage', input: json.usage.prompt_tokens, output: json.usage.completion_tokens };
  }
  if (!ended) throw earlyEnd(url);
}
/** Anthropic: input tokens from message_start (or message_delta); a tool_use block gives toolStart, input_json_delta
 *  joins the input, content_block_stop gives toolEnd; message_stop stops; an error event throws; ping is ignored (D-e). */
async function* anthropicEvents(src: AsyncGenerator<SseEvent>, url: string): AsyncGenerator<ChatEvent> {
  const blocks = new Map<number, { id: string; name: string; args: string; tool: boolean }>();
  let input = 0, hadCall = false, ended = false;
  for await (const { data } of src) {
    const json = JSON.parse(data);
    if (json.type === 'message_start') input = json.message?.usage?.input_tokens ?? input;
    else if (json.type === 'content_block_start') {
      const cb = json.content_block;
      if (cb?.type === 'tool_use') {
        const entry = { id: cb.id ?? crypto.randomUUID(), name: cb.name, args: '', tool: true };
        blocks.set(json.index, entry); hadCall = true;
        yield { type: 'toolStart', id: entry.id, name: entry.name };
      } else blocks.set(json.index, { id: '', name: '', args: '', tool: false });
    } else if (json.type === 'content_block_delta') {
      const d = json.delta;
      if (d?.type === 'text_delta') yield { type: 'text', text: d.text };
      else if (d?.type === 'input_json_delta') {
        const b = blocks.get(json.index);
        if (b) { b.args += d.partial_json; if (d.partial_json !== '') yield { type: 'toolInput', id: b.id, delta: d.partial_json }; }
      }
    } else if (json.type === 'content_block_stop') {
      const b = blocks.get(json.index);
      if (b?.tool) yield { type: 'toolEnd', id: b.id, input: parseInput(b.args) };
    } else if (json.type === 'message_delta') {
      if (json.usage) { input = json.usage.input_tokens ?? input; yield { type: 'usage', input, output: json.usage.output_tokens }; }
    } else if (json.type === 'message_stop') { yield { type: 'stop', reason: hadCall ? 'tool_calls' : 'end' }; ended = true; }
    else if (json.type === 'error') throw new ProviderError(String(json.error?.message ?? 'stream error'));
  }
  if (!ended) throw earlyEnd(url);
}
/** Gemini: each chunk's parts carry text and whole functionCalls (toolStart then toolEnd at once, with the signature);
 *  then usageMetadata gives usage and a finishReason stops (ruling B, design choice 2; a missing id gets a UUID, D-c). */
async function* geminiEvents(src: AsyncGenerator<SseEvent>, url: string): AsyncGenerator<ChatEvent> {
  let hadCall = false, ended = false;
  for await (const { data } of src) {
    const json = JSON.parse(data), cand = json.candidates?.[0];
    for (const part of cand?.content?.parts ?? []) {
      if (typeof part.text === 'string') yield { type: 'text', text: part.text };
      if (part.functionCall) {
        const fc = part.functionCall, id = fc.id ?? crypto.randomUUID();
        hadCall = true;
        yield { type: 'toolStart', id, name: fc.name };
        yield { type: 'toolEnd', id, input: fc.args ?? {}, ...(part.thoughtSignature ? { signature: part.thoughtSignature } : {}) };
      }
    }
    if (json.usageMetadata) yield { type: 'usage', input: json.usageMetadata.promptTokenCount, output: json.usageMetadata.candidatesTokenCount };
    if (cand?.finishReason) { yield { type: 'stop', reason: hadCall ? 'tool_calls' : 'end' }; ended = true; }
  }
  if (!ended) throw earlyEnd(url);
}
const EVENTS: Record<Target['protocol'], (src: AsyncGenerator<SseEvent>, url: string) => AsyncGenerator<ChatEvent>> = {
  openai: openaiEvents, anthropic: anthropicEvents, gemini: geminiEvents,
};

/** One streamed turn. The fetch call shape matches runTurn: a pre-aborted signal still calls fetch (design choice 4); a
 *  rejected fetch rethrows an abort as is, else throws runTurn's "Could not reach"; a non-ok response throws runTurn's
 *  detail; a read error (an abort mid-stream) passes through unchanged (D-f). */
async function* run(target: Target, fetcher: typeof fetch, request: ChatRequest, signal?: AbortSignal): AsyncGenerator<ChatEvent> {
  const { url, body } = buildRequest(target, request);
  let response: Response;
  try { response = await fetcher(url, { method: 'POST', headers: headers(target), body: JSON.stringify(body), signal }); }
  catch (e) {
    if (signal?.aborted) throw e;
    throw new ProviderError(`Could not reach ${originOf(url)}. A local server must allow this page's origin (CORS); see the help section "Local model servers".`);
  }
  if (!response.ok) {
    const detail = await response.json().then((j: any) => j?.error?.message ?? j?.message ?? '', () => '');
    throw new ProviderError(`${originOf(url)} answered ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`, response.status);
  }
  const stream = response.body;
  if (!stream) throw earlyEnd(url);
  yield* EVENTS[target.protocol](sse(stream), url);
}

export function streamProvider(target: Target, fetcher: typeof fetch = fetch): ChatProvider {
  return { stream: (request, signal) => run(target, fetcher, request, signal) };
}
