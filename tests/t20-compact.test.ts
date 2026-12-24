// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3b, compaction and the fit check (ticket rows 30, 41; lane E scratch `t20-3b-plan (C).md` and `t20-slice3-plan-v2.md`
// §6, §8.2; C19-C25: `t20-3b-fix-brief (C).md`; C26: `t20-3b-merge2-brief (C).md`; C27-C31: `t20-merge3-brief (C).md`; C32-C35: `t20-merge8-brief (C).md`; C36-C38: `t20-m9-brief (C).md`; C39, C40: `t20-m11-brief (C).md`; C41, C42: `t20-m12-brief (C).md`). Each test's first failing expect is one the code before it cannot meet; C2, C3,
// C25, C31 and C37 are pins. The model, the summary call and the database are fakes: nothing leaves the process.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fileKey, type ChatAttachment, type FileRow } from '../apps/web/src/chat/attachments';
import { SUMMARY_PROMPT, transcriptOf } from '../apps/web/src/chat/compact';
import { createChatController, type ChatController, type ChatControllerDb, type ChatState } from '../apps/web/src/chat/controller';
import { ChatProviderError } from '../apps/web/src/chat/errors';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import type { TurnResult } from '../apps/web/src/chat/loop';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import {
  contextOf, conversationKey, createChatStore, NOT_RUN,
  type ChatStore, type Compacted, type Conversation, type ConversationRow,
} from '../apps/web/src/chat/store';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import { readAnswer, unfinished, type Protocol } from '../apps/web/src/settings/protocols';
import { saveProviders, type Connection, type ProviderSettings } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { snapshot } from '../apps/web/src/timeline/bus';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

// The helpers are cut-down copies of tests/t20-panel.test.ts's (a test file is never imported: its tests would register here).
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const PROVIDERS: ProviderSettings = { connections: [LOCAL], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' };
const KEY = JSON.stringify(['local', 'scripted']);
const WAIT = { timeout: 5000 };
const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

const opened: ProjectStore[] = [];
function setup() {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media); opened.push(db); return db;
}
const stored = async (db: ProjectStore, conversationId: string | null): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey('p1', conversationId ?? '')))?.conversation;

/** A ChatControllerDb whose next put that `match` accepts throws once after arm(). */
function failing(db: ProjectStore, match: (value: { before?: unknown; conversation?: Conversation }) => boolean) {
  let armed = false;
  const wrapped: ChatControllerDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      if (armed && match(value as unknown as { before?: unknown; conversation?: Conversation })) { armed = false; throw new Error('disk full'); }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    projectAssets: (projectId: string) => db.projectAssets(projectId),
    library: () => db.library(),
  };
  return { db: wrapped, arm: () => { armed = true; } };
}

/** One summary call: its arguments, and the controller's state and the number of chat requests when it was made. */
interface Call { model: unknown; system: string; user: string; maxTokens?: number; state: ChatState; requests: number }
/** What the summary call answers: a text alone, or with the provider's cut or output count. */
type Summary = string | { text: string; cut?: true; output?: number };
interface Chat { db: ProjectStore; controller: ChatController; provider: ScriptedProvider; calls: Call[]; watcher: { stop(): void } }
const mounted: Chat[] = [];
const SUMMARY = 'The user had the start trimmed.';
/** One mounted controller. `window` is the model's stored window (default 1,000; null stores none). `summary` answers the summary call (default SUMMARY). */
async function chat(options: {
  db?: ProjectStore; over?: ChatControllerDb; window?: number | null; replies?: Step[][]; summary?: (signal: AbortSignal) => Summary; gone?: () => boolean;
} = {}): Promise<Chat> {
  const db = options.db ?? setup(), size = options.window === undefined ? 1000 : options.window;
  await saveProviders(db, size === null ? PROVIDERS : { ...PROVIDERS, windows: { [KEY]: size } });
  const editor = createEditor(world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const provider = new ScriptedProvider(options.replies ?? []), calls: Call[] = [];
  const controller: ChatController = createChatController({
    projectId: 'p1', db: options.over ?? db, runtime: () => options.gone?.() ? undefined : editor.runtime, executor, provider,
    summaryCall: async (model, turn, signal) => {
      calls.push({ model, ...turn, state: controller.getState(), requests: provider.requests.length });
      const answer = options.summary ? options.summary(signal) : SUMMARY;
      return typeof answer === 'string' ? { text: answer } : answer;
    },
  });
  const c: Chat = { db, controller, provider, calls, watcher: executor.watcher };
  mounted.push(c);
  await controller.mount();
  return c;
}
beforeEach(() => useIds());
afterEach(async () => {
  for (const c of mounted.splice(0)) { await c.controller.settled(); c.controller.unmount(); c.watcher.stop(); }
  vi.restoreAllMocks();
  for (const db of opened.splice(0)) await db.close();
  resetIds();
});

const state = (c: Chat): ChatState => c.controller.getState();
const row = (c: Chat) => stored(c.db, state(c).conversationId);
/** Sends `text` and waits until it is the last of `turns` ended turns. */
async function send(c: Chat, text: string, turns: number, files?: ChatAttachment[]) {
  expect(c.controller.send(text, files)).toBe(true);
  await vi.waitFor(() => {
    expect(state(c).turns).toHaveLength(turns);
    expect(state(c).turns.at(-1)?.canRevert).toBe(true);
  }, WAIT);
}
const usage = (input: number, output: number): Step => ({ type: 'usage', input, output });
/** The usage of a reply whose input is partly cached: `input` is the rest. */
const cached = (input: number, cacheRead: number, cacheWrite: number, output: number): Step => ({ type: 'usage', input, output, cacheRead, cacheWrite });
const reply = (text: string, ...more: Step[]): Step[] => [say(text), ...more, stop('end')];
const user = (text: string): ChatMessage => ({ role: 'user', text });
const assistant = (text: string): ChatMessage => ({ role: 'assistant', text, calls: [] });
const failed = (why: string) => ({ kind: 'event', text: `Couldn't summarise earlier messages: ${why}` });
/** The first two replies of most tests: after them the last usage is 900 of the 1,000-token window. */
const FULL = [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(850, 50))];
/** Sends the two messages FULL answers. */
async function fill(c: Chat) { await send(c, 'Trim the start.', 1); await send(c, 'Add a title.', 2); }
const FULL_CONTEXT = [user('Trim the start.'), assistant('Trimmed the start.'), user('Add a title.'), assistant('Added a title.')];
/** The summary at the start of `text`, the first kept turn's user message. */
const summarised = (text: string, summary = SUMMARY) => user(`Summary of the earlier conversation:\n${summary}\n\n${text}`);
/** About 1,650 tokens at 4 characters each: over 80 % of a 2,000-token window, and under the window itself. */
const BIG = 'b'.repeat(6600);
/** The characters of the tool list, which every request carries. */
const TOOLS = JSON.stringify(CHAT_TOOLS).length;
/** For the rows that use the estimate: 80 % of it is the tool list and 1,500 tokens. The editor state of world() and short texts fit in those, LONG doesn't. */
const ROOMY = Math.ceil((TOOLS / 4 + 1500) / 0.8);
const LONG = 'l'.repeat(16_000);
/** A file of `size` bytes by its own account; the content doesn't matter here. */
const file = (name: string, type: string, size: number): ChatAttachment => ({ id: `id-${name}`, name, type, size, data: 'AAAA' });
const meta = ({ data: _, ...rest }: ChatAttachment) => rest;

