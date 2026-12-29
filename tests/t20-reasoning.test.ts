// SPDX-License-Identifier: AGPL-3.0-only
// T20 m16: the model's reasoning goes back between the tool steps of one turn, and the state text goes whole once, then only its
// changes, so within a turn a request only adds to the one before (plan: scratch `t20-m16-brief (C).md`). Every body is read as the
// fetcher gets it, without the cache marks (t20-cache.test.ts reads those). R7's 500 and 413, R8's Retry and R11 are guards, green from the start.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import type { ChatAttachment } from '../apps/web/src/chat/attachments';
import { createChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { createQueue, runTurn, type ToolExecutor, type TurnQueue } from '../apps/web/src/chat/loop';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import { editorState, STATE_LEFT_OUT } from '../apps/web/src/chat/snapshot';
import { streamProvider } from '../apps/web/src/chat/stream';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Intent } from '../apps/web/src/editor/commands';
import { resetView } from '../apps/web/src/editor/view';
import { countTurn } from '../apps/web/src/settings/meter';
import type { Target } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection } from '../apps/web/src/settings/providers';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { Asset, AssetLink } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';
import { assets, build, fixture, links, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall } from './t20-mock';

const anthropic: Target = { protocol: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-x', key: 'k' };
const openai: Target = { protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-x', key: 'k' };
const gemini: Target = { protocol: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com', model: 'gem-x', key: 'k' };
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHANGED = 'Editor state at this moment, only what changed (times in seconds). Every other field is as before; null means it is not listed any more; items and assets stand under their ids:';
const LEFT_OUT = 'The model\'s reasoning was left out: the provider refused the request.';
const FILES_REFUSED = 'Earlier attachments were left out: the provider refused the request.';
const LIMIT = 24_000;
const user = (text: string, attachments?: ChatAttachment[]): ChatMessage => ({ role: 'user', text, ...(attachments ? { attachments } : {}) });

// ---- replies
type Block = Record<string, unknown>;
const think = (thinking: string, signature: string): Block => ({ type: 'thinking', thinking, signature });
const hidden = (data: string): Block => ({ type: 'redacted_thinking', data });
const text = (value: string): Block => ({ type: 'text', text: value });
/** `input` as text is sent as it is, such as arguments that were cut. */
const call = (id: string, input: object | string = {}): Block => ({ type: 'tool_use', id, name: 'context', input });
const data = (...events: unknown[]) => events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
const sse = (...events: Block[]) => events.map(e => `event: ${String(e.type)}\n${data(e)}`).join('');
/** One block as Anthropic streams it: empty at its start, a text in two pieces, the signature in one. An empty text has no piece. */
function streamed(block: Block, index: number): Block[] {
  const delta = (value: Block): Block => ({ type: 'content_block_delta', index, delta: value });
  const pieces = (type: string, key: string, value: string) => [value.slice(0, 3), value.slice(3)].flatMap(piece => piece ? [delta({ type, [key]: piece })] : []);
  const [start, deltas]: [Block, Block[]] = block.type === 'thinking'
    ? [{ ...block, thinking: '', signature: '' }, [...pieces('thinking_delta', 'thinking', String(block.thinking)), delta({ type: 'signature_delta', signature: block.signature })]]
    : block.type === 'text' ? [{ ...block, text: '' }, pieces('text_delta', 'text', String(block.text))]
    : block.type === 'tool_use' ? [{ ...block, input: {} }, pieces('input_json_delta', 'partial_json', typeof block.input === 'string' ? block.input : JSON.stringify(block.input))]
    : [block, []];
  return [{ type: 'content_block_start', index, content_block: start }, ...deltas, { type: 'content_block_stop', index }];
}
const START: Block = { type: 'message_start', message: { usage: { input_tokens: 100, output_tokens: 1 } } };
const reply = (...blocks: Block[]) => sse(START, ...blocks.flatMap(streamed), { type: 'message_delta', delta: {}, usage: { output_tokens: 20 } }, { type: 'message_stop' });
/** A reply that has not ended: its blocks, and no end. */
const half = (...blocks: Block[]) => sse(START, ...blocks.flatMap(streamed));
/** The blocks that a server without this reasoning gets back. */
const plain = (blocks: Block[]) => blocks.filter(b => b.type === 'text' || b.type === 'tool_use');

/** `held` stays open after its text until the request's signal ends it; `cut` ends in a read error. */
type Reply = string | { status: number } | { held: string } | { cut: string };
/** Records each request's body, without the cache marks, and answers it with the next reply. */
function recorder(replies: Reply[]) {
  const bodies: any[] = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const next = replies[bodies.push(JSON.parse(String(init?.body), (key, value) => key === 'cache_control' ? undefined : value)) - 1];
    if (next === undefined) throw new Error(`no scripted reply for request ${bodies.length}`);
    if (typeof next === 'string') return new Response(next);
    if ('status' in next) return new Response(JSON.stringify({ error: { message: 'Refused.' } }), { status: next.status });
    let sent = false;
    return new Response(new ReadableStream({
      start(body) { init?.signal?.addEventListener('abort', () => body.error(init.signal!.reason), { once: true }); },
      // The error comes on the read after the text: an error at once would drop the text still in the stream's queue.
      pull(body) {
        if (!sent) { sent = true; body.enqueue(new TextEncoder().encode('cut' in next ? next.cut : next.held)); return undefined; }
        if ('cut' in next) { body.error(new TypeError('network error')); return undefined; }
        return new Promise<void>(() => {});
      },
    }));
  }) as typeof fetch;
  return { bodies, fetcher };
}

// ---- one loop turn
/** States with one field that is new at every read. */
const counted = () => { let reads = 0; return async () => `STATE\n{"read":${++reads}}`; };
interface Options { target?: Target; messages?: ChatMessage[]; read?: () => Promise<string>; execute?: ToolExecutor['execute']; queue?: TurnQueue }
async function turn(replies: Reply[], { target = anthropic, messages = [user('Look.')], read = counted(), execute = async () => ({ success: true }), queue }: Options = {}) {
  const { bodies, fetcher } = recorder(replies);
  const result = await runTurn({
    model: { connection: LOCAL, model: 'm' }, provider: streamProvider(target, fetcher), executor: { execute }, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
    messages, editorState: read, queue,
  });
  return { bodies, result, events: result.rows.flatMap(r => r.kind === 'event' ? [r.text] : []) };
}

// ---- reading an Anthropic body
/** The content of every assistant message. */
const replies = (body: any): Block[][] => body.messages.flatMap((m: any) => m.role === 'assistant' ? [m.content] : []);
const isState = (value: unknown): value is string => typeof value === 'string' && /^(STATE|Editor state at this moment)/.test(value);
/** Every state text of a body, in order. */
const states = (body: any): string[] => body.messages.flatMap((m: any) => m.content.map((b: any) => b.text).filter(isState));
const lastBlock = (body: any) => body.messages.at(-1).content.at(-1);

describe('the reasoning of a turn goes back to api.anthropic.com', () => {
  it('R1: every reply of the turn is in the later requests whole and in its order, with signatures and hidden data; a text of blanks only is left out', async () => {
    const first = [think('plan-one', 'sig-1'), think('', 'sig-2'), hidden('data-1'), text('word-one'), call('c1'), call('c2')];
    const second = [think('plan-two', 'sig-3'), call('c3')], third = [hidden('data-2'), call('c4')];
    const { bodies, result } = await turn([reply(...first), reply(second[0], text(' \n'), second[1]), reply(...third), reply(text('Done.'))]);
    expect(result.stop).toBe('done');
    expect(bodies.map(replies)).toEqual([[], [first], [first, second], [first, second, third]]);
  });

  it('R9: a queued message at a tool boundary: the reply stays whole; behind it come the results, the guidance and the state change', async () => {
    const first = [think('plan-one', 'sig-1'), call('c1'), call('c2')], queue = createQueue();
    const { bodies } = await turn([reply(...first), reply(text('Done.'))], { queue, execute: async () => { queue.send('Keep the title.'); return { success: true }; } });
    expect(bodies).toHaveLength(2);
    expect(replies(bodies[1])).toEqual([first]);
    const { role, content } = bodies[1].messages.at(-1);
    expect(role).toBe('user');
    expect(content.map((b: any) => b.type === 'text' ? b.text : [b.tool_use_id, JSON.parse(b.content).code])).toEqual([['c1', undefined], ['c2', 'SKIPPED'], 'Keep the title.', `${CHANGED}\n{"read":2}`]);
  });

  it('R12: a repeated call id and cut arguments: each call in the sent content has the id of its result and an object as its input', async () => {
    const messages: ChatMessage[] = [user('Before.'), { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true } }, user('Look.')];
    const { bodies } = await turn([reply(think('plan-one', 'sig-1'), call('c1'), call('c2', '{"include":'), call('c2', '[1]')), reply(text('Done.'))], { messages });
    expect(bodies).toHaveLength(2);
    const [thinking, ...calls] = replies(bodies[1])[1], results = bodies[1].messages.at(-1).content.filter((b: any) => b.type === 'tool_result');
    expect(thinking).toEqual(think('plan-one', 'sig-1'));
    expect(calls.map(c => c.input)).toEqual([{}, {}, {}]);
    expect(calls.map(c => c.id)).toEqual(results.map((b: any) => b.tool_use_id));
    expect(new Set(['c1', ...calls.map(c => c.id)]).size).toBe(4);
  });

  it('R11 (guard): another server with the same protocol gets the assistant message as before, with no reasoning', async () => {
    const first = [think('plan-one', 'sig-1'), hidden('data-1'), text('word-one'), call('c1')];
    const { bodies } = await turn([reply(...first), reply(text('Done.'))], { target: { ...anthropic, baseUrl: 'https://claude.example.com' } });
    expect(bodies).toHaveLength(2);
    expect(replies(bodies[1])).toEqual([plain(first)]);
  });
});

