// SPDX-License-Identifier: AGPL-3.0-only
// T21 the three model protocols (ticket "Providers" (1)): OpenAI-compatible chat completions, Anthropic Messages, Gemini.
// One non-streaming turn each, with or without the Test tool. The streaming chat of T20 is built on the same request shapes.
export type Protocol = 'openai' | 'anthropic' | 'gemini';
export type Target = { protocol: Protocol; baseUrl: string; model: string; key?: string };
export type Turn = { system?: string; user: string; maxTokens?: number; tool?: boolean };
/** cut: true when the provider ended the answer before its end (why: UNFINISHED), false when it says the answer is whole, absent when it sends no stop value. */
export type Answer = { text: string; toolCalled: boolean; model: string; input: number; output: number; cut?: boolean };

/** The Test tool: one optional parameter, because Gemini refuses an object schema with no properties. */
const PING = { name: 'ping', description: 'Reports that tool calling works.', parameters: { type: 'object', properties: { ok: { type: 'boolean', description: 'Always true.' } } } };
/** Anthropic's required output cap for T21's Test. T20's chat has its own, CHAT_MAX_TOKENS (chat/outgoing.ts; lane A, 23 Dec). */
export const MAX_TOKENS = 4096;
export const base = (url: string) => url.trim().replace(/\/+$/, '');
export const originOf = (url: string) => new URL(url).origin;
export const headers = (t: Target): Record<string, string> => {
  const json = { 'content-type': 'application/json' };
  if (t.protocol === 'anthropic') return { ...json, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true', ...(t.key ? { 'x-api-key': t.key } : {}) };
  if (t.protocol === 'gemini') return { ...json, ...(t.key ? { 'x-goog-api-key': t.key } : {}) };
  return { ...json, ...(t.key ? { authorization: `Bearer ${t.key}` } : {}) };
};
export function turnRequest(t: Target, turn: Turn): { url: string; init: RequestInit } {
  const send = (url: string, body: unknown) => ({ url, init: { method: 'POST', headers: headers(t), body: JSON.stringify(body) } });
  if (t.protocol === 'anthropic') return send(`${base(t.baseUrl)}/v1/messages`, {
    model: t.model, max_tokens: turn.maxTokens ?? MAX_TOKENS, ...(turn.system ? { system: turn.system } : {}), messages: [{ role: 'user', content: turn.user }],
    ...(turn.tool ? { tools: [{ name: PING.name, description: PING.description, input_schema: PING.parameters }] } : {}) });
  if (t.protocol === 'gemini') return send(`${base(t.baseUrl)}/v1beta/models/${encodeURIComponent(t.model)}:generateContent`, {
    ...(turn.system ? { systemInstruction: { parts: [{ text: turn.system }] } } : {}), contents: [{ role: 'user', parts: [{ text: turn.user }] }],
    ...(turn.tool ? { tools: [{ functionDeclarations: [PING] }] } : {}) });
  return send(`${base(t.baseUrl)}/chat/completions`, {
    model: t.model, stream: false, messages: [...(turn.system ? [{ role: 'system', content: turn.system }] : []), { role: 'user', content: turn.user }],
    ...(turn.tool ? { tools: [{ type: 'function', function: PING }] } : {}) });
}
/** The stop values of an answer that ended before its end, from the three providers' API references (read 23 Dec 2026): by value, as no two protocols give one value two meanings. They are every Gemini finishReason but STOP and the image ones. */
export const UNFINISHED: Record<string, 'limit' | 'window' | 'refused' | 'badCall' | 'other'> = {
  length: 'limit', max_tokens: 'limit', MAX_TOKENS: 'limit', CONTINUATION: 'limit', model_context_window_exceeded: 'window',
  refusal: 'refused', content_filter: 'refused', SAFETY: 'refused', RECITATION: 'refused', BLOCKLIST: 'refused', PROHIBITED_CONTENT: 'refused', SPII: 'refused', ESCALATION: 'refused',
  MALFORMED_FUNCTION_CALL: 'badCall', UNEXPECTED_TOOL_CALL: 'badCall',
  LANGUAGE: 'other', OTHER: 'other', TOO_MANY_TOOL_CALLS: 'other', MISSING_THOUGHT_SIGNATURE: 'other', MALFORMED_RESPONSE: 'other', PUP_LIMITED_DISABLED: 'other',
};
const cutBy = (stop: string | undefined): { cut?: boolean } => stop ? { cut: !!UNFINISHED[stop] } : {};
/** The model didn't finish: the provider's stop value decides; only when none came, an output that reaches the limit counts as cut. */
export const unfinished = (answer: { cut?: boolean; output?: number }, limit: number) => answer.cut ?? (answer.output ?? 0) >= limit;
export function readAnswer(t: Target, json: any): Answer {
  if (t.protocol === 'anthropic') {
    const blocks: any[] = json?.content ?? [];
    return { text: blocks.filter(b => b.type === 'text').map(b => b.text).join(''), toolCalled: blocks.some(b => b.type === 'tool_use'), model: json?.model ?? t.model, input: json?.usage?.input_tokens ?? 0, output: json?.usage?.output_tokens ?? 0, ...cutBy(json?.stop_reason) };
  }
  if (t.protocol === 'gemini') {
    const parts: any[] = json?.candidates?.[0]?.content?.parts ?? [];
    return { text: parts.filter(p => typeof p.text === 'string').map(p => p.text).join(''), toolCalled: parts.some(p => p.functionCall), model: json?.modelVersion ?? t.model, input: json?.usageMetadata?.promptTokenCount ?? 0, output: (json?.usageMetadata?.candidatesTokenCount ?? 0) + (json?.usageMetadata?.thoughtsTokenCount ?? 0), ...cutBy(json?.candidates?.[0]?.finishReason) };
  }
  const message = json?.choices?.[0]?.message;
  return { text: typeof message?.content === 'string' ? message.content : '', toolCalled: !!message?.tool_calls?.length, model: json?.model ?? t.model, input: json?.usage?.prompt_tokens ?? 0, output: json?.usage?.completion_tokens ?? 0, ...cutBy(json?.choices?.[0]?.finish_reason) };
}
/** The model-listing request and where each server reports the context window (OpenRouter, vLLM, LM Studio, llama.cpp, Anthropic, Gemini). */
const windowRequest = (t: Target) => t.protocol === 'gemini' ? `${base(t.baseUrl)}/v1beta/models/${encodeURIComponent(t.model)}`
  : t.protocol === 'anthropic' ? `${base(t.baseUrl)}/v1/models/${encodeURIComponent(t.model)}` : `${base(t.baseUrl)}/models`;
const windowOf = (entry: any): number | null => {
  const found = entry?.inputTokenLimit ?? entry?.max_input_tokens ?? entry?.context_window ?? entry?.context_length ?? entry?.top_provider?.context_length ?? entry?.max_model_len ?? entry?.max_context_length ?? entry?.meta?.n_ctx_train;
  return typeof found === 'number' ? found : null;
};
/** Null when the server does not report one: OpenAI's own listing has no such field. */
export async function contextWindow(t: Target, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<number | null> {
  try {
    const response = await fetcher(windowRequest(t), { headers: headers(t), signal });
    if (!response.ok) return null;
    const json = await response.json();
    return windowOf(t.protocol === 'openai' ? (json?.data ?? json?.models ?? []).find((m: any) => m.id === t.model || m.model === t.model) : json);
  } catch { return null; }
}
/** T20 slice 3 (plan v2 §3.2): the connection's models, each with its window where the listing reports one (windowOf). */
export async function listModels(t: Target, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<{ model: string; window: number | null }[]> {
  const get = async (url: string): Promise<any> => {
    let response: Response;
    try { response = await fetcher(url, { headers: headers(t), signal }); }
    catch (e) { if (signal?.aborted) throw e; throw new ProviderError(`Could not reach ${originOf(url)}.`); }
    if (!response.ok) throw new ProviderError(`${originOf(url)} answered ${response.status}`, response.status);
    return response.json();
  };
  const entry = (model: string, item: any) => ({ model, window: windowOf(item) });
  if (t.protocol === 'anthropic') {
    // The API reference: limit 1 to 1000; page on with after_id = last_id while has_more.
    const out: { model: string; window: number | null }[] = [], first = `${base(t.baseUrl)}/v1/models?limit=1000`;
    for (let url = first; ;) {
      const json = await get(url);
      for (const item of json?.data ?? []) out.push(entry(item.id, item));
      if (!json?.has_more || !json?.last_id) return out;
      url = `${first}&after_id=${encodeURIComponent(json.last_id)}`;
    }
  }
  if (t.protocol === 'gemini') {
    // models.list: pageSize at most 1000; nextPageToken is left out on the last page. Names are `models/{model}`.
    const out: { model: string; window: number | null }[] = [], first = `${base(t.baseUrl)}/v1beta/models?pageSize=1000`;
    for (let url = first; ;) {
      const json = await get(url);
      for (const item of json?.models ?? []) if (item.supportedGenerationMethods?.includes('generateContent')) out.push(entry(String(item.name).replace(/^models\//, ''), item));
      if (!json?.nextPageToken) return out;
      url = `${first}&pageToken=${encodeURIComponent(json.nextPageToken)}`;
    }
  }
  const json = await get(`${base(t.baseUrl)}/models`);
  return (json?.data ?? json?.models ?? []).map((item: any) => entry(item.id ?? item.model, item));
}
export class ProviderError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = 'ProviderError'; }
}
/** One turn. A rejected fetch has no status: the browser blocked it (CORS, private network) or nothing answered. */
export async function runTurn(t: Target, turn: Turn, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<Answer> {
  const { url, init } = turnRequest(t, turn);
  let response: Response;
  try { response = await fetcher(url, { ...init, signal }); }
  catch (e) { if (signal?.aborted) throw e; throw new ProviderError(`Could not reach ${originOf(url)}. A local server must allow this page's origin (CORS); see the help section "Local model servers".`); }
  if (!response.ok) {
    const detail = await response.json().then((j: any) => j?.error?.message ?? j?.message ?? '', () => '');
    throw new ProviderError(`${originOf(url)} answered ${response.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`, response.status);
  }
  return readAnswer(t, await response.json());
}
export type TestResult = { ok: true; model: string; tools: boolean; contextWindow: number | null } | { ok: false; message: string };
/** The Test button: one minimal tool-calling request, then the model name, whether tools work and the context window. */
export async function testTarget(t: Target, fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<TestResult> {
  try {
    const answer = await runTurn(t, { user: 'Call the ping tool.', maxTokens: 64, tool: true }, fetcher, signal);
    return { ok: true, model: answer.model, tools: answer.toolCalled, contextWindow: await contextWindow(t, fetcher, signal) };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}