describe('compaction at a turn\'s start (ticket row 41)', () => {
  it('C1 (row 41): over 80 % of the window, one call summarises every turn but the newest; the marker is stored and the request starts with the summary', async () => {
    const c = await chat({ replies: [...FULL, reply('Added music.', usage(200, 10))], summary: () => `  ${SUMMARY}\n` });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    const [call] = c.calls, { turns } = state(c);
    expect(call).toMatchObject({ model: { connection: LOCAL, model: 'scripted' }, system: SUMMARY_PROMPT, user: 'User: Trim the start.\nAssistant: Trimmed the start.', requests: 2 });
    expect(SUMMARY_PROMPT).not.toBe('');
    // While the call runs: the user's text in the pending bubble, and no new turn.
    expect(call.state).toMatchObject({ running: true, summarising: true, pending: 'Now add music.' });
    expect(call.state.turns).toHaveLength(2);
    expect(state(c).summarising).toBe(false);
    expect((await row(c))?.compacted).toEqual({ text: SUMMARY, throughTurnId: turns[0].id, atTurnId: turns[2].id });
    expect(c.provider.requests[2].messages).toEqual([summarised('Add a title.'), assistant('Added a title.'), user('Now add music.')]);
    // The stored transcript keeps every message.
    expect((await row(c))?.turns.map(t => t.messages.length)).toEqual([2, 2, 2]);
  });

  it('C2 (pin; row 41): at exactly 80 % of the window there is no call, and neither new field is stored', async () => {
    const c = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(780, 19)), reply('Added music.')] });
    await fill(c);
    // 799 tokens and one for the text: 800 of 1,000.
    await send(c, 'Go.', 3);
    expect(c.calls).toEqual([]);
    const conversation = await row(c);
    expect(conversation).not.toHaveProperty('compacted');
    for (const turn of conversation?.turns ?? []) expect(turn).not.toHaveProperty('notice');
    expect(c.provider.requests[2].messages).toEqual([...FULL_CONTEXT, user('Go.')]);
  });

  it('C3 (pin; G7b): with no known window nothing is summarised or refused, whatever the usage and the length', async () => {
    const c = await chat({ window: null, replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(900_000, 50)), reply('Read it.')] });
    await fill(c);
    const text = 'x'.repeat(400_000);
    await send(c, text, 3);
    expect(c.calls).toEqual([]);
    expect(state(c).sendError).toBeNull();
    expect(c.provider.requests).toHaveLength(3);
    // Sent and stored whole.
    expect(c.provider.requests[2].messages.at(-1)).toEqual(user(text));
    expect((await row(c))?.turns[2].messages[0]).toEqual(user(text));
  });

  it('C25 (pin; row 41): one token over 80 % of the window makes one call', async () => {
    const c = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(780, 19)), reply('Added music.')] });
    await fill(c);
    // 799 tokens and two for the text: 801 of 1,000.
    await send(c, 'Go on', 3);
    expect(c.calls).toHaveLength(1);
  });

  it('C20 (row 41; review M2): what came after the last reported usage counts too: a later turn that ended without usage, and a tool result after the request that reported it', async () => {
    const down: Step = () => { throw new Error('down'); };
    const c = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), [down], reply('Read it.')] });
    await send(c, 'Trim the start.', 1);
    await send(c, 'x'.repeat(3000), 2);
    expect(state(c).turns[1].stop).toBe('error');
    // 120 reported and 750 for turn 2's text.
    await send(c, 'Go.', 3);
    expect(c.calls).toHaveLength(1);

    const db = setup(), store = createChatStore(db), conversation = store.create('p1');
    const first = await store.beginTurn(conversation, 'Trim the start.', snapshot(world()));
    await store.endTurn(conversation, first, { stop: 'done', rows: [], messages: [assistant('Trimmed the start.')], todo: { tasks: [] } }, []);
    const second = await store.beginTurn(conversation, 'How many clips?', snapshot(world()));
    await store.endTurn(conversation, second, { stop: 'error', rows: [], todo: { tasks: [] }, usage: { input: 100, output: 20 }, messages: [
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true, data: 'x'.repeat(3000) } },
    ] }, []);
    const again = await chat({ db, replies: [reply('One clip.')] });
    await send(again, 'Try again.', 3);
    expect(again.calls).toHaveLength(1);
  });

  it('C26 (row 41; lane E 23 Dec): a picture in a tool result after the last reported usage counts nothing, as the next request goes without it; as much plain text counts', async () => {
    const data = 'A'.repeat(200_000);
    for (const [name, block, made] of [['picture', { type: 'image', mimeType: 'image/jpeg', base64: data }, 0], ['text', { type: 'text', text: data }, 1]] as const) {
      const db = setup(), store = createChatStore(db), conversation = store.create('p1');
      const first = await store.beginTurn(conversation, 'Trim the start.', snapshot(world()));
      await store.endTurn(conversation, first, { stop: 'done', rows: [], messages: [assistant('Trimmed the start.')], todo: { tasks: [] } }, []);
      const second = await store.beginTurn(conversation, 'Look at the first frame.', snapshot(world()));
      await store.endTurn(conversation, second, { stop: 'error', rows: [], todo: { tasks: [] }, usage: { input: 600, output: 20 }, messages: [
        { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'captureFrame', input: {} }] }, { role: 'tool', id: 'c1', result: { success: true, content: [block] } },
      ] }, []);
      const c = await chat({ db, replies: [reply('A street.')] });
      // 620 of 1,000 reported, under 40 for the picture's note and the text; the block's own characters are 50,000 tokens.
      await send(c, 'Try again.', 3);
      expect(c.calls, name).toHaveLength(made);
    }
  });

  it('C21 (row 41; lane E 23 Dec): with no usage the estimate counts the messages, the tool list and the editor state, to the token', async () => {
    // One token of the window more than 80 % needs, and one less.
    for (const [more, made] of [[1, 0], [-1, 1]]) {
      const c = await chat({ window: null, replies: [reply('Trimmed the start.'), reply('Added a title.'), reply('Added music.')] });
      await fill(c);
      const texts = 'Trim the start.Trimmed the start.Add a title.Added a title.', { editorState } = c.provider.requests[1];
      expect(editorState).toContain('playheadSeconds');
      const total = Math.ceil((texts.length + TOOLS + editorState!.length) / 4) + 1;
      await c.controller.setWindow(Math.ceil(total * 1.25) + more);
      await send(c, 'Go.', 3);
      expect(c.calls).toHaveLength(made);
    }
  });

  it('C24 (rows 31, 41): a text file counts by its size, in the new message and in the context; a picture and a PDF count nothing', async () => {
    const down: Step = () => { throw new Error('down'); };
    for (const [type, made] of [['text/plain', 1], ['application/json', 1], ['image/png', 0], ['application/pdf', 0]] as const) {
      const now = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(760, 20)), reply('Read it.')] });
      await fill(now);
      // 780 reported, and 101 for the text and a text file.
      await send(now, 'Go.', 3, [file('new', type, 400)]);
      expect(now.calls, `${type}, new`).toHaveLength(made);
      const before = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), [down], reply('Read it.')] });
      await send(before, 'Trim the start.', 1);
      await send(before, 'Read this.', 2, [file('old', type, 3000)]);
      // 120 reported, and 753 for turn 2 with a text file.
      await send(before, 'Go.', 3);
      expect(before.calls, `${type}, earlier`).toHaveLength(made);
    }
  });

  it('C18 (row 41; lane E 23 Dec): a provider that never reports usage compacts too, by the estimate of the context', async () => {
    const c = await chat({ window: ROOMY, replies: [reply(LONG), reply('Added a title.'), reply('Added music.')] });
    await fill(c);
    expect(c.calls).toEqual([]);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    expect(c.provider.requests[2].messages[0]).toEqual(summarised('Add a title.'));
  });

  it('C13 (row 41): after a compaction, a turn that ended without usage doesn\'t make the old figure count again', async () => {
    const c = await chat({ window: ROOMY, replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(ROOMY, 50)), reply('Added music.'), reply('Made it louder.')] });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    // The newest usage is still turn 2's, over the window, from before the compaction.
    await send(c, 'Make it louder.', 4);
    expect(c.calls).toHaveLength(1);
    expect(c.provider.requests[3].messages[0]).toEqual(summarised('Add a title.'));
  });

  it('C14 (row 41): a turn that couldn\'t begin leaves the marker; the next send makes no second call, as nothing new would go into it, and takes the marker', async () => {
    const db = setup(), disk = failing(db, value => value.before !== undefined);
    const c = await chat({ db, over: disk.db, window: 2000, replies: [reply('Trimmed the start.', usage(100, 20)), reply(BIG, usage(1600, 100)), reply('Added music.')] });
    await fill(c);
    disk.arm();
    expect(c.controller.send('Now add music.')).toBe(true);
    await c.controller.settled();
    expect(c.calls).toHaveLength(1);
    expect(state(c).sendError).toBe('Your message couldn\'t be saved, so it wasn\'t sent. Try again.');
    expect((await row(c))?.compacted?.text).toBe(SUMMARY);
    // Turn 2 alone is over 80 %, so only the "nothing new" rule stops a second call.
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    expect(state(c).turns.map(t => t.summarised)).toEqual([false, false, true]);
    expect(c.provider.requests[2].messages[0]).toEqual(summarised('Add a title.'));
  });

  it('C15 (row 41): a second compaction summarises the old summary and the turns after it, and moves the marker, which keeps the old one', async () => {
    let made = 0;
    const c = await chat({
      window: ROOMY, summary: () => `Summary ${++made}.`,
      replies: [reply('Trimmed the start.', usage(100, 20)), reply(LONG, usage(ROOMY, 100)), reply('Added music.'), reply('Made it louder.')],
    });
    await fill(c);
    await send(c, 'Now add music.', 3);
    await send(c, 'Make it louder.', 4);
    expect(c.calls).toHaveLength(2);
    expect(c.calls[1].user).toBe(`User: Summary of the earlier conversation:\nSummary 1.\n\nAdd a title.\nAssistant: ${LONG}`);
    const { turns } = state(c);
    expect((await row(c))?.compacted).toEqual({
      text: 'Summary 2.', throughTurnId: turns[1].id, atTurnId: turns[3].id, previous: { text: 'Summary 1.', throughTurnId: turns[0].id, atTurnId: turns[2].id },
    });
    expect(c.provider.requests[3].messages).toEqual([summarised('Now add music.', 'Summary 2.'), assistant('Added music.'), user('Make it louder.')]);
  });

  it('C19 (rows 18, 41; review M1): a Revert of the second summary\'s turn goes back to the first summary, so the context and its usage match again', async () => {
    let made = 0;
    const c = await chat({
      summary: () => `Summary ${++made}.`,
      replies: [...FULL, reply('Added music.', usage(760, 20)), reply('Made it louder.', usage(300, 10)), reply('Done.')],
    });
    await fill(c);
    await send(c, 'Now add music.', 3);
    // 780 reported, and 25 for the text.
    await send(c, 'm'.repeat(100), 4);
    expect(c.calls).toHaveLength(2);
    c.controller.askRevert(state(c).turns[3].id);
    await c.controller.confirmRevert();
    expect(state(c).turns.map(t => t.summarised)).toEqual([false, false, true]);
    await send(c, 'Go.', 4);
    expect(c.calls).toHaveLength(2);
    expect(c.provider.requests[4].messages).toEqual([summarised('Add a title.', 'Summary 1.'), assistant('Added a title.'), user('Now add music.'), assistant('Added music.'), user('Go.')]);
    const { turns } = state(c);
    expect((await row(c))?.compacted).toEqual({ text: 'Summary 1.', throughTurnId: turns[0].id, atTurnId: turns[2].id });
  });

  it('C22 (rows 31, 41; lane A 23 Dec): the summary names the files of the turns it covers; those turns, their files and the kept turn\'s files stay as they are', async () => {
    const files = [file('a.png', 'image/png', 3), file('notes.txt', 'text/plain', 5)], kept = file('b.png', 'image/png', 3);
    const c = await chat({ replies: [...FULL, reply('Added music.')] });
    await send(c, 'Trim the start.', 1, files);
    await send(c, 'Add a title.', 2, [kept]);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].user).toBe('User: Trim the start. [attached: a.png, notes.txt]\nAssistant: Trimmed the start.');
    expect(c.provider.requests[2].messages[0]).toEqual({ ...summarised('Add a title.', `${SUMMARY}\nFiles attached earlier: a.png, notes.txt`), attachments: [kept] });
    const conversation = await row(c);
    expect(conversation?.compacted?.text).toBe(SUMMARY);
    expect(conversation?.turns[0].attachments).toEqual(files.map(meta));
    expect(conversation?.turns.map(t => t.messages[0])).toEqual([
      { ...user('Trim the start.'), attachments: files.map(meta) }, { ...user('Add a title.'), attachments: [meta(kept)] }, user('Now add music.'),
    ]);
    for (const f of [...files, kept]) expect((await c.db.row<FileRow>('settings', fileKey('p1', conversation!.id, f.id)))?.file).toEqual(f);
  });

  it('C32 (row 13; lane E 23 Dec): the meter counts the whole input, cached or not, also after a reload; a turn stored without the two cache counts shows input + output', async () => {
    const c = await chat({ window: null, replies: [reply('Trimmed the start.', cached(100, 2000, 300, 20))] });
    await send(c, 'Trim the start.', 1);
    // 100 + 2,000 + 300 + 20.
    expect(state(c).meter?.used).toBe(2420);
    expect(state(await chat({ db: c.db, window: null })).meter?.used).toBe(2420);
    const db = setup(), store = createChatStore(db), conversation = store.create('p1');
    const turn = await store.beginTurn(conversation, 'Trim the start.', snapshot(world()));
    await store.endTurn(conversation, turn, { stop: 'done', rows: [], messages: [assistant('Trimmed the start.')], todo: { tasks: [] }, usage: { input: 100, output: 20 } }, []);
    expect(state(await chat({ db, window: null })).meter?.used).toBe(120);
  });

  it('C33 (row 41; lane E 23 Dec): the summary comes at 80 % of the window also when most of the input is cached', async () => {
    const c = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', cached(50, 500, 300, 50)), reply('Added music.')] });
    await fill(c);
    // 50 + 500 + 300 + 50: 900 of 1,000 reported. Without the two cache counts it is 100, and without one of them 400 or 600.
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
  });

  it('C34 (rows 17, 41; lane A 23 Dec): a turn that was stopped before its output was counted is no base: the usage of the turn before it and everything after that count, to the token', async () => {
    // Turn 1's usage is 296 or 297. Turn 2's two texts are 2,012 characters: 503. The new text is one: 800 or 801 of 1,000. Turn 2's own usage, its reply and the new text are 290 + 500 + 1 = 791: under both.
    for (const [input, made] of [[246, 0], [247, 1]]) {
      let controller: ChatController | undefined;
      const c = await chat({ replies: [reply('Trimmed the start.', usage(input, 50)), [usage(290, 0), say('m'.repeat(2000)), () => { controller?.stop(); }, stop('end')], reply('Added music.')] });
      controller = c.controller;
      await fill(c);
      expect((await row(c))?.turns[1]).toMatchObject({ stop: 'stopped', usage: { input: 290, output: 0 } });
      await send(c, 'Go.', 3);
      expect(c.calls, `${input} in`).toHaveLength(made);
    }
  });

  it('C35 (rows 13, 17, 41; lane E 23 Dec): a usage event of 0 and 0, from a server that sends its counts only at the end, and a Stop before that: no usage is stored, and the meter and the next check keep the one from before', async () => {
    let controller: ChatController | undefined;
    const c = await chat({ replies: [reply('Trimmed the start.', usage(300, 50)), [usage(0, 0), say('m'.repeat(2000)), () => { controller?.stop(); }, stop('end')], reply('Added music.')] });
    controller = c.controller;
    await fill(c);
    const turn = (await row(c))?.turns[1];
    expect(turn?.stop).toBe('stopped');
    expect(turn).not.toHaveProperty('usage');
    expect(state(c).meter?.used).toBe(350);
    // 350 reported, 503 for turn 2's two texts and one for the new text: 854 of 1,000.
    await send(c, 'Go.', 3);
    expect(c.calls).toHaveLength(1);
  });

  /** A call that the loop answers itself, its whole result, and the text of the request after it. */
  const DETAIL = 'd'.repeat(1200), PLAN = toolCall('c1', 'agentTodo', { action: 'create', tasks: [{ title: 'Trim', description: DETAIL }] });
  const PLANNED = { success: true, tasks: [{ id: 'task-1', title: 'Trim', description: DETAIL, activeLabel: 'Trim', status: 'pending' }], done: 0, total: 1 };
  const NEXT = 'm'.repeat(1200);

  it('C36 (rows 17, 41; lane E 23 Dec): a turn whose second request was stopped before its counts came: the first request\'s usage, the tool result and the unfinished text count, to the token', async () => {
    // No usage counted the result and the unfinished text. With them, 20 out and one for the new text it is 800 or 801 of 1,000; without them under 200.
    const after = Math.ceil((JSON.stringify(PLANNED).length + NEXT.length) / 4), input = 800 - after - 20 - 1;
    expect(input + 20 + 1).toBeLessThan(200);
    for (const made of [0, 1]) {
      let controller: ChatController | undefined;
      const c = await chat({ replies: [
        reply('Trimmed the start.', usage(100, 20)), [...PLAN, usage(input + made, 20), stop('tool_calls')], [say(NEXT), () => { controller?.stop(); }, stop('end')], reply('Added music.'),
      ] });
      controller = c.controller;
      await fill(c);
      expect((await row(c))?.turns[1]).toMatchObject({
        stop: 'stopped', usage: { input: input + made, output: 20 },
        messages: [user('Add a title.'), { role: 'assistant', calls: [{ id: 'c1' }] }, { role: 'tool', id: 'c1', result: PLANNED }, assistant(NEXT)],
      });
      await send(c, 'Go.', 3);
      expect(c.calls, `${input + made} in`).toHaveLength(made);
    }
  });

  it('C37 (pin; rows 17, 41; lane E 23 Dec): nothing of the turn is added when the usage is its last request\'s: two whole requests, and a single one that was stopped after its counts came', async () => {
    for (const [stopped, made] of [[false, 0], [false, 1], [true, 0], [true, 1]] as const) {
      let controller: ChatController | undefined;
      // 799 or 800 reported and one for the new text: 800 or 801 of 1,000.
      const last = [say(NEXT), usage(780, 19 + made)];
      const turn: Step[][] = stopped ? [[...last, () => { controller?.stop(); }, stop('end')]] : [[...PLAN, usage(100, 20), stop('tool_calls')], [...last, stop('end')]];
      const c = await chat({ replies: [reply('Trimmed the start.', usage(100, 20)), ...turn, reply('Added music.')] });
      controller = c.controller;
      await fill(c);
      const ended = (await row(c))?.turns[1];
      expect(ended).toMatchObject({ stop: stopped ? 'stopped' : 'done', usage: { input: 780, output: 19 + made } });
      expect(ended?.messages.map(m => m.role)).toEqual(stopped ? ['user', 'assistant'] : ['user', 'assistant', 'tool', 'assistant']);
      await send(c, 'Go.', 3);
      expect(c.calls, `${ended?.stop}, ${799 + made} reported`).toHaveLength(made);
    }
  });

  it('C38 (rows 17, 31, 41; lane E 23 Dec): a turn with a PDF, stopped after its input was counted and before any output: that input alone is over 80 % of the window, so the next send summarises, with a whole usage before it and with none', async () => {
    // One token over 80 %, most of it cached. A PDF counts nothing by itself, so without the measured input both rows stay under.
    const input = [100, Math.floor(0.8 * ROOMY) + 1 - 200, 100] as const, pdf = file('brief.pdf', 'application/pdf', 3000);
    for (const [name, first] of [['a usage before it', reply('Trimmed the start.', usage(100, 20))], ['the estimate', reply('Trimmed the start.')]] as const) {
      let controller: ChatController | undefined;
      const c = await chat({ window: ROOMY, replies: [first, [cached(...input, 0), () => { controller?.stop(); }, stop('end')], reply('Added music.')] });
      controller = c.controller;
      await send(c, 'Trim the start.', 1);
      await send(c, 'Read this.', 2, [pdf]);
      expect((await row(c))?.turns[1], name).toMatchObject({
        stop: 'stopped', usage: { input: 100, cacheRead: input[1], cacheWrite: 100, output: 0 }, messages: [{ ...user('Read this.'), attachments: [meta(pdf)] }],
      });
      expect(c.calls, name).toEqual([]);
      await send(c, 'Go.', 3);
      expect(c.calls, name).toHaveLength(1);
    }
  });

  it('C41 (rows 17, 31, 41; lane A 23 Dec): a turn with a PDF, stopped after its input was counted and some text came: that input and the unfinished text count, to the token, with a whole usage before it and with none', async () => {
    // The input, 300 for the unfinished text and one for the new text: 80 % of the window, or one token over it. The texts alone stay under.
    const input = Math.floor(0.8 * ROOMY) - 300 - 1, pdf = file('brief.pdf', 'application/pdf', 3000);
    for (const [name, counts] of [['a usage before it', [usage(100, 20)]], ['the estimate', []]] as const) for (const made of [0, 1]) {
      let controller: ChatController | undefined;
      const c = await chat({ window: ROOMY, replies: [reply('Trimmed the start.', ...counts), [usage(input + made, 0), say(NEXT), () => { controller?.stop(); }, stop('end')], reply('Added music.')] });
      controller = c.controller;
      await send(c, 'Trim the start.', 1);
      await send(c, 'Read this.', 2, [pdf]);
      expect((await row(c))?.turns[1], name).toMatchObject({
        stop: 'stopped', usage: { input: input + made, output: 0 }, messages: [{ ...user('Read this.'), attachments: [meta(pdf)] }, assistant(NEXT)],
      });
      await send(c, 'Go.', 3);
      expect(c.calls, `${name}, ${input + made} in`).toHaveLength(made);
    }
  });

  it('C42 (rows 17, 31, 41; lane A 23 Dec): a turn with a PDF, stopped after its input was counted and before any text, then a turn stopped before its own counts came: that input and all of the later turn count, to the token', async () => {
    // The input, 302 for turn 3's two texts (8 + 1,200 characters) and one for the new text: 80 % of the window, or one token over it.
    const input = Math.floor(0.8 * ROOMY) - 302 - 1, pdf = file('brief.pdf', 'application/pdf', 3000);
    for (const [name, counts] of [['a usage before it', [usage(100, 20)]], ['the estimate', []]] as const) for (const made of [0, 1]) {
      let controller: ChatController | undefined;
      const halt: Step = () => { controller?.stop(); };
      const c = await chat({ window: ROOMY, replies: [reply('Trimmed the start.', ...counts), [usage(input + made, 0), halt, stop('end')], [say(NEXT), halt, stop('end')], reply('Added music.')] });
      controller = c.controller;
      await send(c, 'Trim the start.', 1);
      await send(c, 'Read this.', 2, [pdf]);
      await send(c, 'And now.', 3);
      const turns = (await row(c))?.turns;
      expect(turns?.[1], name).toMatchObject({ stop: 'stopped', usage: { input: input + made, output: 0 }, messages: [{ ...user('Read this.'), attachments: [meta(pdf)] }] });
      expect(turns?.[2], name).toMatchObject({ stop: 'stopped', messages: [user('And now.'), assistant(NEXT)] });
      expect(turns?.[2], name).not.toHaveProperty('usage');
      expect(c.calls, name).toEqual([]);
      await send(c, 'Go.', 4);
      expect(c.calls, `${name}, ${input + made} in`).toHaveLength(made);
    }
  });

  it('C39 (rows 25, 41; lane A 23 Dec): the turn that a summary was made for is refused: the measured usage of the turn after it counts, so a large one starts a second summary; a small one or none starts none', async () => {
    const refused: Step = () => { throw new ChatProviderError('PROVIDER_REFUSED', 'https://api.example.com ended the reply: refusal'); };
    // These short texts are under 80 % of the window by the estimate. Turn 2's usage is over it, but from before the summary.
    for (const [name, last, made] of [['large', [usage(ROOMY, 50)], 2], ['small', [usage(100, 20)], 1], ['none', [], 1]] as const) {
      const c = await chat({ window: ROOMY, replies: [reply('Trimmed the start.', usage(100, 20)), reply('Added a title.', usage(ROOMY, 50)), [refused], reply('Added music.', ...last), reply('Made it louder.')] });
      await fill(c);
      await send(c, 'Bad one.', 3);
      expect(state(c).turns[2], name).toMatchObject({ summarised: true, rows: [{ kind: 'error', code: 'PROVIDER_REFUSED' }] });
      await send(c, 'Now add music.', 4);
      expect(c.calls, name).toHaveLength(1);
      await send(c, 'Make it louder.', 5);
      expect(c.calls, name).toHaveLength(made);
    }
  });
});

