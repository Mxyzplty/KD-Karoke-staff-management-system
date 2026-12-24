// SPDX-License-Identifier: AGPL-3.0-only
// T20 rows 38 and 39: the `interact` tool (contracts §4b), its cards and the clip carousel (plan `t20-cards-plan (C).md`).
// 1-7 and 31 the input check, 8-12, 29, 30, 38, 39 and 43 the loop, 13-17 the store, 18-23, 27, 28, 32-34, 40-42, 44 and 45 the controller,
// 24-26 and 35-37 the undo entry and the project's media index. No network: the
// stock download is a fake dependency, the one stock search answers from a stubbed fetch, and no font is loaded.
// The controller tests open a stored conversation with a hand-written card row, so they don't depend on the loop. Members that
// the hooks add are called with `?.`: against the red commit each test then fails on its first assertion, not on a TypeError.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mediaTools from '../apps/web/src/agent/tools/media';
import { createChatController, type ChatController, type ChatControllerDb, type ChatControllerDeps, type ChatState } from '../apps/web/src/chat/controller';
import { ChatProviderError } from '../apps/web/src/chat/errors';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import {
  bubbleOf, clampTrim, counter, INTERACT, NOT_RUN_CARD, openCard, openCardIn, selectedText, userText,
  type CardAnswer, type CardContext, type CardMedia, type CardOption, type CardPick, type CardRow, type CardView,
} from '../apps/web/src/chat/interact';
import { createQueue, runTurn, type TurnOptions } from '../apps/web/src/chat/loop';
import type { ChatProvider } from '../apps/web/src/chat/provider';
import { sendTurn } from '../apps/web/src/chat/session';
import { contextOf, conversationKey, createChatStore, NOT_RUN, type Conversation, type ConversationRow, type StoredTurn } from '../apps/web/src/chat/store';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { saveKey, type StockItem } from '../apps/web/src/media/stock';
import { saveProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { projectStore, ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { Asset } from '../apps/web/src/store/model';
import { snapshot, type HistoryEntry } from '../apps/web/src/timeline/bus';
import { createEditor, type EditorHarness } from '../apps/web/src/timeline/harness';
import { cellSource, layoutRecord } from '../apps/web/src/timeline/layouts';
import { installRuntime } from '../apps/web/src/timeline/runtime';
import { build, fixture, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

/** The page's one list of project media that motion graphics read, and the notices shown. */
const page = vi.hoisted(() => ({ graphics: [] as readonly { agentId: string; id: string }[], notices: [] as string[] }));
vi.mock('../apps/web/src/mg/frames', async original => {
  const real = await original<typeof import('../apps/web/src/mg/frames')>();
  return { ...real, graphicAssets: (list: typeof page.graphics) => { page.graphics = list; real.graphicAssets(list); } };
});
vi.mock('../apps/web/src/ui', async original => ({ ...await original<typeof import('../apps/web/src/ui')>(), notify: (text: string) => { page.notices.push(text); } }));

// The helpers down to `atRest` are copies of tests/t20-panel.test.ts's (a test file is never imported).
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const PROVIDERS: ProviderSettings = { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' };
const CHAT_MODEL = { connection: LOCAL, model: 'scripted' };
const WAIT = { timeout: 5000 };
const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

const opened: ProjectStore[] = [];
function setup(name: string = crypto.randomUUID()) {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(name, () => Date.now(), media); opened.push(db); return db;
}
const stored = async (db: ProjectStore, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey('p1', conversationId)))?.conversation;
/** Awaits `before(n)` (n = the request's index, from 0) before the inner provider streams request n. */
function readingProvider(inner: ChatProvider, before: (n: number) => Promise<void>): ChatProvider {
  let n = 0;
  return { async *stream(request, signal) { await before(n++); yield* inner.stream(request, signal); } };
}
/** After arm(), the next conversation-row put throws once: beginTurn's write. */
function failingNext(db: ProjectStore) {
  let armed = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && (value as unknown as Partial<ConversationRow>).conversation) { armed = false; throw new Error('disk full'); }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; } };
}
const gates: (() => void)[] = [];
function hold() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  gates.push(open);
  return { promise, open };
}
interface Panel {
  db: ProjectStore; controller: ChatController; executor: NonNullable<ChatControllerDeps['executor']>; editor: EditorHarness; provider: ScriptedProvider;
  /** The provider id of every stock item the controller asked for, and of every one that was really downloaded. */
  added: string[]; downloads: string[];
  signals: (AbortSignal | undefined)[];
}
const mounted: Panel[] = [];
const atRest = (p: Panel) => vi.waitFor(async () => {
  const state = p.controller.getState();
  expect(state.running).toBe(false);
  const row = state.conversationId ? await stored(p.db, state.conversationId) : undefined;
  expect(row?.turns.every((t: StoredTurn) => t.stop !== undefined) ?? true).toBe(true);
}, WAIT);
beforeEach(() => useIds());
afterEach(async () => {
  for (const open of gates.splice(0)) open();
  for (const p of mounted.splice(0)) {
    await atRest(p).catch(() => {});
    p.controller.unmount();
    p.executor.watcher.stop();
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const db of opened.splice(0)) await db.close();
  resetIds();
});

const asset = (id: string, extra: Partial<Asset> = {}): Asset => ({
  id, name: `${id}.mp4`, type: 'video', sizeBytes: 1000, mimeType: 'video/mp4', folderId: null,
  created_at: '2026-12-22T00:00:00Z', recorded_at: null, location: null, durationMs: 5000, ...extra,
});
/** A stock video of 8 s. */
const stock = (n: number): StockItem => ({
  provider: 'pexels', provider_id: String(n), type: 'video', name: `Pexels video ${n}`, thumbnail_url: `https://images.example/${n}.jpg`, preview_url: `https://files.example/${n}.mp4`,
  duration_ms: 8000, width: 1920, height: 1080, attribution: 'Video by Ada on Pexels', author: 'Ada', licence: 'Pexels License', page_url: `https://pages.example/${n}`, download_url: `https://files.example/${n}.mp4`, tags: [],
});
const context = (over: Partial<CardContext> = {}): CardContext => ({
  asset: id => id === 'video_1' ? asset('a1') : id === 'image_1' ? asset('i1', { type: 'image', durationMs: null }) : undefined,
  candidate: id => id === 'pexels-video-1' ? stock(1) : undefined,
  selectedText: () => undefined, reload: async () => {}, ...over,
});

// Valid inputs, one per type. A refusal test changes one thing in one of them.
type Input = Record<string, unknown> & { options: Record<string, unknown>[] };
const fonts = (): Input => ({ type: 'fonts', prompt: 'Which title font?', options: [{ family: 'Roboto', postScriptName: 'Roboto-Bold', reason: 'Strong' }, { family: 'Lobster', postScriptName: 'Lobster-Regular' }] });
const clips = (): Input => ({
  type: 'clips', prompt: 'Which shot opens the video?', selection: { mode: 'multiple', allowTrim: true },
  options: [{ assetId: 'video_1', label: 'Harbour', range: { start: 0, end: 2 } }, { externalId: 'pexels-video-1', label: 'Skyline', range: { start: 1, end: 3.5 }, reason: 'Wide' }],
});
const choice = (): Input => ({ type: 'choice', prompt: 'Which length?', options: [{ label: '30 s', detail: 'Short' }, { label: '60 s' }] });
const open = (input: unknown, over?: Partial<CardContext>) => openCard(input, { turnId: 't1', callId: 'c1' }, context(over));
/** The call is refused with INVALID_TOOL_INPUT, a reason that names `about`, and no card. */
async function refused(input: unknown, about: string) {
  const { card, result } = await open(input);
  expect(result).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: expect.stringContaining(about), message: expect.stringContaining(about) });
  expect(card).toBeUndefined();
}
const withOption = (input: Input, change: Record<string, unknown>): Input => ({ ...input, options: [{ ...input.options[0], ...change }, ...input.options.slice(1)] });

