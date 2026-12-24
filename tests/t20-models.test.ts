// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3, the model list and the windows map (plan v2: lane E scratch `t20-slice3-plan-v2.md` §3.2, §5.6 and §8.1, M1-M7;
// ticket row 14, G7b). listModels runs through a recording fetcher, as tests/t20-stream.test.ts does; M6 uses the secret
// store's setup of tests/t21-providers.test.ts. Each test's first failing assertion is one commit 1's stubs cannot meet.
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { headers, listModels, ProviderError } from '../apps/web/src/settings/protocols';
import type { Target } from '../apps/web/src/settings/protocols';
import { readProviders, removeConnection, saveProviders } from '../apps/web/src/settings/providers';
import type { Connection } from '../apps/web/src/settings/providers';

const openai: Target = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1/', model: 'gpt-x', key: 'sk-1' };
const ollama: Target = { protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama' };
const openrouter: Target = { protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'or/a', key: 'or-1' };
const anthropic: Target = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'ak-1' };
const gemini: Target = { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gemini-x', key: 'gk-1' };

/** Records each request's url and headers, and answers it with the next JSON reply. */
function recorder(replies: { status?: number; json: unknown }[]) {
  const requests: { url: string; headers: Record<string, string> }[] = [];
  let next = 0;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    requests.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    const reply = replies[next++];
    if (!reply) throw new Error(`no scripted reply for request ${next}`);
    return new Response(JSON.stringify(reply.json), { status: reply.status ?? 200 });
  }) as unknown as typeof fetch;
  return { requests, fetcher };
}

describe('listModels (plan v2 §3.2)', () => {
  it('M1: openai, one GET {base}/models with the bearer key; names from data[].id, and from models[] by id or model', async () => {
    const rec = recorder([{ json: { data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] } }]);
    expect(await listModels(openai, rec.fetcher)).toEqual([{ model: 'gpt-a', window: null }, { model: 'gpt-b', window: null }]);
    expect(rec.requests.map(r => r.url)).toEqual(['https://api.openai.com/v1/models']);
    expect(rec.requests[0].headers).toEqual(headers(openai));
    expect(rec.requests[0].headers.authorization).toBe('Bearer sk-1');
    const local = recorder([{ json: { models: [{ model: 'llama3' }, { id: 'qwen' }] } }]);
    expect(await listModels(ollama, local.fetcher)).toEqual([{ model: 'llama3', window: null }, { model: 'qwen', window: null }]);
    expect(local.requests.map(r => r.url)).toEqual(['http://localhost:11434/v1/models']);
  });

  it('M2: anthropic, GET {base}/v1/models?limit=1000, then after_id=<last_id> while has_more; the key and version headers; names from both pages', async () => {
    const rec = recorder([
      { json: { data: [{ id: 'claude-a' }], has_more: true, first_id: 'claude-a', last_id: 'claude-a' } },
      { json: { data: [{ id: 'claude-b' }], has_more: false, first_id: 'claude-b', last_id: 'claude-b' } },
    ]);
    expect(await listModels(anthropic, rec.fetcher)).toEqual([{ model: 'claude-a', window: null }, { model: 'claude-b', window: null }]);
    expect(rec.requests.map(r => r.url)).toEqual(['https://api.anthropic.com/v1/models?limit=1000', 'https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a']);
    for (const r of rec.requests) expect(r.headers).toMatchObject({ 'x-api-key': 'ak-1', 'anthropic-version': '2023-06-01' });
  });

  it('M3: gemini, GET {base}/v1beta/models?pageSize=1000, then pageToken=<nextPageToken>; the models/ prefix is cut; an entry without generateContent is left out', async () => {
    const rec = recorder([
      { json: { models: [
        { name: 'models/gemini-a', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/embed-1', supportedGenerationMethods: ['embedContent'] },
      ], nextPageToken: 'page 2' } },
      { json: { models: [{ name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] }] } },
    ]);
    expect(await listModels(gemini, rec.fetcher)).toEqual([{ model: 'gemini-a', window: null }, { model: 'gemini-b', window: null }]);
    expect(rec.requests.map(r => r.url)).toEqual([
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=page%202',
    ]);
    for (const r of rec.requests) expect(r.headers).toMatchObject({ 'x-goog-api-key': 'gk-1' });
  });

  it('M4: a non-2xx answer rejects with a ProviderError that holds the status', async () => {
    const rec = recorder([{ status: 403, json: { error: { message: 'Missing bearer authentication.' } } }]);
    const error = await listModels(openai, rec.fetcher).then(value => value, (e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ status: 403 });
  });

  it('M5: windows per entry through windowOf: Gemini inputTokenLimit, OpenRouter context_length, none gives null', async () => {
    const google = recorder([{ json: { models: [{ name: 'models/gemini-a', inputTokenLimit: 1048576, supportedGenerationMethods: ['generateContent'] }] } }]);
    expect(await listModels(gemini, google.fetcher)).toEqual([{ model: 'gemini-a', window: 1048576 }]);
    const router = recorder([{ json: { data: [{ id: 'or/a', context_length: 131072 }, { id: 'or/b' }] } }]);
    expect(await listModels(openrouter, router.fetcher)).toEqual([{ model: 'or/a', window: 131072 }, { model: 'or/b', window: null }]);
  });

  it('M7 (lane A 05:14, item 2): anthropic, max_input_tokens 200000 gives window 200000; max_input_tokens null gives null', async () => {
    const rec = recorder([{ json: { data: [{ id: 'claude-a', max_input_tokens: 200000, max_tokens: 64000 }, { id: 'claude-b', max_input_tokens: null }], has_more: false } }]);
    expect(await listModels(anthropic, rec.fetcher)).toEqual([{ model: 'claude-a', window: 200000 }, { model: 'claude-b', window: null }]);
  });
});

describe('the windows map (plan v2 §5.6)', () => {
  // tests/t21-providers.test.ts:13 and :139-142: the secrets database is cleared, and the settings row lives in a Map.
  const clearSecrets = () => new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase('cutframe-secrets'); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
  const rows = new Map<string, unknown>();
  const store = { row: async (_t: string, id: string) => rows.get(id), putRow: async (_t: string, row: { id: string }) => { rows.set(row.id, row); } } as any;
  beforeEach(async () => { rows.clear(); await clearSecrets(); });

  it('M6: removeConnection drops that connection\'s windows keys and keeps the others\'', async () => {
    const c1: Connection = { id: 'c1', label: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' };
    const c10: Connection = { id: 'c10', label: 'Ollama', protocol: 'openai', baseUrl: 'http://localhost:11434/v1' };
    const key = (connection: string, model: string) => JSON.stringify([connection, model]);
    await saveProviders(store, { connections: [c1, c10], fallback: null, jobs: {}, speech: 'local',
      windows: { [key('c1', 'a')]: 1000, [key('c1', 'b')]: 2000, [key('c10', 'a')]: 3000 } });
    const next = await removeConnection(store, 'c1');
    expect(next.windows).toEqual({ [key('c10', 'a')]: 3000 });
    expect((await readProviders(store)).windows).toEqual({ [key('c10', 'a')]: 3000 });
    expect(next.connections).toEqual([c10]);
  });
});