describe('a summary that fails or is stopped (ticket rows 17, 41; Q11 (a))', () => {
  it('C5 (row 41): a failed or empty summary: the turn runs with the full context, and its line survives the turn and a reload', async () => {
    let made = 0;
    const c = await chat({
      replies: [...FULL, reply('Added music.', usage(850, 50)), reply('Made it louder.')],
      summary: () => { if (++made === 1) throw new Error('https://llm.example.com answered 500'); return ' \n'; },
    });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(state(c).turns[2].rows).toEqual([failed('https://llm.example.com answered 500'), { kind: 'text', text: 'Added music.' }]);
    expect(state(c).turns[2].stop).toBe('done');
    expect(c.provider.requests[2].messages).toEqual([...FULL_CONTEXT, user('Now add music.')]);
    await send(c, 'Make it louder.', 4);
    expect(state(c).turns[3].rows[0]).toEqual(failed('the model returned no text.'));
    expect(await row(c)).not.toHaveProperty('compacted');
    const again = await chat({ db: c.db });
    expect(state(again).turns.map(t => t.rows)).toEqual(state(c).turns.map(t => t.rows));
  });

  it('C11 (rows 17, 41): Stop during the summary, whether the call rejects or still answers: a normal stopped turn, no line, no marker, no chat request', async () => {
    for (const answers of [false, true]) {
      let controller: ChatController | undefined;
      const c = await chat({ replies: [...FULL], summary: signal => { controller?.stop(); if (!answers) signal.throwIfAborted(); return SUMMARY; } });
      controller = c.controller;
      await fill(c);
      await send(c, 'Now add music.', 3);
      expect(c.calls).toHaveLength(1);
      expect(state(c).turns[2]).toMatchObject({ stop: 'stopped', rows: [{ kind: 'event', text: 'Response stopped by user' }], summarised: false });
      expect(state(c)).toMatchObject({ summarising: false, sendError: null });
      const conversation = await row(c);
      expect(conversation).not.toHaveProperty('compacted');
      expect(conversation?.turns[2]).not.toHaveProperty('notice');
      expect(conversation?.turns[2].stop).toBe('stopped');
      expect(c.provider.requests).toHaveLength(2);
    }
  });

  it('C12 (row 41; addendum 1 rule 4): the project closed during the summary, with no Stop: the same stopped turn', async () => {
    let gone = false;
    const c = await chat({ replies: [...FULL], gone: () => gone, summary: () => { gone = true; return SUMMARY; } });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    expect(state(c).turns[2]).toMatchObject({ stop: 'stopped', rows: [{ kind: 'event', text: 'Response stopped by user' }] });
    expect(await row(c)).not.toHaveProperty('compacted');
    expect(c.provider.requests).toHaveLength(2);
  });

  it('C16 (row 41): the marker\'s write fails: the turn still runs, with the full context and the line, and no marker is kept', async () => {
    const db = setup(), disk = failing(db, value => value.conversation?.compacted !== undefined);
    const c = await chat({ db, over: disk.db, replies: [...FULL, reply('Added music.')] });
    await fill(c);
    disk.arm();
    await send(c, 'Now add music.', 3);
    expect(state(c).turns[2].rows).toEqual([failed('disk full'), { kind: 'text', text: 'Added music.' }]);
    expect(c.calls).toHaveLength(1);
    expect(c.provider.requests[2].messages).toEqual([...FULL_CONTEXT, user('Now add music.')]);
    expect(await row(c)).not.toHaveProperty('compacted');
  });

  it('C17 (row 41): the earlier messages alone are too long for the window: no call, a clear line, and the turn runs', async () => {
    const c = await chat({ replies: [reply('a'.repeat(4200), usage(100, 20)), reply('Added a title.', usage(850, 50)), reply('Added music.')] });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(state(c).turns[2].rows).toEqual([failed('they are too long for scripted\'s context window.'), { kind: 'text', text: 'Added music.' }]);
    expect(c.calls).toEqual([]);
    expect(c.provider.requests[2].messages).toHaveLength(5);
  });

  it('C27 (row 41; lane E 23 Dec): half a summary is never stored, whether the provider says the answer was cut or its output reaches the limit: the line, and the full context; one token under the limit is stored', async () => {
    const answers: Summary[] = [{ text: 'The user had the', cut: true }, { text: 'The user had the', output: 32_000 }, { text: SUMMARY, output: 31_999 }];
    let made = 0;
    const c = await chat({
      replies: [...FULL, reply('Added music.', usage(850, 50)), reply('Made it louder.', usage(850, 50)), reply('Done.')], summary: () => answers[made++],
    });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(state(c).turns[2].rows[0]).toEqual(failed('the model didn\'t finish its answer.'));
    expect(await row(c)).not.toHaveProperty('compacted');
    expect(c.provider.requests[2].messages).toEqual([...FULL_CONTEXT, user('Now add music.')]);
    await send(c, 'Make it louder.', 4);
    expect(c.calls).toHaveLength(2);
    expect(state(c).turns[3].rows[0]).toEqual(failed('the model didn\'t finish its answer.'));
    expect(await row(c)).not.toHaveProperty('compacted');
    expect(c.provider.requests[3].messages).toEqual([...FULL_CONTEXT, user('Now add music.'), assistant('Added music.'), user('Make it louder.')]);
    await send(c, 'Go.', 5);
    expect(c.calls).toHaveLength(3);
    const { turns } = state(c);
    expect((await row(c))?.compacted).toEqual({ text: SUMMARY, throughTurnId: turns[2].id, atTurnId: turns[4].id });
  });

  it('C28 (row 41; lane E 23 Dec): the summary call asks for the chat\'s output limit, which has room for thinking and text', async () => {
    const c = await chat({ replies: [...FULL, reply('Added music.')] });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0].maxTokens).toBe(32_000);
  });

  it('C31 (pin; row 41; lane E 23 Dec): a cut answer with no text gives the line of a cut answer, which says more than "no text"', async () => {
    const c = await chat({ replies: [...FULL, reply('Added music.')], summary: () => ({ text: '', cut: true }) });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(state(c).turns[2].rows[0]).toEqual(failed('the model didn\'t finish its answer.'));
  });
});