describe('the input check (contracts §4b)', () => {
  it('1: a valid fonts, clips and choice call each make a card; the result names the card and each option\'s id with its label', async () => {
    const font = await open(fonts());
    expect(font.result).toEqual({
      success: true, cardId: 't1:c1', message: expect.stringContaining('new user message'),
      options: [{ id: 'option-1', label: 'Roboto Bold' }, { id: 'option-2', label: 'Lobster Regular' }],
    });
    expect(font.card).toEqual({
      kind: 'card', id: 't1:c1', callId: 'c1', type: 'fonts', prompt: 'Which title font?', mode: 'single', allowTrim: false,
      options: [
        { id: 'option-1', label: 'Roboto Bold', family: 'Roboto', postScriptName: 'Roboto-Bold', reason: 'Strong' },
        { id: 'option-2', label: 'Lobster Regular', family: 'Lobster', postScriptName: 'Lobster-Regular' },
      ],
    });
    expect((await open(clips())).card).toEqual({
      kind: 'card', id: 't1:c1', callId: 'c1', type: 'clips', prompt: 'Which shot opens the video?', mode: 'multiple', allowTrim: true,
      options: [
        { id: 'option-1', label: 'Harbour', media: { type: 'video', thumbnailUrl: '', durationMs: 5000, startMs: 0, endMs: 2000, assetId: 'video_1', posterId: 'a1' } },
        { id: 'option-2', label: 'Skyline', reason: 'Wide', media: { type: 'video', thumbnailUrl: 'https://images.example/1.jpg', durationMs: 8000, startMs: 1000, endMs: 3500, stock: stock(1) } },
      ],
    });
    expect((await open(choice())).card?.options).toEqual([{ id: 'option-1', label: '30 s', detail: 'Short' }, { id: 'option-2', label: '60 s' }]);
  });

  it('2: 1 option and 7 options are refused; 6 pass', async () => {
    const many = (n: number) => ({ ...choice(), options: Array.from({ length: n }, (_, i) => ({ label: `Choice ${i + 1}` })) });
    await refused(many(1), 'options');
    await refused(many(7), 'options');
    expect((await open(many(6))).card?.options).toHaveLength(6);
  });

  it('3: a missing, unknown or wrong field and a prompt that is empty or has 201 characters are refused; 200 characters pass', async () => {
    await refused(withOption(choice(), { label: undefined }), 'options[0].label');
    await refused(withOption(fonts(), { postScriptName: undefined }), 'options[0].postScriptName');
    await refused(withOption(choice(), { colour: 'red' }), 'colour');
    await refused({ ...choice(), title: 'x' }, 'title');
    await refused({ ...choice(), type: 'show-media' }, 'type');
    await refused({ ...choice(), selection: { mode: 'many' } }, 'selection.mode');
    await refused({ ...choice(), selection: { allowTrim: true } }, 'selection.mode');
    await refused(withOption(clips(), { reason: 7 }), 'options[0].reason');
    for (const prompt of [undefined, '', '  ', 'x'.repeat(201)]) await refused({ ...choice(), prompt }, 'prompt');
    await refused('a card', 'object');
    expect((await open({ ...choice(), prompt: 'x'.repeat(200) })).card?.prompt).toHaveLength(200);
  });

  it('4: an unknown font, an unknown face and a face of another family are refused', async () => {
    await refused(withOption(fonts(), { family: 'Nosuch Sans' }), 'Nosuch Sans');
    await refused(withOption(fonts(), { postScriptName: 'Nosuch-Bold' }), 'Nosuch-Bold');
    await refused(withOption(fonts(), { postScriptName: 'Lobster-Regular' }), 'Lobster-Regular');
  });

  it('5: an unknown asset, an unknown stock candidate, both ids and neither id are refused', async () => {
    await refused(withOption(clips(), { assetId: 'video_9' }), 'video_9');
    await refused(withOption(clips(), { assetId: undefined, externalId: 'pexels-video-9' }), 'pexels-video-9');
    await refused(withOption(clips(), { externalId: 'pexels-video-1' }), 'either assetId or externalId');
    await refused(withOption(clips(), { assetId: undefined }), 'either assetId or externalId');
  });

  it('6: a range outside the source, backwards, empty or missing is refused; with no source duration only its order is checked', async () => {
    for (const range of [{ start: -1, end: 2 }, { start: 3, end: 2 }, { start: 2, end: 2 }, { start: 0, end: 5.1 }, { start: '0', end: 2 }, undefined]) await refused(withOption(clips(), { range }), 'options[0].range');
    const image = withOption(clips(), { assetId: 'image_1', range: { start: 0, end: 600 } });
    expect((await open(image)).card?.options[0].media).toEqual({ type: 'image', thumbnailUrl: '', durationMs: null, startMs: 0, endMs: 600_000, assetId: 'image_1', posterId: 'i1' });
    await refused(withOption(image, { range: { start: 3, end: 1 } }), 'options[0].range');
  });

  it('7: the sample text is the given text, else the selected text item\'s text, else none (the tile then shows its font\'s name)', async () => {
    const selected = { selectedText: () => 'Summer' };
    expect((await open({ ...fonts(), sampleText: 'Hello' }, selected)).card?.sampleText).toBe('Hello');
    expect((await open(fonts(), selected)).card?.sampleText).toBe('Summer');
    expect((await open(fonts())).card).not.toHaveProperty('sampleText');
    await refused({ ...fonts(), sampleText: 5 }, 'sampleText');
    expect(selectedText(fixture(), ['v1', 't1'])).toBe('Hello');
    expect(selectedText(fixture(), ['v1'])).toBeUndefined();
  });

  it('31: a range that ends 50 ms past its source is cut to it (the search rounds a duration to 0.1 s); 150 ms past it is refused, and so is a range with nothing left after the cut', async () => {
    const ranged = (start: number, end: number) => withOption(clips(), { range: { start, end } });
    expect((await open(ranged(0, 5.05))).card?.options[0].media).toMatchObject({ startMs: 0, endMs: 5000 });
    await refused(ranged(0, 5.15), 'options[0].range');
    await refused(ranged(5.01, 5.05), 'options[0].range');
  });
});

/** One turn over the scripted replies, with an executor that would accept every call. */
async function turn(replies: Step[][], extra: Partial<TurnOptions> = {}) {
  const provider = new ScriptedProvider(replies), execute = vi.fn(async () => ({ success: true }));
  const result = await runTurn({
    model: CHAT_MODEL, provider, executor: { execute }, tools: CHAT_TOOLS, conversationId: 'c1', turnId: 't9', messages: [{ role: 'user', text: 'Pick a font.' }], cards: context(), ...extra,
  });
  return { ...result, provider, execute, results: new Map(result.messages.flatMap(m => m.role === 'tool' ? [[m.id, m.result] as const] : [])) };
}

