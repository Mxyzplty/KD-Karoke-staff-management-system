// SPDX-License-Identifier: AGPL-3.0-only
// T20, pictures in the model request: an image block of a tool result leaves the JSON and goes as the provider's own picture part.
// Shapes from the providers' pages: OpenAI chat completions `image_url` in a user message (a `tool` message holds text only), Anthropic
// `image` inside `tool_result.content`, Gemini `inlineData` after every `functionResponse` part. No network: a recording fetcher.
import { describe, expect, it } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { imagePart, splitImages } from '../apps/web/src/chat/images';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import { contextOf, type Conversation, type StoredTurn } from '../apps/web/src/chat/store';
import { streamProvider } from '../apps/web/src/chat/stream';
import { SYSTEM_TEXT } from '../apps/web/src/chat/system';
import type { Target } from '../apps/web/src/settings/protocols';

type Protocol = 'openai' | 'anthropic' | 'gemini';
const TARGET: Record<Protocol, Target> = {
  openai: { protocol: 'openai', baseUrl: 'https://api.openai.com/v1/', model: 'gpt-x', key: 'sk-1' },
  anthropic: { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'ak-1' },
  gemini: { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'gk-1' },
};
/** The shortest reply each reader accepts. */
const REPLY: Record<Protocol, string> = {
  openai: 'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  anthropic: 'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  gemini: 'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
};
/** The body's own bytes, without Anthropic's cache marks (t20-cache.test.ts reads those). */
async function bodyOf(protocol: Protocol, messages: ChatMessage[]): Promise<string> {
  let body = '';
  const fetcher = (async (_url: unknown, init?: RequestInit) => { body = String(init?.body); return new Response(REPLY[protocol], { status: 200 }); }) as typeof fetch;
  for await (const _event of streamProvider(TARGET[protocol], fetcher).stream({ messages, tools: [] })) { /* read to the end */ }
  return body.replaceAll(',"cache_control":{"type":"ephemeral"}', '');
}

const image = (base64: string, mimeType = 'image/jpeg') => ({ type: 'image', mimeType, base64 });
const caption = (text: string) => ({ type: 'text', text });
const marker = (n: number) => ({ type: 'text', text: `[frame ${n}: see the attached picture]` });
const call = (id: string, name: string) => ({ id, name, input: {} });
/** A run with one picture result, then a run with two: c2 holds two pictures, c3 one. */
const one: ToolResult = { success: true, content: [caption('0 s'), image('AAAA')] };
const two: ToolResult = { success: true, frames: 2, content: [caption('1 s'), image('BBBB'), caption('2 s'), image('CCCC', 'image/png')] };
const three: ToolResult = { success: true, content: [image('DDDD', 'image/webp')] };
const HISTORY: ChatMessage[] = [
  { role: 'user', text: 'Look' }, { role: 'assistant', text: '', calls: [call('c1', 'captureFrame')] }, { role: 'tool', id: 'c1', result: one },
  { role: 'assistant', text: 'Seen.', calls: [] }, { role: 'user', text: 'Again' },
  { role: 'assistant', text: '', calls: [call('c2', 'captureFrame'), call('c3', 'viewMaskFrame')] },
  { role: 'tool', id: 'c2', result: two }, { role: 'tool', id: 'c3', result: three }, { role: 'user', text: 'Go on' },
];
const bare1 = { success: true, content: [caption('0 s'), marker(1)] };
const bare2 = { success: true, frames: 2, content: [caption('1 s'), marker(1), caption('2 s'), marker(2)] };
const bare3 = { success: true, content: [marker(1)] };
const label = (id: string) => `Pictures of tool call ${id}, in order:`;

describe('one picture as each provider takes it', () => {
  it('imagePart: an OpenAI data URL, an Anthropic base64 source, Gemini inline data', () => {
    const picture = { mimeType: 'image/png', base64: 'QUJD' };
    expect(imagePart('openai', picture)).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
    expect(imagePart('anthropic', picture)).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } });
    expect(imagePart('gemini', picture)).toEqual({ inlineData: { mimeType: 'image/png', data: 'QUJD' } });
  });
});