describe('an answer that the provider ended before its end (lane E 23 Dec)', () => {
  it('C29: readAnswer marks it `cut` for each protocol\'s stop values; `cut` is false for a normal end, and an answer with no such field has no `cut` key', () => {
    const rows: { protocol: Protocol; body: (stop?: string) => unknown; cut: string[]; normal: string }[] = [
      { protocol: 'anthropic', body: stop_reason => ({ content: [{ type: 'text', text: 'Half' }], stop_reason }), normal: 'end_turn',
        cut: ['max_tokens', 'model_context_window_exceeded', 'refusal'] },
      { protocol: 'openai', body: finish_reason => ({ choices: [{ message: { content: 'Half' }, finish_reason }] }), normal: 'stop',
        cut: ['length', 'content_filter'] },
      { protocol: 'gemini', body: finishReason => ({ candidates: [{ content: { parts: [{ text: 'Half' }] }, finishReason }] }), normal: 'STOP',
        cut: ['MAX_TOKENS', 'CONTINUATION', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'] },
    ];
    for (const { protocol, body, cut, normal } of rows) {
      // JSON drops an undefined field, as a server that doesn't send it.
      const read = (stop?: string) => readAnswer({ protocol, baseUrl: 'http://localhost:1234', model: 'm' }, JSON.parse(JSON.stringify(body(stop))));
      for (const stop of cut) expect(read(stop), stop).toMatchObject({ text: 'Half', cut: true });
      expect(read(normal), normal).toMatchObject({ text: 'Half', cut: false });
      expect(read().text).toBe('Half');
      expect(read(), `${protocol}, no stop value`).not.toHaveProperty('cut');
    }
  });

  it('C30: the output count decides only when no stop value came: a whole answer over the limit is finished, and one at the limit with no stop value is not', () => {
    const rows: { protocol: Protocol; normal: unknown; none: unknown }[] = [
      { protocol: 'anthropic', normal: { stop_reason: 'end_turn', usage: { output_tokens: 40_000 } }, none: { usage: { output_tokens: 32_000 } } },
      { protocol: 'openai', normal: { choices: [{ finish_reason: 'stop' }], usage: { completion_tokens: 40_000 } }, none: { usage: { completion_tokens: 32_000 } } },
      { protocol: 'gemini', normal: { candidates: [{ finishReason: 'STOP' }], usageMetadata: { candidatesTokenCount: 40_000 } }, none: { usageMetadata: { candidatesTokenCount: 32_000 } } },
    ];
    for (const { protocol, normal, none } of rows) {
      const read = (body: unknown) => unfinished(readAnswer({ protocol, baseUrl: 'http://localhost:1234', model: 'm' }, body), 32_000);
      expect(read(normal), `${protocol}, a normal end`).toBe(false);
      expect(read(none), `${protocol}, no stop value`).toBe(true);
    }
  });

  it('C40 (row 41; lane A 23 Dec): an answer that Gemini ended for a bad tool call or for one of its other reasons is not finished either, so it is no summary', () => {
    for (const finishReason of ['MALFORMED_FUNCTION_CALL', 'UNEXPECTED_TOOL_CALL', 'LANGUAGE', 'OTHER', 'TOO_MANY_TOOL_CALLS', 'MISSING_THOUGHT_SIGNATURE', 'MALFORMED_RESPONSE', 'PUP_LIMITED_DISABLED']) {
      const body = { candidates: [{ content: { parts: [{ text: 'Half' }] }, finishReason }], usageMetadata: { candidatesTokenCount: 10 } };
      expect(unfinished(readAnswer({ protocol: 'gemini', baseUrl: 'http://localhost:1234', model: 'm' }, body), 32_000), finishReason).toBe(true);
    }
  });
});

describe('the fit check (ticket row 30)', () => {
  const TOO_LONG = 'This message is too long for scripted\'s context window (about 800 tokens; the window is 1,000). Shorten it or choose a model with a larger window.';

  it('C4 (row 30): a text of 80 % of the window or more doesn\'t start a turn: the error shows, the text goes back and nothing is sent or stored; one token less goes out', async () => {
    const c = await chat({ replies: [reply('Read it.')] }), text = 'x'.repeat(3200);
    expect(c.controller.send(text)).toBe(true);
    await c.controller.settled();
    expect(state(c).sendError).toBe(TOO_LONG);
    expect(state(c)).toMatchObject({ returnedText: text, returnedCount: 1, running: false, pending: null, turns: [] });
    expect(c.calls).toEqual([]);
    expect(c.provider.requests).toHaveLength(0);
    expect(await row(c)).toBeUndefined();
    await send(c, 'x'.repeat(3196), 1);
    expect(state(c).sendError).toBeNull();
  });

  it('C23 (rows 30, 31): a text file counts in the fit check, and a refused message gives its files back; a large picture goes out', async () => {
    const c = await chat({ replies: [reply('Seen.'), reply('Read it.')] }), files = [file('notes.txt', 'text/plain', 3190)];
    expect(c.controller.send('Read this.', files)).toBe(true);
    await c.controller.settled();
    expect(state(c).sendError).toBe(TOO_LONG);
    expect(state(c)).toMatchObject({ returnedText: 'Read this.', returnedFiles: files, returnedCount: 1, running: false, turns: [] });
    expect(c.provider.requests).toHaveLength(0);
    await send(c, 'Look at this.', 1, [file('large.png', 'image/png', 1_000_000)]);
    await send(c, 'Read this.', 2, [file('short.txt', 'text/plain', 3180)]);
    expect(state(c).sendError).toBeNull();
  });

  it('C9 (rows 16, 30): a Resend that is too long shows the error and keeps its chip; no text goes to the composer', async () => {
    let controller: ChatController | undefined;
    const text = 'x'.repeat(3200);
    const c = await chat({ replies: [[say('Trimmed the start.'), () => { controller?.send(text); }, stop('end')]] });
    controller = c.controller;
    await send(c, 'Trim the start.', 1);
    const { notSent } = state(c);
    expect(notSent.map(n => n.text)).toEqual([text]);
    expect(c.controller.resend(notSent[0].id)).toBe(true);
    await c.controller.settled();
    expect(state(c).sendError).toBe(TOO_LONG);
    expect(state(c).returnedText).toBeNull();
    expect(state(c).notSent).toEqual(notSent);
    expect((await row(c))?.notSent.map(n => n.id)).toEqual([notSent[0].id]);
    expect(c.provider.requests).toHaveLength(1);
  });
});

describe('the marker in the store, the context and the view (ticket rows 13, 18, 41)', () => {
  /** A stored conversation with one ended turn per text; each reply is "Done: <text>". */
  async function seed(store: ChatStore, texts: string[]) {
    const conversation = store.create('p1');
    for (const text of texts) {
      const turn = await store.beginTurn(conversation, text, snapshot(world()));
      const result: TurnResult = { stop: 'done', rows: [], messages: [assistant(`Done: ${text}`)], todo: { tasks: [] } };
      await store.endTurn(conversation, turn, result, []);
    }
    return conversation;
  }

  it('C6 (rows 18, 41): a Revert after the marker\'s turn keeps the marker; a Revert that removes that turn, or comes before it began, drops it', async () => {
    const db = setup(), store = createChatStore(db), conversation = await seed(store, ['One', 'Two', 'Three', 'Four']), { turns } = conversation;
    const marker: Compacted = { text: SUMMARY, throughTurnId: turns[0].id, atTurnId: turns[2].id };
    await store.summarise(conversation, marker);
    await store.truncate(conversation, turns[3].id);
    expect((await stored(db, conversation.id))?.compacted).toEqual(marker);
    expect(conversation.compacted).toEqual(marker);
    await store.truncate(conversation, turns[2].id);
    expect(await stored(db, conversation.id)).not.toHaveProperty('compacted');
    expect(conversation).not.toHaveProperty('compacted');
    // The marker's turn never began (C14): a Revert of turn 2 leaves only turn 1, so the summary goes too.
    const other = await seed(store, ['One', 'Two']);
    await store.summarise(other, { text: SUMMARY, throughTurnId: other.turns[0].id, atTurnId: 'not-begun' });
    expect(other.compacted?.atTurnId).toBe('not-begun');
    await store.truncate(other, other.turns[1].id);
    expect(await stored(db, other.id)).not.toHaveProperty('compacted');
    expect(contextOf(other)).toEqual([user('One'), assistant('Done: One')]);
  });

  it('C7 (row 41): contextOf with a marker is the summary at the start of the first turn after it, then the rest, with open calls closed; the turns are unchanged, and a marker on no known turn is ignored', async () => {
    const conversation = await seed(createChatStore(setup()), ['One', 'Two', 'Three']), { turns } = conversation;
    const open: ChatMessage = { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] };
    turns[2].messages = [user('Three'), open];
    turns[2].stop = 'stopped';
    const before = structuredClone(turns);
    expect(contextOf({ ...conversation, compacted: { text: SUMMARY, throughTurnId: turns[0].id, atTurnId: turns[2].id } })).toEqual([
      summarised('Two'), assistant('Done: Two'), user('Three'), open, { role: 'tool', id: 'c1', result: NOT_RUN },
    ]);
    expect(turns).toEqual(before);
    expect(contextOf({ ...conversation, compacted: { text: SUMMARY, throughTurnId: 'gone', atTurnId: turns[2].id } })).toEqual(contextOf(conversation));
  });

  it('C8 (rows 13, 41): only the marker\'s turn is shown as summarised, also after a reload; the meter keeps its figure until the next response', async () => {
    const c = await chat({ replies: [...FULL, reply('Added music.', usage(200, 10)), reply('Made it louder.')] });
    await fill(c);
    await send(c, 'Now add music.', 3);
    expect(state(c).turns.map(t => t.summarised)).toEqual([false, false, true]);
    expect(c.calls[0].state.meter).toEqual({ used: 900, window: 1000, percent: 90 });
    expect(state(c).meter).toEqual({ used: 210, window: 1000, percent: 21 });
    await send(c, 'Make it louder.', 4);
    expect(c.calls).toHaveLength(1);
    const again = await chat({ db: c.db });
    expect(state(again).turns.map(t => t.summarised)).toEqual([false, false, true, false]);
  });

  it('C10 (row 41; QE-1 (a)): the transcript has one line per message and call, and only a tool result is cut, to 2,000 characters', () => {
    const long = { success: true, data: 'x'.repeat(5000) };
    const call = (id: string): ChatMessage => ({ role: 'assistant', text: 'Looking.', calls: [{ id, name: 'context', input: { full: true } }] });
    expect(transcriptOf([user('How many clips?'), call('c1'), { role: 'tool', id: 'c1', result: { success: true, count: 1 } }, assistant('One clip.')]))
      .toBe('User: How many clips?\nAssistant: Looking.\nCalled context {"full":true}\nResult context {"success":true,"count":1}\nAssistant: One clip.');
    expect(transcriptOf([user('y'.repeat(5000)), call('c2'), { role: 'tool', id: 'c2', result: long }]))
      .toBe(`User: ${'y'.repeat(5000)}\nAssistant: Looking.\nCalled context {"full":true}\nResult context ${JSON.stringify(long).slice(0, 2000)}`);
  });
});