describe('a request of a turn only adds to the one before', () => {
  const openaiCall = (id: string) => data({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name: 'context', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }, '[DONE]');
  const geminiReply = (part: object) => data({ candidates: [{ content: { parts: [part] }, finishReason: 'STOP' }] });
  const CASES: [Target, string[]][] = [
    [openai, [openaiCall('c1'), openaiCall('c2'), data({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] }, '[DONE]')]],
    [anthropic, [reply(think('plan-one', 'sig-1'), call('c1')), reply(hidden('data-1'), call('c2')), reply(text('Done.'))]],
    [gemini, [geminiReply({ functionCall: { id: 'c1', name: 'context', args: {} }, thoughtSignature: 'sig-1' }), geminiReply({ functionCall: { id: 'c2', name: 'context', args: {} } }), geminiReply({ text: 'Done.' })]],
  ];
  it.each(CASES)('R2: $protocol: with a new state and a picture at every step, its messages begin with all the messages of the last request; the rest of the body is the same', async (target, scripted) => {
    const picture: ToolResult = { success: true, content: [{ type: 'text', text: '0 s' }, { type: 'image', mimeType: 'image/png', base64: 'QUJD' }] };
    const { bodies } = await turn(scripted, { target, execute: async () => picture });
    expect(bodies).toHaveLength(3);
    const split = bodies.map(({ messages, contents, ...rest }) => ({ list: (messages ?? contents) as unknown[], rest }));
    for (const [i, { list, rest }] of split.slice(1).entries()) {
      const before = split[i];
      expect(list.length).toBeGreaterThan(before.list.length);
      expect(list.slice(0, before.list.length)).toEqual(before.list);
      expect(rest).toEqual(before.rest);
      expect(JSON.stringify(list.at(-1))).toContain(JSON.stringify(JSON.stringify({ read: i + 2 })).slice(1, -1));
    }
  });
});