describe('interact in the loop (ruling 2)', () => {
  it('8: a valid call shows its card and ends the turn `done` after one model request; no call reaches the executor', async () => {
    const t = await turn([[say('Pick one.'), ...toolCall('k1', 'interact', fonts()), stop('tool_calls')]]);
    expect(t.stop).toBe('done');
    expect(t.rows).toEqual([{ kind: 'text', text: 'Pick one.' }, expect.objectContaining({ kind: 'card', id: 't9:k1', callId: 'k1' })]);
    expect(t.provider.requests).toHaveLength(1);
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.results.get('k1')).toMatchObject({ success: true, cardId: 't9:k1', options: [{ id: 'option-1', label: 'Roboto Bold' }, { id: 'option-2', label: 'Lobster Regular' }] });
  });

  it('9: the reply\'s later calls are not run: each gets a not-run result and a row that says so, a second card included', async () => {
    const t = await turn([[...toolCall('k1', 'interact', fonts()), ...toolCall('k2', 'deleteItems', { itemIds: ['v1'] }), ...toolCall('k3', 'interact', choice()), stop('tool_calls')]]);
    expect(t.stop).toBe('done');
    expect(t.execute).not.toHaveBeenCalled();
    expect(t.rows).toEqual([
      expect.objectContaining({ kind: 'card', id: 't9:k1' }),
      { kind: 'event', text: 'Skipped deleteItems: waiting for your choice' }, { kind: 'event', text: 'Skipped interact: waiting for your choice' },
    ]);
    expect(t.results.get('k2')).toEqual(NOT_RUN_CARD);
    expect(t.results.get('k3')).toEqual(NOT_RUN_CARD);
  });

  it('10: guidance that already waits wins: the later calls are skipped for it, the turn goes on, and the card stays open', async () => {
    const queue = createQueue();
    const t = await turn([
      [...toolCall('k1', 'interact', fonts()), ...toolCall('k2', 'deleteItems', { itemIds: ['v1'] }), () => { queue.send('Use a serif.'); }, stop('tool_calls')],
      [say('A serif, then.'), stop('end')],
    ], { queue });
    expect(t.rows).toEqual([
      expect.objectContaining({ kind: 'card', id: 't9:k1' }), { kind: 'event', text: 'Skipped deleteItems after new guidance' },
      { kind: 'user', text: 'Use a serif.' }, { kind: 'text', text: 'A serif, then.' },
    ]);
    expect(t.stop).toBe('done');
    expect(t.provider.requests).toHaveLength(2);
    expect(t.provider.requests[1].messages.at(-1)).toEqual({ role: 'user', text: 'Use a serif.' });
    expect(openCardIn([{ id: 't9', at: 1, user: 'Pick a font.', messages: t.messages, rows: t.rows, todo: t.todo, stop: 'done' }], 't9:k1')?.prompt).toBe('Which title font?');
  });

  it('11: a refused call is a failed row with no card, and the turn goes on', async () => {
    const t = await turn([
      [...toolCall('k1', 'interact', { ...fonts(), options: [] }), stop('tool_calls')],
      [say('Let me ask again.'), stop('end')],
    ]);
    expect(t.results.get('k1')).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT' });
    expect(t.rows).toEqual([expect.objectContaining({ kind: 'tool', tool: 'interact', status: 'failed' }), { kind: 'text', text: 'Let me ask again.' }]);
    expect(t.provider.requests).toHaveLength(2);
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('12: the model sees `interact` once, last, after agentTodo', () => {
    expect(CHAT_TOOLS.slice(-2).map(t => t.name)).toEqual(['agentTodo', 'interact']);
    expect(CHAT_TOOLS.filter(t => t.name === 'interact')).toEqual([INTERACT]);
    expect(INTERACT.inputSchema).toMatchObject({ required: ['type', 'prompt', 'options'], additionalProperties: false });
  });

  it('38 (green in the red commit): a card that uses the turn\'s last allowed call ends the turn `done`, not `cap`, and the call after it says why it did not run', async () => {
    const t = await turn([[...toolCall('k1', 'interact', fonts()), ...toolCall('k2', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')]], { cap: 1 });
    expect(t.stop).toBe('done');
    expect(t.rows).toEqual([expect.objectContaining({ kind: 'card', id: 't9:k1' }), { kind: 'event', text: 'Skipped deleteItems: waiting for your choice' }]);
    expect(t.execute).not.toHaveBeenCalled();
  });

  it('39: a Stop while the card opens ends the turn `stopped`; the message that waits stays in the queue, and the card is there and still open', async () => {
    const queue = createQueue(), halt = new AbortController(), reading = hold(), reload = vi.fn(() => reading.promise);
    const running = turn([[...toolCall('k1', 'interact', clips()), stop('tool_calls')]], { queue, signal: halt.signal, cards: context({ reload }) });
    await vi.waitFor(() => expect(reload).toHaveBeenCalled(), WAIT);
    queue.send('Use the harbour.');
    halt.abort();
    reading.open();
    const t = await running;
    expect(t.stop).toBe('stopped');
    expect(t.rows).toEqual([expect.objectContaining({ kind: 'card', id: 't9:k1' }), { kind: 'event', text: 'Response stopped by user' }]);
    expect(queue.waiting()).toEqual(['Use the harbour.']);
    expect(openCardIn([{ id: 't9', at: 1, user: 'Pick a clip.', messages: t.messages, rows: t.rows, todo: t.todo, stop: 'stopped' }], 't9:k1')?.prompt).toBe('Which shot opens the video?');
  });

  it('43: a call after a card has a code and a message in its result, as every failed result (row 27)', async () => {
    const t = await turn([[...toolCall('k1', 'interact', fonts()), ...toolCall('k2', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')]]);
    expect(t.results.get('k2')).toEqual({ success: false, code: 'NOT_RUN', error: expect.any(String), message: expect.any(String) });
  });
});

// The controller's and the store's tests: a stored conversation `c1` whose one turn `t1` shows the card `t1:k1`.
const CARD = 't1:k1';
const media = (extra: Partial<CardMedia>): CardMedia => ({ type: 'video', thumbnailUrl: '', durationMs: 8000, startMs: 1000, endMs: 3500, ...extra });
const HARBOUR: CardOption = { id: 'option-1', label: 'Harbour', media: media({ durationMs: 5000, startMs: 0, endMs: 2000, assetId: 'video_1', posterId: 'a1' }) };
const SKYLINE: CardOption = { id: 'option-2', label: 'Skyline', media: media({ stock: stock(1) }) };
const BRIDGE: CardOption = { id: 'option-3', label: 'Bridge', media: media({ stock: stock(2) }) };
const clipsCard = (options: CardOption[] = [SKYLINE, BRIDGE]): CardRow => ({ kind: 'card', id: CARD, callId: 'k1', type: 'clips', prompt: 'Which shot opens the video?', mode: 'multiple', allowTrim: true, options });
const choiceCard = (): CardRow => ({ kind: 'card', id: CARD, callId: 'k1', type: 'choice', prompt: 'Which length?', mode: 'single', allowTrim: false, options: [{ id: 'option-1', label: '30 s' }, { id: 'option-2', label: '60 s' }] });
const use = (...selected: string[]): CardPick => ({ action: 'use_selected', selected });
const conversationWith = (card: CardRow): Conversation => ({
  id: 'c1', projectId: 'p1', createdAt: 1, updatedAt: 2, notSent: [],
  turns: [{
    id: 't1', at: 1, user: 'Help me choose.', rows: [card], todo: { tasks: [] }, stop: 'done',
    messages: [{ role: 'user', text: 'Help me choose.' }, { role: 'assistant', text: '', calls: [{ id: 'k1', name: 'interact', input: {} }] }, { role: 'tool', id: 'k1', result: { success: true, cardId: CARD } }],
  }],
});
const put = (db: ProjectStore, conversation: Conversation) => db.putRow<ConversationRow>('settings', { id: conversationKey('p1', conversation.id), conversation });
/** The editor over `db`, bound to it as editor.tsx binds the real one. */
const editorOver = (db: ProjectStore, doc = world()) => createEditor(doc, { options: {
  loadAssets: async () => { const all = await db.library(); return { assets: all.assets, links: all.links.filter(l => l.projectId === 'p1') }; },
  linkAsset: async (id: string, linked: boolean) => { await (linked ? db.attach('p1', id) : db.detach('p1', id)); },
} });
/** One mounted panel on the stored conversation. The fake download follows addStockToProject: a linked asset is "already in the
 *  project", a library asset is only linked, any other is stored and linked. `before` runs first and may wait or throw. */
async function panel(card: CardRow, options: {
  over?: (db: ProjectStore) => ChatControllerDb; request?: (n: number, p: Panel) => Promise<void>; before?: (item: StockItem) => Promise<void> | void; project?: string[]; closed?: () => boolean; replies?: Step[][];
  /** The stored conversation (else the card's one turn), the chat model's stored window, and the summary's model call. */
  conversation?: Conversation; window?: number; summaryCall?: ChatControllerDeps['summaryCall'];
} = {}): Promise<Panel> {
  const db = setup();
  await db.putRow('projects', { id: 'p1' });
  await saveProviders(db, options.window === undefined ? PROVIDERS : { ...PROVIDERS, windows: { [JSON.stringify(['local', 'scripted'])]: options.window } });
  for (const id of options.project ?? []) { await db.putRow('assets', asset(id)); await db.attach('p1', id); }
  await put(db, options.conversation ?? conversationWith(card));
  const editor = editorOver(db);
  await editor.runtime.reloadAssets();
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const provider = new ScriptedProvider(options.replies ?? [[say('Done.'), stop('end')], [say('Done again.'), stop('end')]]);
  const added: string[] = [], downloads: string[] = [], signals: (AbortSignal | undefined)[] = [];
  const addStock = async (item: StockItem, signal?: AbortSignal) => {
    added.push(item.provider_id); signals.push(signal);
    await options.before?.(item);
    const found = asset(`stock-${item.provider_id}`, { durationMs: item.duration_ms }), alreadyInProject = (await db.projectAssets('p1')).some(l => l.assetId === found.id);
    if (!await db.row('assets', found.id)) { downloads.push(item.provider_id); await db.putRow('assets', found); }
    if (!alreadyInProject) await db.attach('p1', found.id);
    return { asset: found, alreadyInProject };
  };
  const controller = createChatController({
    projectId: 'p1', db: options.over?.(db) ?? db, runtime: () => options.closed?.() ? undefined : editor.runtime, executor, addStock, summaryCall: options.summaryCall,
    provider: readingProvider(provider, async n => { await options.request?.(n, p); }),
  });
  const p: Panel = { db, controller, executor, editor, provider, added, downloads, signals };
  mounted.push(p);
  await controller.mount();
  return p;
}
const view = (p: Panel): CardView | undefined => p.controller.getState().cards?.[CARD];
const submit = async (p: Panel, pick: CardPick) => { await p.controller.answerCard?.(CARD, pick); };
const linkedIds = async (p: Panel) => (await p.db.projectAssets('p1')).map(l => [l.assetId, l.agent_id]);
/** Waits until the conversation shows `turns` turns and the last one is stored and at rest. */
const done = (p: Panel, turns: number) => vi.waitFor(() => {
  const state = p.controller.getState();
  expect(state.turns).toHaveLength(turns);
  expect(state.turns.at(-1)?.canRevert).toBe(true);
}, WAIT);

const ANSWER: CardAnswer = { cardId: CARD, action: 'choose', selected: ['option-2'] }, BUBBLE = 'Which length? — 60 s';
/** compact.ts's estimate: 4 characters per token. */
const tokens = (text: string) => Math.ceil(text.length / 4);

describe('the stored answer (rulings 4, 5 and 6)', () => {
  it('13: the answer is stored on the turn it starts, stays there when the turn ends, and is there after a reload', async () => {
    const db = setup(), store = createChatStore(db), conversation = conversationWith(choiceCard());
    const begun = await store.beginTurn(conversation, BUBBLE, snapshot(world()), undefined, undefined, ANSWER);
    expect((await stored(db, 'c1'))?.turns.at(-1)?.answer).toEqual(ANSWER);
    await store.endTurn(conversation, begun, { rows: [], messages: [], todo: { tasks: [] }, stop: 'done' }, []);
    await db.close();
    const loaded = await createChatStore(setup(db.name)).load('p1', 'c1');
    expect(loaded?.turns.at(-1)?.answer).toEqual(ANSWER);
    expect(openCardIn(loaded?.turns ?? [], CARD)).toBeNull();
    expect(openCardIn(loaded?.turns.slice(0, 1) ?? [], CARD)?.id).toBe(CARD);
  });

  it('14: the model gets the answer\'s ids in the next request and in the one after it; the bubble has none', async () => {
    const db = setup(), store = createChatStore(db), conversation = conversationWith(choiceCard()), provider = new ScriptedProvider([[say('60 s it is.'), stop('end')], [say('Yes.'), stop('end')]]);
    const send = (text: string, answer?: CardAnswer) => sendTurn({ model: CHAT_MODEL, provider, executor: { execute: async () => ({ success: true }) }, tools: CHAT_TOOLS, store, conversation, text, answer, doc: world });
    await send(BUBBLE, ANSWER);
    const message = { role: 'user', text: `${BUBBLE}\n\nCard answer: ${JSON.stringify(ANSWER)}` };
    expect(provider.requests[0].messages.at(-1)).toEqual(message);
    await send('Are you sure?');
    expect(provider.requests[1].messages).toContainEqual(message);
    expect(provider.requests[1].messages.at(-1)).toEqual({ role: 'user', text: 'Are you sure?' });
    expect((await stored(db, 'c1'))?.turns.map((t: StoredTurn) => t.user)).toEqual(['Help me choose.', BUBBLE, 'Are you sure?']);
    expect(bubbleOf(choiceCard(), { action: 'choose', selected: ['option-2'] })).toBe(BUBBLE);
  });

  it('15: an answered card shows its answer and takes no other; Revert of the answer\'s turn opens it again', async () => {
    const p = await panel(choiceCard());
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
    await submit(p, { action: 'choose', selected: ['option-2'] });
    await done(p, 2);
    expect(p.controller.getState().turns[1].user).toBe(BUBBLE);
    expect(view(p)).toEqual({ answer: ANSWER, canSubmit: false, busy: false, error: null });
    await submit(p, { action: 'choose', selected: ['option-1'] });
    expect(p.controller.getState().turns).toHaveLength(2);
    p.controller.askRevert(p.controller.getState().turns[1].id);
    await p.controller.confirmRevert();
    expect(p.controller.getState().turns).toHaveLength(1);
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
  });

  it('16 (green in the red commit): a conversation stored before cards opens unchanged: its rows, its messages and its context', async () => {
    const db = setup(), old: Conversation = {
      id: 'c1', projectId: 'p1', createdAt: 1, updatedAt: 2, notSent: [{ id: 'n1', text: 'Later.', at: 1 }],
      turns: [{
        id: 't1', at: 1, user: 'Trim it.', todo: { tasks: [] }, stop: 'done', rows: [{ kind: 'text', text: 'Trimmed.' }, { kind: 'user', text: 'Thanks.' }],
        messages: [{ role: 'user', text: 'Trim it.' }, { role: 'assistant', text: 'Trimmed.', calls: [] }],
      }],
    };
    await put(db, structuredClone(old));
    const loaded = await createChatStore(db).load('p1', 'c1');
    expect(loaded).toEqual(old);
    expect(contextOf(loaded!)).toEqual(old.turns[0].messages);
    expect(await stored(db, 'c1')).toEqual(old);
  });

  it('17: a card made from a real stock search keeps what an import needs and never the provider\'s key', async () => {
    opened.push(projectStore);
    await saveKey(projectStore, 'pexels', 'SECRET-KEY');
    const found = { id: 33, duration: 8, image: 'https://images.example/33.jpg', width: 1920, height: 1080, url: 'https://pages.example/33', user: { name: 'Ada' }, video_files: [{ file_type: 'video/mp4', width: 1920, height: 1080, link: 'https://files.example/33.mp4' }] };
    const fetched = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ videos: [found] })));
    vi.stubGlobal('fetch', fetched);
    await mediaTools.group.handlers.searchExternalMedia({ query: 'harbour', type: 'video' }, {} as never);
    const lookup = (id: string) => mediaTools.candidate?.(id);
    expect(lookup('pexels-video-33')?.download_url).toBe('https://files.example/33.mp4');
    expect(lookup('pexels-video-34')).toBeUndefined();
    expect(JSON.stringify(fetched.mock.calls[0][1])).toContain('SECRET-KEY');
    const { card } = await open(withOption(clips(), { assetId: undefined, externalId: 'pexels-video-33' }), { candidate: id => lookup(id) ?? context().candidate(id) });
    expect(card?.options[0].media?.stock).toMatchObject({ provider: 'pexels', provider_id: '33', download_url: 'https://files.example/33.mp4' });
    expect(JSON.stringify(card)).not.toContain('SECRET-KEY');
  });
});

describe('submitting a card (rulings 7, 9 and 11)', () => {
  it('18: a submit is refused with no pick, while a turn runs, while a Revert is pending and while an import runs', async () => {
    const reply = hold(), download = hold();
    const p = await panel(clipsCard(), { request: async n => { if (n === 0) await reply.promise; }, before: () => download.promise });
    expect(view(p)?.canSubmit).toBe(true);
    await submit(p, use());
    await submit(p, use('option-9'));
    expect(p.controller.getState().turns).toHaveLength(1);
    // A turn runs.
    expect(p.controller.send('Wait.')).toBe(true);
    expect(view(p)?.canSubmit).toBe(false);
    await submit(p, use('option-2'));
    reply.open();
    await done(p, 2);
    // A Revert is pending.
    p.controller.askRevert(p.controller.getState().turns[1].id);
    const reverting = p.controller.confirmRevert();
    expect(view(p)?.canSubmit).toBe(false);
    await submit(p, use('option-2'));
    await reverting;
    expect(p.controller.getState().turns).toHaveLength(1);
    expect(p.added).toEqual([]);
    // An import runs.
    const first = submit(p, use('option-2'));
    expect(view(p)).toEqual({ answer: null, canSubmit: false, busy: true, error: null });
    expect(p.controller.send('Now?')).toBe(false);
    await submit(p, use('option-3'));
    download.open();
    await first;
    await done(p, 2);
    expect(p.added).toEqual(['1']);
  });

  it('19: only the chosen stock clips are imported, before the turn starts; the answer has the clamped trims and every chosen clip\'s project asset id', async () => {
    const during: ChatState[] = [], atRequest: { linked: string[][]; asset?: string }[] = [];
    const p: Panel = await panel(clipsCard([HARBOUR, SKYLINE, BRIDGE]), {
      project: ['a1'], before: () => { during.push(p.controller.getState()); },
      request: async (_n, now) => { atRequest.push({ linked: await linkedIds(now), asset: now.editor.runtime.tools.asset('video_2')?.id }); },
    });
    await submit(p, { action: 'use_selected', selected: ['option-3', 'option-1'], trims: { 'option-3': { start: -1, end: 99 } } });
    expect(p.added).toEqual(['2']);
    expect(during.map(s => [s.turns.length, s.running])).toEqual([[1, false]]);
    await done(p, 2);
    expect(atRequest).toEqual([{ linked: [['a1', 'video_1'], ['stock-2', 'video_2']], asset: 'stock-2' }]);
    expect(p.controller.getState().turns[1].user).toBe('Which shot opens the video? — Harbour, Bridge');
    expect(view(p)?.answer).toEqual({
      cardId: CARD, action: 'use_selected', selected: ['option-1', 'option-3'], trims: { 'option-1': { start: 0, end: 2 }, 'option-3': { start: 0, end: 8 } }, assets: { 'option-1': 'video_1', 'option-3': 'video_2' },
    });
  });

  it('20: when one import fails no turn starts, the card names that clip and the other clip\'s link is taken back; a second try reuses its file and makes one undo entry', async () => {
    let fail = true;
    const p = await panel(clipsCard(), { before: item => { if (fail && item.provider_id === '1') throw new Error('The pexels download answered 503.'); } });
    await submit(p, use('option-2', 'option-3'));
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: expect.stringMatching(/Skyline.*503/) });
    expect(view(p)?.error).not.toContain('Bridge');
    expect(p.added).toEqual(['1', '2']);
    expect(p.controller.getState().turns).toHaveLength(1);
    expect(p.provider.requests).toHaveLength(0);
    expect(await linkedIds(p)).toEqual([]);
    expect(p.editor.labels()).toEqual([]);
    fail = false;
    await submit(p, use('option-2', 'option-3'));
    await done(p, 2);
    expect(p.downloads).toEqual(['2', '1']);
    expect(p.editor.labels()).toEqual(['Add media']);
    expect(p.editor.bus.undoStack[0].assetIds).toEqual(['stock-1', 'stock-2']);
    expect(view(p)?.error).toBeNull();
  });

  it('21: AI picks and Skip start the turn and import nothing; a card without clips has neither', async () => {
    for (const [action, name] of [['ai_picks', 'AI picks'], ['skip', 'Skip']] as const) {
      const p = await panel(clipsCard());
      await submit(p, { action, selected: ['option-2'] });
      expect(p.controller.getState().turns.at(-1)?.user).toBe(`Which shot opens the video? — ${name}`);
      await done(p, 2);
      const options = [{ id: 'option-2', label: 'Skyline', externalId: 'pexels-video-1' }, { id: 'option-3', label: 'Bridge', externalId: 'pexels-video-2' }];
      expect(view(p)?.answer).toEqual({ cardId: CARD, action, selected: [], ...(action === 'ai_picks' ? { options } : {}) });
      expect(p.added).toEqual([]);
      expect(await linkedIds(p)).toEqual([]);
      expect(p.editor.labels()).toEqual([]);
    }
    const plain = await panel(choiceCard());
    await submit(plain, { action: 'skip', selected: [] });
    expect(plain.controller.getState().turns).toHaveLength(1);
  });

  it('22: when the turn\'s first write fails, or the project closes during the import, no turn is stored: the card stays open, the links are taken back and there is no undo entry', async () => {
    let failing!: ReturnType<typeof failingNext>;
    const p = await panel(clipsCard(), { over: db => (failing = failingNext(db)).db });
    failing.arm();
    await submit(p, use('option-2'));
    const state = p.controller.getState();
    expect(state.sendError).toBe('Your message couldn\'t be saved, so it wasn\'t sent. Try again.');
    // The composer gets nothing back: sent from there, the text would lose the ids.
    expect(state.returnedText).toBeNull();
    expect(state.turns).toHaveLength(1);
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
    expect(p.added).toEqual(['1']);
    expect(await linkedIds(p)).toEqual([]);
    expect(p.editor.labels()).toEqual([]);
    for (const stops of [true, false]) {
      const download = hold();
      let closed = false;
      const q = await panel(clipsCard(), { before: () => download.promise, closed: () => closed });
      const pending = submit(q, use('option-2'));
      closed = true;
      // The app's order (closeChat, then the runtime's uninstall); without stop() the turn's start is what refuses.
      if (stops) { q.controller.stop(); q.controller.unmount(); expect(q.signals[0]?.aborted).toBe(true); }
      download.open();
      if (stops) { await q.controller.settled(); expect(await linkedIds(q)).toEqual([]); }
      await pending;
      expect(await linkedIds(q)).toEqual([]);
      expect(q.downloads).toEqual(['1']);
      expect(q.provider.requests).toHaveLength(0);
      expect((await stored(q.db, 'c1'))?.turns).toHaveLength(1);
      expect(q.editor.labels()).toEqual([]);
    }
  });

  it('23: a trim is kept inside the source, one that is no range there gives the option\'s own range, and the counter reads "n selected"', () => {
    const clip = media({}), own = { start: 1, end: 3.5 };
    expect(clampTrim(clip)).toEqual(own);
    expect(clampTrim(clip, { start: 2, end: 4 })).toEqual({ start: 2, end: 4 });
    expect(clampTrim(clip, { start: -1, end: 99 })).toEqual({ start: 0, end: 8 });
    for (const trim of [{ start: 5, end: 2 }, { start: 9, end: 12 }, { start: NaN, end: 3 }, { start: 1, end: NaN }]) expect(clampTrim(clip, trim)).toEqual(own);
    expect(clampTrim(media({ durationMs: null }), { start: 0, end: 90 })).toEqual({ start: 0, end: 90 });
    expect([0, 1, 3].map(counter)).toEqual(['0 selected', '1 selected', '3 selected']);
  });

  it('27: a panel that is unmounted during the import still gets its turn: the watcher starts again for it and stops at its end', async () => {
    const download = hold(), p = await panel(clipsCard(), { before: () => download.promise });
    const start = vi.spyOn(p.executor.watcher, 'start'), halt = vi.spyOn(p.executor.watcher, 'stop');
    const pending = submit(p, use('option-2'));
    expect(view(p)?.busy).toBe(true);
    p.controller.unmount();
    expect([start.mock.calls.length, halt.mock.calls.length]).toEqual([0, 1]);
    download.open();
    await pending;
    await done(p, 2);
    expect(p.provider.requests).toHaveLength(1);
    expect([start.mock.calls.length, halt.mock.calls.length]).toEqual([1, 2]);
  });

  it('28: a card has its view in the first state that shows it, while its turn still runs; it takes an answer once the turn ends', async () => {
    const p = await panel(choiceCard(), { replies: [[...toolCall('k9', 'interact', choice()), stop('tool_calls')]] }), views: (CardView | undefined)[] = [];
    p.controller.subscribe(() => { const state = p.controller.getState(); for (const row of state.turns[1]?.rows ?? []) if (row.kind === 'card') views.push(state.cards?.[row.id]); });
    p.controller.send('Ask me.');
    await done(p, 2);
    expect(views[0]).toEqual({ answer: null, canSubmit: false, busy: false, error: null });
    expect(views).not.toContain(undefined);
    expect(views.at(-1)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
  });

  /** A clips call that offers these assets. */
  const offer = (callId: string, ...ids: string[]): Step[] => [...toolCall(callId, 'interact', { type: 'clips', prompt: 'Which shot?', options: ids.map(assetId => ({ assetId, label: assetId, range: { start: 0, end: 2 } })) }), stop('tool_calls')];
  const shown = (...posters: string[]) => expect.objectContaining({ kind: 'card', options: posters.map(posterId => expect.objectContaining({ media: expect.objectContaining({ posterId }) })) });

  it('29: a card can offer a file that came into the project after the editor read its media; when that new read fails, the check uses what it has', async () => {
    const p = await panel(choiceCard(), { project: ['a1'], replies: [offer('k9', 'video_1', 'video_2')] });
    await p.db.putRow('assets', asset('a2'));
    await p.db.attach('p1', 'a2');
    p.controller.send('Ask me.');
    await done(p, 2);
    expect(p.controller.getState().turns[1].rows[0]).toEqual(shown('a1', 'a2'));
    expect((await open(clips(), { reload: async () => { throw new Error('The media could not be read.'); } })).card?.options).toHaveLength(2);
  });

  it('30: a card refuses a library file that the project does not have; a project file may also be named by its stored id', async () => {
    const p = await panel(choiceCard(), { project: ['a1', 'a2'], replies: [offer('k8', 'video_1', 'library-1'), offer('k9', 'video_1', 'a2')] });
    await p.db.putRow('assets', asset('library-1'));
    await p.editor.runtime.reloadAssets();
    expect(p.editor.runtime.tools.asset('library-1')?.id).toBe('library-1');
    p.controller.send('Ask me.');
    await done(p, 2);
    const turn = p.controller.getState().turns[1];
    expect(turn.calls.k8?.result).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT', error: expect.stringContaining('unknown asset \'library-1\'') });
    expect(turn.rows[1]).toEqual(shown('a1', 'a2'));
  });

  it('32: a card for one choice takes no answer with two picks and stays open for one', async () => {
    const p = await panel(choiceCard());
    await submit(p, { action: 'choose', selected: ['option-1', 'option-2'] });
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
    expect(p.controller.getState().turns).toHaveLength(1);
    await submit(p, { action: 'choose', selected: ['option-1'] });
    await done(p, 2);
    expect(view(p)?.answer?.selected).toEqual(['option-1']);
  });

  it('33: Stop during an import opens the card again with no error: no turn starts, and the clip that was already in is taken back', async () => {
    // Clip 2's download ends only by its signal, as a fetch does.
    const p: Panel = await panel(clipsCard(), { before: item => item.provider_id === '2' ? new Promise<void>((_, reject) => { p.signals[1]!.addEventListener('abort', () => reject(new Error('This operation was aborted'))); }) : undefined });
    const pending = submit(p, use('option-2', 'option-3'));
    expect(view(p)?.busy).toBe(true);
    await vi.waitFor(async () => { expect(p.added).toEqual(['1', '2']); expect(await linkedIds(p)).toEqual([['stock-1', 'video_1']]); }, WAIT);
    p.controller.stop();
    await pending;
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
    expect(p.controller.getState().turns).toHaveLength(1);
    expect(p.provider.requests).toHaveLength(0);
    expect(await linkedIds(p)).toEqual([]);
    expect(p.editor.labels()).toEqual([]);
  });

  it('34: after a reload "AI picks" gives the model\'s tools the card\'s stock clips again, before the turn\'s first request', async () => {
    const found = () => [41, 42].map(n => mediaTools.candidate?.(`pexels-video-${n}`)), atRequest: unknown[] = [];
    const p = await panel(clipsCard([HARBOUR, { ...SKYLINE, media: media({ stock: stock(41) }) }, { ...BRIDGE, media: media({ stock: stock(42) }) }]), { request: async () => { atRequest.push(found()); } });
    expect(found()).toEqual([undefined, undefined]);
    await submit(p, { action: 'ai_picks', selected: [] });
    expect(found()).toEqual([stock(41), stock(42)]);
    await done(p, 2);
    expect(atRequest).toEqual([[stock(41), stock(42)]]);
  });

  it('40: the check before the summary counts the answer\'s data: an answer whose bubble alone stays at 80 % of the window is summarised for', async () => {
    const window = 1000, conversation = conversationWith(choiceCard()), [cardTurn] = conversation.turns;
    // After the last usage come the card's result and the new message. This usage puts them at exactly 80 % with the bubble alone.
    const input = 0.8 * window - tokens(JSON.stringify({ success: true, cardId: CARD })) - tokens(BUBBLE);
    expect(tokens(userText(BUBBLE, ANSWER))).toBeGreaterThan(tokens(BUBBLE));
    conversation.turns = [
      { id: 't0', at: 0, user: 'Hello.', rows: [{ kind: 'text', text: 'Hello to you.' }], todo: { tasks: [] }, stop: 'done', messages: [{ role: 'user', text: 'Hello.' }, { role: 'assistant', text: 'Hello to you.', calls: [] }] },
      { ...cardTurn, usage: { input: input - 1, output: 1 } },
    ];
    const summaryCall = vi.fn(async () => ({ text: 'They said hello.' })), p = await panel(choiceCard(), { conversation, window, summaryCall });
    await submit(p, { action: 'choose', selected: ['option-2'] });
    await done(p, 3);
    expect(p.controller.getState().turns[2].user).toBe(BUBBLE);
    expect(summaryCall).toHaveBeenCalledTimes(1);
  });

  it('41: the fit check counts the answer\'s data: when only the bubble fits the window no turn is stored and no request goes out, the error names the model, the card stays open and the clip\'s link is taken back', async () => {
    const bubble = 'Which shot opens the video? — Skyline';
    const answer: CardAnswer = { cardId: CARD, action: 'use_selected', selected: ['option-2'], trims: { 'option-2': { start: 1, end: 3.5 } }, assets: { 'option-2': 'video_1' } };
    // A message is refused from 80 % of the window on: bubble and data are the whole window, the bubble alone is under 80 % of it.
    const window = tokens(userText(bubble, answer));
    expect(tokens(bubble)).toBeLessThan(0.8 * window);
    const p = await panel(clipsCard([SKYLINE]), { window });
    await submit(p, use('option-2'));
    const state = p.controller.getState();
    expect(state.turns).toHaveLength(1);
    expect(state.sendError).toContain('too long for scripted\'s context window');
    expect(state.returnedText).toBeNull();
    expect(view(p)).toEqual({ answer: null, canSubmit: true, busy: false, error: null });
    expect((await stored(p.db, 'c1'))?.turns).toHaveLength(1);
    expect(p.provider.requests).toHaveLength(0);
    expect(p.added).toEqual(['1']);
    expect(await linkedIds(p)).toEqual([]);
    expect(p.editor.labels()).toEqual([]);
  });

  it('42: Retry on a turn that a card\'s answer started sends the answer again: the new turn has it, the model gets its data, and the card still shows it and takes no other', async () => {
    const p = await panel(choiceCard(), { replies: [[() => { throw new ChatProviderError('PROVIDER_SERVER_ERROR', 'https://api.example.com answered 503'); }], [say('60 s it is.'), stop('end')]] });
    await submit(p, { action: 'choose', selected: ['option-2'] });
    await done(p, 2);
    const failed = p.controller.getState().turns[1];
    expect(failed.canRetry).toBe(true);
    expect(p.controller.retry(failed.id)).toBe(true);
    await p.controller.settled();
    const turns = (await stored(p.db, 'c1'))?.turns ?? [];
    expect(turns).toHaveLength(2);
    expect(turns[1].id).not.toBe(failed.id);
    expect(turns[1]).toMatchObject({ user: BUBBLE, stop: 'done' });
    expect(turns[1].answer).toEqual(ANSWER);
    expect(p.provider.requests).toHaveLength(2);
    expect(p.provider.requests[1].messages.at(-1)).toEqual({ role: 'user', text: userText(BUBBLE, ANSWER) });
    expect(view(p)).toEqual({ answer: ANSWER, canSubmit: false, busy: false, error: null });
    await submit(p, { action: 'choose', selected: ['option-1'] });
    expect(p.controller.getState().turns).toHaveLength(2);
  });

  it('44 (row 17): a Stop ends the turn within 1 s also when the read before a card never ends: no card, the message that waits becomes not-sent, the next request closes the call, and a late end of the read changes nothing', async () => {
    const reading = hold(), p = await panel(choiceCard(), { project: ['a1', 'a2'], replies: [offer('k9', 'video_1', 'video_2'), [say('Fine.'), stop('end')]] });
    const reload = vi.fn(() => reading.promise);
    p.editor.runtime.reloadAssets = reload;
    p.controller.send('Ask me.');
    await vi.waitFor(() => expect(reload).toHaveBeenCalled(), WAIT);
    expect(p.controller.send('Use the harbour.')).toBe(true);
    // The clock is a fake one, which waitFor moves at each check, as in t20-stop.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const from = performance.now();
      p.controller.stop();
      await vi.waitFor(() => expect(p.controller.getState().running).toBe(false), { ...WAIT, interval: 10 });
      expect(performance.now() - from).toBeLessThanOrEqual(1000);
    } finally { vi.useRealTimers(); }
    const ended = () => {
      const turn = p.controller.getState().turns[1];
      expect(turn.stop).toBe('stopped');
      expect(turn.rows).toEqual([{ kind: 'event', text: 'Response stopped by user' }]);
    };
    ended();
    expect(p.controller.getState().notSent.map(n => n.text)).toEqual(['Use the harbour.']);
    reading.open();
    p.controller.send('Go on.');
    await done(p, 3);
    ended();
    expect(p.provider.requests).toHaveLength(2);
    expect(p.provider.requests[1].messages.slice(-2)).toEqual([{ role: 'tool', id: 'k9', result: NOT_RUN }, { role: 'user', text: 'Go on.' }]);
  });

  it('45 (row 39): "AI picks" on a card that a summary now covers gives the model every option\'s label and id, a project asset\'s and a stock candidate\'s', async () => {
    const conversation = conversationWith(clipsCard([HARBOUR, SKYLINE])), window = 1000;
    conversation.turns.push({
      id: 't2', at: 2, user: 'Wait.', rows: [{ kind: 'text', text: 'I am waiting.' }], todo: { tasks: [] }, stop: 'done', usage: { input: 0.8 * window, output: 1 },
      messages: [{ role: 'user', text: 'Wait.' }, { role: 'assistant', text: 'I am waiting.', calls: [] }],
    });
    const summaryCall = vi.fn(async () => ({ text: 'They have to choose a shot.' })), p = await panel(choiceCard(), { conversation, window, summaryCall });
    await submit(p, { action: 'ai_picks', selected: [] });
    await done(p, 3);
    expect(summaryCall).toHaveBeenCalledTimes(1);
    const { messages } = p.provider.requests[0], last = messages.at(-1);
    // The card's own turn is gone from the request.
    expect(messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
    const [bubble, data] = (last?.role === 'user' ? last.text : '').split('\n\nCard answer: ');
    expect(bubble).toBe('Which shot opens the video? — AI picks');
    expect(JSON.parse(data)).toEqual({
      cardId: CARD, action: 'ai_picks', selected: [],
      options: [{ id: 'option-1', label: 'Harbour', assetId: 'video_1' }, { id: 'option-2', label: 'Skyline', externalId: 'pexels-video-1' }],
    });
  });
});

describe('the imported clips in the undo history (ruling 8)', () => {
  it('24: one submit of two clips is one "Add media" entry; Undo unlinks both, Redo links them again with the same agent ids', async () => {
    const p = await panel(clipsCard()), before = structuredClone(p.editor.doc);
    await submit(p, use('option-2', 'option-3'));
    expect(p.editor.labels()).toEqual(['Add media']);
    await done(p, 2);
    const both = [['stock-1', 'video_1'], ['stock-2', 'video_2']];
    expect(await linkedIds(p)).toEqual(both);
    // relink runs on one chain, so an empty one waits for those before it.
    const settled = () => p.editor.runtime.relink?.([], true);
    p.editor.intent({ type: 'undo' });
    await settled();
    expect(await linkedIds(p)).toEqual([]);
    expect(p.editor.runtime.tools.asset('video_1')).toBeUndefined();
    expect((await p.db.library()).assets.map(a => a.id).sort()).toEqual(['stock-1', 'stock-2']);
    p.editor.intent({ type: 'redo' });
    p.editor.intent({ type: 'undo' });
    p.editor.intent({ type: 'redo' });
    await settled();
    expect(await linkedIds(p)).toEqual(both);
    expect(p.editor.runtime.tools.asset('video_2')?.id).toBe('stock-2');
    expect(p.editor.doc).toEqual(before);
  });

  it('25: clips that are already in the project make no entry, also on a second submit after a Revert of the first', async () => {
    const p = await panel(clipsCard(), { project: ['stock-1'] });
    await submit(p, use('option-2'));
    expect(p.added).toEqual(['1']);
    await done(p, 2);
    expect(p.editor.labels()).toEqual([]);
    const q = await panel(clipsCard());
    await submit(q, use('option-2', 'option-3'));
    await done(q, 2);
    expect(q.editor.labels()).toEqual(['Add media']);
    q.controller.askRevert(q.controller.getState().turns[1].id);
    await q.controller.confirmRevert();
    expect(view(q)?.answer).toBeNull();
    await submit(q, use('option-2', 'option-3'));
    await done(q, 2);
    expect(q.editor.labels()).toEqual(['Add media']);
    expect(await linkedIds(q)).toEqual([['stock-1', 'video_1'], ['stock-2', 'video_2']]);
  });

  it('26: the entry still unlinks after the history was stored and read again', async () => {
    const db = setup(), first = editorOver(db);
    await db.putRow('projects', { id: 'p1' });
    await db.putRow('assets', asset('a1'));
    await db.attach('p1', 'a1');
    first.bus.addLinks?.(['a1']);
    expect(first.labels()).toEqual(['Add media']);
    await db.putRow('settings', { id: 'history:p1', undo: first.bus.undoStack });
    const row = await db.row<{ undo: HistoryEntry[] }>('settings', 'history:p1'), second = editorOver(db);
    second.bus.restore(row!.undo, []);
    second.intent({ type: 'undo' });
    await second.runtime.relink?.([], true);
    expect(await db.projectAssets('p1')).toEqual([]);
    expect(second.bus.canRedo()).toBe(true);
  });

  /** A store whose project `p1` has the assets `linked`. */
  async function projectWith(...linked: string[]) {
    const db = setup();
    await db.putRow('projects', { id: 'p1' });
    for (const id of linked) { await db.putRow('assets', asset(id)); await db.attach('p1', id); }
    return db;
  }

  it('35: media read for a project that was left does not replace the list of the project that is open now', async () => {
    const listeners = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal('document', { ...listeners(), visibilityState: 'visible' });
    vi.stubGlobal('window', listeners());
    const db = await projectWith('a1'), left = editorOver(db);
    await left.runtime.reloadAssets();
    await db.putRow('projects', { id: 'p2' });
    await db.putRow('assets', asset('b1'));
    await db.attach('p2', 'b1');
    const uninstall = installRuntime({ document: world(), update: () => {}, subscribe: () => () => {} } as never, db, 'p2');
    try {
      await vi.waitFor(() => expect(page.graphics).toEqual([{ agentId: 'video_1', id: 'b1' }]), WAIT);
      await left.runtime.reloadAssets();
      expect(page.graphics).toEqual([{ agentId: 'video_1', id: 'b1' }]);
    } finally { uninstall(); }
  });

  it('36: a clip that the document still uses, on a track or in a layout cell, keeps its link; the others lose theirs', async () => {
    const layout = layoutRecord({ id: 'l1', trackId: 'V1', display: { from: 4000, to: 8000 }, layoutType: 'split-horizontal', width: 1920, height: 1080 });
    layout.details.cells[1].source = cellSource(asset('in-cell'));
    const db = await projectWith('on-track', 'in-cell', 'unused'), clip = video('v1', 'V1', 0, 4000);
    const editor = editorOver(db, build({ tracks: [mkTrack('V1', 'video')], items: [{ ...clip, metadata: { assetId: 'on-track' } }, layout] }));
    await editor.runtime.relink?.(['on-track', 'in-cell', 'unused'], false);
    expect((await db.projectAssets('p1')).map(l => l.assetId).sort()).toEqual(['in-cell', 'on-track']);
  });

  it('37: a link that cannot be made does not stop the others: the index is read again and one notice names the failure', async () => {
    const db = await projectWith(), editor = editorOver(db);
    await db.putRow('assets', asset('a1'));
    page.notices = [];
    await editor.runtime.relink?.(['gone-1', 'gone-2', 'a1'], true);
    expect((await db.projectAssets('p1')).map(l => l.assetId)).toEqual(['a1']);
    expect(editor.runtime.tools.asset('video_1')?.id).toBe('a1');
    expect(page.notices).toEqual([expect.stringContaining('no longer exists')]);
  });
});