describe('splitImages', () => {
  it('takes the pictures out in order and leaves a numbered marker where each one was; the stored result is not changed', () => {
    const before = structuredClone(two);
    expect(splitImages(two)).toEqual({ result: bare2, images: [{ mimeType: 'image/jpeg', base64: 'BBBB' }, { mimeType: 'image/png', base64: 'CCCC' }] });
    expect(two).toEqual(before);
  });
  it('gives back the same result object when it holds no picture', () => {
    for (const result of [{ success: true }, { success: true, content: 'a guide' }, { success: true, content: [caption('x')] }, { success: true, content: [{ type: 'image' }] }] as ToolResult[]) {
      const split = splitImages(result);
      expect(split.result).toBe(result);
      expect(split.images).toEqual([]);
    }
  });
});

describe('the request body with one and with two picture results', () => {
  it('OpenAI: every tool message keeps a string; the pictures follow the whole run in one user message with a list of parts', async () => {
    const url = (type: string, data: string) => ({ type: 'image_url', image_url: { url: `data:${type};base64,${data}` } });
    const asked = (id: string, name: string) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    const [system, ...messages] = JSON.parse(await bodyOf('openai', HISTORY)).messages;
    expect(system).toEqual({ role: 'system', content: SYSTEM_TEXT });
    expect(messages).toEqual([
      { role: 'user', content: 'Look' },
      { role: 'assistant', content: null, tool_calls: [asked('c1', 'captureFrame')] },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify(bare1) },
      { role: 'user', content: [caption(label('c1')), url('image/jpeg', 'AAAA')] },
      { role: 'assistant', content: 'Seen.' },
      { role: 'user', content: 'Again' },
      { role: 'assistant', content: null, tool_calls: [asked('c2', 'captureFrame'), asked('c3', 'viewMaskFrame')] },
      { role: 'tool', tool_call_id: 'c2', content: JSON.stringify(bare2) },
      { role: 'tool', tool_call_id: 'c3', content: JSON.stringify(bare3) },
      { role: 'user', content: [caption(label('c2')), url('image/jpeg', 'BBBB'), url('image/png', 'CCCC'), caption(label('c3')), url('image/webp', 'DDDD'), caption('Go on')] },
    ]);
    // A run that ends the request: its pictures are the last message.
    expect(JSON.parse(await bodyOf('openai', HISTORY.slice(0, 3))).messages.at(-1)).toEqual({ role: 'user', content: [caption(label('c1')), url('image/jpeg', 'AAAA')] });
  });
  it('Anthropic: the pictures stand inside their own tool_result, after its JSON', async () => {
    const picture = (media_type: string, data: string) => ({ type: 'image', source: { type: 'base64', media_type, data } });
    const messages = JSON.parse(await bodyOf('anthropic', HISTORY)).messages;
    expect(messages[2]).toEqual({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [caption(JSON.stringify(bare1)), picture('image/jpeg', 'AAAA')] }] });
    expect(messages.at(-1)).toEqual({ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c2', content: [caption(JSON.stringify(bare2)), picture('image/jpeg', 'BBBB'), picture('image/png', 'CCCC')] },
      { type: 'tool_result', tool_use_id: 'c3', content: [caption(JSON.stringify(bare3)), picture('image/webp', 'DDDD')] },
      caption('Go on'),
    ] });
  });
  it('Gemini: the pictures follow every functionResponse part of the same user content, before the text', async () => {
    const picture = (mimeType: string, data: string) => ({ inlineData: { mimeType, data } });
    const contents = JSON.parse(await bodyOf('gemini', HISTORY)).contents;
    expect(contents[2]).toEqual({ role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'captureFrame', response: bare1 } }, { text: label('c1') }, picture('image/jpeg', 'AAAA')] });
    expect(contents.at(-1)).toEqual({ role: 'user', parts: [
      { functionResponse: { id: 'c2', name: 'captureFrame', response: bare2 } }, { functionResponse: { id: 'c3', name: 'viewMaskFrame', response: bare3 } },
      { text: label('c2') }, picture('image/jpeg', 'BBBB'), picture('image/png', 'CCCC'), { text: label('c3') }, picture('image/webp', 'DDDD'),
      { text: 'Go on' },
    ] });
  });
});