describe('the state: whole once, then only what changed', () => {
  /** The state after a text's first line, with every list of items or assets as a record by id. */
  const parsed = (value: string): any => JSON.parse(value.slice(value.indexOf('\n') + 1), (key, v) => (key === 'items' || key === 'assets') && Array.isArray(v) ? Object.fromEntries(v.map(e => [e.id, e])) : v);
  const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  /** What a reader of the texts knows after a change. */
  function apply(known: unknown, change: unknown): unknown {
    if (!isRecord(known) || !isRecord(change)) return change;
    const out = { ...known };
    for (const [key, value] of Object.entries(change)) if (value === null) delete out[key]; else out[key] = apply(out[key], value);
    return out;
  }
  /** One turn over a real editor and library, with a tool step for each edit; `whole` is the full state at each request. */
  function world() {
    const editor = createEditor(fixture(), { options: { projectId: 'p1' } }), ui = { selection: [] as string[], playheadMs: 0 };
    let list: Asset[] = assets(), linked: AssetLink[] = links();
    const store = { row: async () => undefined, library: async () => ({ assets: list, folders: [], links: linked }) } as unknown as ProjectStore;
    const edit = (intent: Intent) => () => { expect(editor.intent(intent)).toEqual({ ok: true }); };
    const edits: [string, () => void][] = [
      ['the playhead', () => { ui.playheadMs = 1500; }],
      ['the selection', () => { ui.selection = ['v1', 't1']; }],
      ['the canvas', edit({ type: 'resizeCanvas', aspectRatio: '16:9' })],
      ['an item moved', edit({ type: 'moveItems', itemIds: ['v3'], deltaMs: 1000, trackId: null, newTrack: false, ripple: false })],
      ['an item trimmed', edit({ type: 'trimItem', itemId: 'v2', edge: 'end', deltaMs: -1000, ripple: false })],
      ['an item added', edit({ type: 'duplicateItems', itemIds: ['t1'] })],
      ['an item removed', edit({ type: 'deleteItems', itemIds: ['v1'], ripple: false })],
      ['a track added', edit({ type: 'moveItems', itemIds: ['v2'], deltaMs: 0, trackId: null, newTrack: true, ripple: false })],
      ['a track removed', edit({ type: 'deleteTrack', trackId: 'C1' })],
      ['a track muted', edit({ type: 'setTrackFlag', trackId: 'V1', flag: 'muted', value: true })],
      ['a marker', edit({ type: 'addMarker', timeMs: 2500 })],
      ['a group', edit({ type: 'groupTracks', trackIds: ['V1', 'V2'], name: 'Pair' })],
      ['an asset added', () => { list = [...list, { ...list[0], id: 'asset-new', name: 'new.mp4' }]; linked = [...linked, { ...linked[0], id: 'link-new', assetId: 'asset-new', agent_id: 'video_5' }]; }],
      ['an asset removed', () => { linked = linked.map(l => l.agent_id === 'video_2' ? { ...l, deleted_at: '2026-10-02T00:00:00Z' } : l); }],
      ['a new capability', () => { list = list.map(a => a.id === 'asset-vid1' ? { ...a, processing_steps: { analysis: 'complete', transcription: 'processing' } } as Asset : a); }],
    ];
    const whole: string[] = [];
    const read = async () => { const now = await editorState(editor.runtime, store, () => ui); whole.push(now); return now; };
    /** The state texts of a turn that runs one step of edits after each reply. */
    async function run(steps: (() => void)[]) {
      const provider = new ScriptedProvider([...steps.map((_, i) => [...toolCall(`c${i + 1}`, 'context', {}), stop('tool_calls')]), [say('Done.'), stop('end')]]);
      let step = 0;
      const { stop: end } = await runTurn({
        model: { connection: LOCAL, model: 'm' }, provider, executor: { execute: async () => { steps[step++](); return { success: true }; } }, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
        messages: [user('Look.')], editorState: read,
      });
      expect(end).toBe('done');
      expect(whole).toHaveLength(steps.length + 1);
      return provider.requests.map(r => r.editorState);
    }
    return { edits, run, whole };
  }
  beforeEach(() => { useIds(); });
  afterEach(() => { resetIds(); });

  it('R3: after each kind of edit in a row, the first state and the changes so far give the full state of that moment', async () => {
    const { edits, run, whole } = world(), [first, ...later] = await run(edits.map(([, edit]) => edit));
    expect(first).toBe(whole[0]);
    let known: unknown = parsed(first!);
    for (const [i, change] of later.entries()) {
      const name = edits[i][0];
      expect(change?.split('\n')[0], name).toBe(CHANGED);
      expect(change!.length, name).toBeLessThan(whole[i + 1].length);
      known = apply(known, parsed(change!));
      expect(known, name).toEqual(parsed(whole[i + 1]));
      // Each edit is a change that shows: a row whose edit did nothing would prove nothing.
      expect(whole[i + 1], name).not.toBe(whole[i]);
    }
  });

  it('R3: the same with all the edits in one step; with nothing changed the request has no state text at all', async () => {
    const { edits, run, whole } = world(), [first, change, none] = await run([() => { for (const [, edit] of edits) edit(); }, () => {}]);
    expect(change?.split('\n')[0]).toBe(CHANGED);
    expect(apply(parsed(first!), parsed(change!))).toEqual(parsed(whole[1]));
    expect(whole[2]).toBe(whole[1]);
    expect(none).toBeUndefined();
  });

  it('R4: when the changes would pass the limit the request starts over: the whole state in the last message, no older state text, no reasoning', async () => {
    // A change of this size fits once, and a second one does not.
    let reads = 0;
    const fill = 23_000, read = async () => `STATE\n${JSON.stringify({ read: ++reads, fill: String(reads).repeat(fill) })}`;
    const first = [think('plan-one', 'sig-1'), call('c1')], second = [think('plan-two', 'sig-2'), call('c2')], third = [think('plan-three', 'sig-3'), call('c3')];
    const { bodies } = await turn([reply(...first), reply(...second), reply(...third), reply(text('Done.'))], { read });
    expect(bodies.map(b => states(b).map(s => s.split('\n')[0]))).toEqual([['STATE'], ['STATE', CHANGED], ['STATE'], ['STATE', CHANGED]]);
    for (const body of bodies) {
      expect(isState(lastBlock(body).text)).toBe(true);
      expect(states(body).reduce((n, s) => n + s.length, 0)).toBeLessThanOrEqual(2 * LIMIT);
    }
    expect(states(bodies[2])[0]).toContain('"read":3');
    expect(bodies.map(replies)).toEqual([[], [first], [plain(first), plain(second)], [plain(first), plain(second), third]]);
  });

  it('R5: a state that passes into its shortened form starts over as well, and later changes are changes of that form', async () => {
    const editor = createEditor(fixture(), { options: { projectId: 'p1' } }), ui = { selection: [] as string[], playheadMs: 0 };
    const store = { row: async () => undefined, library: async () => ({ assets: assets(), folders: [], links: links() }) } as unknown as ProjectStore;
    const steps = [() => { ui.selection = Array.from({ length: 3000 }, (_, i) => `item_${i}`); }, () => { ui.playheadMs = 1500; }];
    const first = [think('plan-one', 'sig-1'), call('c1')], second = [think('plan-two', 'sig-2'), call('c2')];
    let step = 0;
    const { bodies } = await turn([reply(...first), reply(...second), reply(text('Done.'))], { read: () => editorState(editor.runtime, store, () => ui), execute: async () => { steps[step++](); return { success: true }; } });
    expect(bodies).toHaveLength(3);
    expect(states(bodies[0])[0]).not.toContain('It is shortened');
    expect(states(bodies[1])).toEqual([expect.stringContaining('It is shortened')]);
    expect(isState(lastBlock(bodies[1]).text)).toBe(true);
    expect(replies(bodies[1])).toEqual([plain(first)]);
    expect(states(bodies[2])).toEqual([states(bodies[1])[0], `${CHANGED}\n{"playheadSeconds":1.5}`]);
    expect(replies(bodies[2])).toEqual([plain(first), second]);
  });

  it('R13: two shortened states: an asset that falls out of the list is null in the changes, and their first line says only that it is not listed any more', async () => {
    const editor = createEditor(fixture(), { options: { projectId: 'p1' } }), ui = { selection: [] as string[], playheadMs: 0 };
    const [asset] = assets(), [link] = links();
    const list = Array.from({ length: 150 }, (_, i) => ({ ...asset, id: `a${i}`, name: `${i}-${'n'.repeat(147)}` }));
    const linked = list.map((a, i) => ({ ...link, id: `l${i}`, assetId: a.id, agent_id: `video_${i}` }));
    const store = { row: async () => undefined, library: async () => ({ assets: list, folders: [], links: linked }) } as unknown as ProjectStore;
    const first = [think('plan-one', 'sig-1'), call('c1')], whole: string[] = [];
    const { bodies } = await turn([reply(...first), reply(text('Done.'))], {
      read: async () => { const now = await editorState(editor.runtime, store, () => ui); whole.push(now); return now; },
      // The longer selection takes the room of some assets that were listed.
      execute: async () => { ui.selection = Array.from({ length: 50 }, (_, i) => `item_${i}_${'s'.repeat(52)}`); return { success: true }; },
    });
    expect(whole).toEqual([expect.stringContaining('It is shortened'), expect.stringContaining('It is shortened')]);
    expect(bodies).toHaveLength(2);
    expect(states(bodies[1])).toEqual([whole[0], expect.stringContaining('only what changed')]);
    const text2 = states(bodies[1])[1], change = parsed(text2), before = parsed(whole[0]), after = parsed(whole[1]);
    expect(text2.split('\n')[0]).toBe(CHANGED);
    expect(replies(bodies[1])).toEqual([first]);
    const gone = Object.keys(change.assets);
    expect(gone.length).toBeGreaterThan(0);
    expect(Object.values(change.assets).every(v => v === null)).toBe(true);
    expect(linked.map(l => l.agent_id)).toEqual(expect.arrayContaining(gone));
    expect(after.moreAssets - before.moreAssets).toBe(gone.length);
    expect(apply(before, change)).toEqual(after);
  });
});