describe('pictures of earlier turns', () => {
  const gone = (n: number) => caption(`[frame ${n}: shown in an earlier turn; run the tool again to see it]`);
  const turn = (id: string, messages: ChatMessage[]): StoredTurn => ({ id, at: 1, user: 'Look', messages, rows: [], todo: { tasks: [] }, stop: 'done' });
  const talk = (...turns: StoredTurn[]): Conversation => ({ id: 'conv-1', projectId: 'p1', createdAt: 1, updatedAt: 1, notSent: [], turns });
  it('contextOf: a text stands where each picture was, for one and for two pictures; the stored turns keep them', () => {
    const conversation = talk(turn('t1', HISTORY.slice(0, 4)), turn('t2', HISTORY.slice(4, 8))), before = structuredClone(conversation), context = contextOf(conversation);
    expect(JSON.stringify(context).includes('"base64"')).toBe(false);
    expect(context.flatMap(m => m.role === 'tool' ? [m.result] : [])).toEqual([
      { success: true, content: [caption('0 s'), gone(1)] }, { success: true, frames: 2, content: [caption('1 s'), gone(1), caption('2 s'), gone(2)] }, { success: true, content: [gone(1)] }]);
    expect(context.filter(m => m.role !== 'tool')).toEqual(HISTORY.slice(0, 8).filter(m => m.role !== 'tool'));
    expect(conversation).toEqual(before);
  });
  it('the request of a second turn holds its own pictures and none of the first turn', async () => {
    const messages = [...contextOf(talk(turn('t1', HISTORY.slice(0, 4)))), ...HISTORY.slice(4, 8)];
    for (const protocol of ['openai', 'anthropic', 'gemini'] as const) {
      const body = await bodyOf(protocol, messages);
      expect(body.includes('AAAA'), protocol).toBe(false);
      expect(['BBBB', 'CCCC', 'DDDD', 'shown in an earlier turn'].filter(text => !body.includes(text)), protocol).toEqual([]);
    }
  });
});

describe('without a picture the request keeps the same bytes', () => {
  const plain: ToolResult = { success: true, content: [caption('a guide')] };
  const messages: ChatMessage[] = [{ role: 'user', text: 'Hi' }, { role: 'assistant', text: 'One moment', calls: [call('c1', 'loadSkill')] }, { role: 'tool', id: 'c1', result: plain }, { role: 'user', text: 'Go on' }];
  it('OpenAI', async () => {
    expect(await bodyOf('openai', messages)).toBe(JSON.stringify({ model: 'gpt-x', stream: true, stream_options: { include_usage: true }, messages: [
      // Lane A, 23 Dec: the system text goes first.
      { role: 'system', content: SYSTEM_TEXT },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'One moment', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'loadSkill', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify(plain) },
      { role: 'user', content: 'Go on' },
    ], tools: [] }));
  });
  it('Anthropic', async () => {
    const body = await bodyOf('anthropic', messages);
    expect(body.slice(body.indexOf('"messages":'))).toBe(`"messages":${JSON.stringify([
      { role: 'user', content: [caption('Hi')] },
      { role: 'assistant', content: [caption('One moment'), { type: 'tool_use', id: 'c1', name: 'loadSkill', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: JSON.stringify(plain) }, caption('Go on')] },
    ])},"tools":[]}`);
  });
  it('Gemini', async () => {
    expect(await bodyOf('gemini', messages)).toBe(JSON.stringify({ systemInstruction: { parts: [{ text: SYSTEM_TEXT }] }, contents: [
      { role: 'user', parts: [{ text: 'Hi' }] },
      { role: 'model', parts: [{ text: 'One moment' }, { functionCall: { id: 'c1', name: 'loadSkill', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'loadSkill', response: plain } }, { text: 'Go on' }] },
    ], tools: [{ functionDeclarations: [] }] }));
  });
});