describe('a request with reasoning that is refused', () => {
  const first = [think('plan-one', 'sig-1'), call('c1')], second = [think('plan-two', 'sig-2'), call('c2')], done = reply(text('Done.'));
  const FILE: ChatAttachment = { id: 'old', name: 'old.png', type: 'image/png', size: 3, data: 'QUJD' };
  const EARLIER: ChatMessage[] = [user('Old.', [FILE]), { role: 'assistant', text: 'Seen.', calls: [] }, user('New.')];
  const withFile = (body: any) => JSON.stringify(body).includes('QUJD');

  it('R6: a 413 at a tool step: again without any state text and without the turn\'s reasoning, with the one row; the reasoning of later replies goes back', async () => {
    const { bodies, events, result } = await turn([reply(...first), { status: 413 }, reply(...second), done]);
    expect(result.stop).toBe('done');
    expect(bodies.map(replies)).toEqual([[], [first], [plain(first)], [plain(first), second]]);
    expect(bodies.map(b => states(b).length)).toEqual([1, 2, 0, 0]);
    expect(events).toEqual([STATE_LEFT_OUT]);
  });

  it.each([400, 415, 422])('R7: a %i at a tool step: once more without the reasoning and with the whole state, one row, and no reasoning in later requests', async status => {
    const { bodies, events, result } = await turn([reply(...first), { status }, reply(...second), done]);
    expect(result.stop).toBe('done');
    expect(bodies.map(replies)).toEqual([[], [first], [plain(first)], [plain(first), plain(second)]]);
    expect(states(bodies[2])).toEqual(['STATE\n{"read":3}']);
    expect(states(bodies[3])).toEqual(['STATE\n{"read":3}', `${CHANGED}\n{"read":4}`]);
    expect(events).toEqual([LEFT_OUT]);
  });

  it('R7: refused twice: the turn ends with the error after those 2 requests, and no row says that the reasoning was the cause', async () => {
    const { bodies, events, result } = await turn([reply(...first), { status: 400 }, { status: 400 }, done]);
    expect(bodies).toHaveLength(3);
    expect(result.stop).toBe('error');
    expect(events).toEqual([]);
  });

  it('R7 (guard): a 500 gets no second request', async () => {
    const { bodies, result } = await turn([reply(...first), { status: 500 }, done]);
    expect(bodies).toHaveLength(2);
    expect(result.stop).toBe('error');
  });

  it('R7 (guard): a 400, then a 413 on the request without the reasoning: the state goes too, with its one row', async () => {
    const { bodies, events, result } = await turn([reply(...first), { status: 400 }, { status: 413 }, done]);
    expect(result.stop).toBe('done');
    expect(bodies.map(replies)).toEqual([[], [first], [plain(first)], [plain(first)]]);
    expect(bodies.map(b => states(b).length)).toEqual([1, 2, 1, 0]);
    expect(events).toEqual([STATE_LEFT_OUT]);
  });

  it('R7: with earlier files still in, they stay in the second request; refused again, the rule for the files goes on', async () => {
    const once = await turn([reply(...first), { status: 400 }, done], { messages: EARLIER });
    expect(once.bodies.map(withFile)).toEqual([true, true, true]);
    expect(once.events).toEqual([LEFT_OUT]);
    const twice = await turn([reply(...first), { status: 400 }, { status: 400 }, done], { messages: EARLIER });
    expect(twice.bodies.map(withFile)).toEqual([true, true, true, false]);
    expect(states(twice.bodies[3])).toHaveLength(1);
    expect(twice.events).toEqual([FILES_REFUSED]);
  });
});

// ---- the panel's controller over a test database
const opened: ProjectStore[] = [], closing: (() => void)[] = [];
function setup() {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
async function panel(scripted: Reply[]) {
  const db = setup();
  await saveProviders(db, { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'm' } }, speech: 'local' });
  const editor = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] }));
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const { bodies, fetcher } = recorder(scripted);
  const controller = createChatController({ projectId: 'p1', db, runtime: () => editor.runtime, executor, provider: streamProvider(anthropic, fetcher), count: countTurn });
  closing.push(() => { controller.unmount(); executor.watcher.stop(); });
  await controller.mount();
  const send = async (message: string) => { expect(controller.send(message)).toBe(true); await controller.settled(); return controller.getState().turns.at(-1)!; };
  /** Everything stored in `settings`, and what the panel shows, as text. */
  const kept = async () => JSON.stringify([await db.rowsIn<unknown>('settings', '', '\uFFFF'), controller.getState()]);
  return { bodies, controller, send, kept };
}

describe('the reasoning is never kept', () => {
  beforeEach(() => { useIds(); resetView(); });
  afterEach(async () => { vi.unstubAllGlobals(); for (const close of closing.splice(0)) close(); for (const db of opened.splice(0)) await db.close(); resetIds(); resetView(); });
  /** Every made-up thinking text, signature and hidden data of these tests. */
  const SECRET = /plan-(one|two|half)|(sig|data)-\d/;
  const whole = [think('plan-one', 'sig-1'), hidden('data-1'), call('c1')], broken = half(think('plan-half', 'sig-2'), text('Half'));

  it.each([['the connection drops', { cut: broken }, 'interrupted'], ['a Stop', { held: broken }, 'stopped']] as const)('R8: a half reply, then %s: nothing of its reasoning is in the store, the panel or the next request', async (_name, last, end) => {
    const p = await panel([reply(...whole), last, reply(text('Fine.'))]);
    expect(p.controller.send('Look.')).toBe(true);
    if (end === 'stopped') {
      await vi.waitFor(() => expect(p.controller.getState().turns.at(-1)?.streaming).toBe('Half'));
      p.controller.stop();
    }
    await p.controller.settled();
    expect(p.controller.getState().turns.at(-1)?.stop).toBe(end);
    expect(await p.kept()).toContain('Half');
    expect(await p.kept()).not.toMatch(SECRET);
    expect((await p.send('Go on.')).stop).toBe('done');
    expect(p.bodies).toHaveLength(3);
    expect(replies(p.bodies[1])).toEqual([whole]);
    expect(replies(p.bodies[2])).toEqual([plain(whole), [text('Half')]]);
    expect(JSON.stringify(p.bodies[2])).not.toMatch(SECRET);
  });

  it('R8 (guard): the same for a Retry after a reply that broke off in its reasoning', async () => {
    const p = await panel([half(think('plan-half', 'sig-2')) + sse({ type: 'error', error: { type: 'overloaded_error', message: 'Busy.' } }), reply(text('Fine.'))]);
    const failed = await p.send('Look.');
    expect(failed.stop).toBe('error');
    expect(await p.kept()).not.toMatch(SECRET);
    expect(p.controller.retry(failed.id)).toBe(true);
    await p.controller.settled();
    expect(p.controller.getState().turns.map(t => t.stop)).toEqual(['done']);
    expect(p.bodies).toHaveLength(2);
    expect(p.bodies[1].messages).toEqual(p.bodies[0].messages);
  });

  it('R10: after the turn nothing of it is in the stored rows, the panel, the browser\'s storage or the next turn\'s request, which has one state text', async () => {
    const storages = [memoryStorage(), memoryStorage()];
    vi.stubGlobal('localStorage', storages[0]);
    vi.stubGlobal('sessionStorage', storages[1]);
    const p = await panel([reply(...whole), reply(think('plan-two', 'sig-3'), text('One clip.')), reply(text('Yes.'))]);
    expect((await p.send('How many clips?')).stop).toBe('done');
    expect((await p.send('Is that all?')).stop).toBe('done');
    expect(p.bodies).toHaveLength(3);
    expect(replies(p.bodies[1])).toEqual([whole]);
    expect(await p.kept()).toContain('One clip.');
    expect(await p.kept()).not.toMatch(SECRET);
    expect(JSON.stringify(storages.map(s => [...s.data]))).not.toMatch(SECRET);
    expect(replies(p.bodies[2])).toEqual([plain(whole), [text('One clip.')]]);
    expect(JSON.stringify(p.bodies[2])).not.toMatch(SECRET);
    expect(states(p.bodies[2])).toHaveLength(1);
  });
});
