// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2a, the conversation store (plan: lane E scratch `t20-slice2a-plan.md`, accepted by lane A 00:41; ticket rows 11, 16,
// 26, 28). Each test runs stored turns through sendTurn over fake-indexeddb, createEditor and the chat's own Executor, with a
// scripted model. Each test's first assertion is one a do-nothing stub cannot meet.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { createQueue, type ToolExecutor, type TurnQueue } from '../apps/web/src/chat/loop';
import type { ChatMessage, ChatProvider } from '../apps/web/src/chat/provider';
import { sendTurn } from '../apps/web/src/chat/session';
import {
  beforeKey, conversationKey, createChatStore, INTERRUPTED, NOT_RUN,
  type BeforeRow, type ChatDb, type ChatStore, type Conversation, type ConversationRow, type ConversationSummary, type NotSent, type StoredTurn,
} from '../apps/web/src/chat/store';
import type { TodoTask } from '../apps/web/src/chat/todo';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Connection } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { emptyDocument, type ProjectDocument } from '../apps/web/src/store/model';
import { snapshot } from '../apps/web/src/timeline/bus';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall } from './t20-mock';

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHAT_MODEL: { connection: Connection; model: string } = { connection: LOCAL, model: 'scripted' };

const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

// The database, as t01-store.test.ts l.14-23: a fresh name per test; setup(name) opens a second store on the same database.
const opened: ProjectStore[] = [];
function setup(name: string = crypto.randomUUID()) {
  const bytes = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { bytes.set(id, blob); }), read: vi.fn(async id => bytes.get(id)!),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') bytes.delete(id); }),
  };
  const db = new ProjectStore(name, () => Date.now(), media); opened.push(db); return db;
}
beforeEach(() => useIds());
afterEach(async () => { vi.restoreAllMocks(); for (const db of opened.splice(0)) await db.close(); resetIds(); });

/** One tab's chat: a chat store over `db` (ids `<prefix>1`, `<prefix>2`, …; the clock counts 1, 2, …), an editor and the
 *  chat's own Executor. `send` runs one stored turn; `extra.executor` replaces the Executor for that turn. */
function chat(db: ChatDb, options: { prefix?: string; doc?: ProjectDocument } = {}) {
  const editor = createEditor(options.doc ?? world());
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  let clock = 0, made = 0;
  const store: ChatStore = createChatStore(db, { now: () => ++clock, id: () => `${options.prefix ?? 'id-'}${++made}` });
  const send = (conversation: Conversation, provider: ChatProvider, text: string,
    extra: { signal?: AbortSignal; queue?: TurnQueue; notSentId?: string; executor?: ToolExecutor } = {}) =>
    sendTurn({ model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS, store, conversation, text, doc: () => editor.doc, ...extra });
  return { editor, executor, store, send };
}

/** The conversation as stored, read raw (load() writes back, so it is never used to look mid-turn). */
const stored = async (db: ProjectStore, projectId: string, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey(projectId, conversationId)))?.conversation;

/** Awaits `before(n)` (n = the request's index, from 0) before the inner provider streams request n. */
function readingProvider(inner: ChatProvider, before: (n: number) => Promise<void>): ChatProvider {
  let n = 0;
  return { async *stream(request, signal) { await before(n++); yield* inner.stream(request, signal); } };
}

/** A ChatDb whose putRow throws once: on the first conversation-row write whose last turn holds a tool result. */
function failingOnce(db: ProjectStore) {
  const state = { thrown: false };
  const wrapped: ChatDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      const row = value as unknown as Partial<ConversationRow>;
      if (!state.thrown && row.conversation?.turns.at(-1)?.messages.some((m: ChatMessage) => m.role === 'tool')) {
        state.thrown = true;
        throw new Error('disk full');
      }
      await db.putRow(store, value);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
  };
  return { db: wrapped, state };
}

/** A turn whose message, queued while the final reply streams, finds no tool boundary: it ends `done` and leaves one not-sent. */
const queuedAtTheEnd = (queue: TurnQueue, text: string) => [say('Here it is.'), () => queue.send(text), stop('end')];

describe('a write after every step (ticket row 28)', () => {
  it('the stored turn has the assistant message inside its call, and the tool result when the next request starts', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    let inCall: Conversation | undefined;
    const atRequest: (Conversation | undefined)[] = [];
    const executor: ToolExecutor = { async execute(call) { inCall = await stored(db, 'p1', conversation.id); return c.executor.execute(call); } };
    const provider = readingProvider(new ScriptedProvider([
      [...toolCall('c1', 'context', {}), stop('tool_calls')],
      [say('One clip.'), stop('end')],
    ]), async n => { atRequest[n] = await stored(db, 'p1', conversation.id); });
    const result = await c.send(conversation, provider, 'How many clips?', { executor });
    expect(inCall?.turns.at(-1)?.messages).toEqual([
      { role: 'user', text: 'How many clips?' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
    ]);
    expect(atRequest[1]?.turns.at(-1)?.messages).toEqual([
      { role: 'user', text: 'How many clips?' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: expect.objectContaining({ success: true }) },
    ]);
    expect(result.stop).toBe('done');
  });
});

describe('reload (ticket row 28)', () => {
  it('a second ProjectStore on the same database loads the rows, the todo and the last usage that endTurn stored', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([
      [...toolCall('t1', 'agentTodo', { action: 'create', tasks: [{ title: 'Trim the intro' }, { title: 'Add captions' }] }),
        ...toolCall('t2', 'agentTodo', { action: 'start', index: 0 }), { type: 'usage', input: 100, output: 20 }, stop('tool_calls')],
      [say('Planned two tasks.'), { type: 'usage', input: 150, output: 30 }, stop('end')],
    ]);
    const result = await c.send(conversation, provider, 'Plan the edit.');
    await db.close();
    const reloaded = chat(setup(db.name), { prefix: 'b-' });
    const loaded = await reloaded.store.load('p1', conversation.id);
    expect(loaded?.turns.at(-1)?.todo.tasks.map((t: TodoTask) => t.status)).toEqual(['in_progress', 'pending']);
    expect(loaded?.turns.at(-1)?.todo).toEqual(result.todo);
    expect(loaded?.turns.at(-1)?.rows).toEqual(result.rows);
    expect(loaded?.turns.at(-1)?.usage).toEqual({ input: 150, output: 30 });
    expect(result.usage).toEqual({ input: 150, output: 30 });
    expect(loaded?.turns.at(-1)?.stop).toBe('done');
  });
});

describe('the todo carries over (ticket rows 11 and 28)', () => {
  it('turn 2\'s agentTodo complete on index 0 succeeds on turn 1\'s list', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([
      [...toolCall('t1', 'agentTodo', { action: 'create', tasks: [{ title: 'Trim the intro' }, { title: 'Add captions' }] }), stop('tool_calls')],
      [say('Planned.'), stop('end')],
      [...toolCall('u1', 'agentTodo', { action: 'complete', index: 0 }), stop('tool_calls')],
      [say('Trimmed.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'Plan the edit.');
    const second = await c.send(conversation, provider, 'Do the first task.');
    expect(provider.requests[3]?.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', id: 'u1', result: expect.objectContaining({ success: true, done: 1, total: 2 }) }),
    ]));
    expect(second.stop).toBe('done');
    expect(second.todo.tasks.map((t: TodoTask) => t.status)).toEqual(['completed', 'pending']);
  });
});

describe('New chat (ticket row 28, lane A Q8)', () => {
  it('a new conversation has no turns and is not listed before its first turn; the old one is unchanged; its first turn stores it', async () => {
    const db = setup(), c = chat(db), first = c.store.create('p1');
    await c.send(first, new ScriptedProvider([[say('Hello.'), stop('end')]]), 'Hi.');
    const old = await stored(db, 'p1', first.id);
    const fresh = c.store.create('p1');
    expect((await c.store.list('p1')).map((s: ConversationSummary) => s.id)).toEqual([first.id]);
    expect(fresh.turns).toEqual([]);
    expect(fresh.id).not.toBe(first.id);
    expect(await stored(db, 'p1', fresh.id)).toBeUndefined();
    expect(await stored(db, 'p1', first.id)).toEqual(old);
    await c.send(fresh, new ScriptedProvider([[say('Hello again.'), stop('end')]]), 'Start over.');
    expect((await c.store.list('p1')).map((s: ConversationSummary) => s.id)).toEqual([fresh.id, first.id]);
    expect(await stored(db, 'p1', first.id)).toEqual(old);
  });
});

describe('history (ticket row 28, lane A Q7)', () => {
  it('list(p1) holds only p1\'s conversations, newest updatedAt first, with the message count and updatedAt', async () => {
    const db = setup(), c = chat(db);
    const provider = new ScriptedProvider([
      [say('One.'), stop('end')], [say('Two.'), stop('end')], [say('Three.'), stop('end')], [say('Four.'), stop('end')],
    ]);
    const a = c.store.create('p1'), b = c.store.create('p2'), d = c.store.create('p1');
    await c.send(a, provider, 'First on p1.');
    await c.send(b, provider, 'Only on p2.');
    await c.send(d, provider, 'Second on p1.');
    await c.send(a, provider, 'More on p1.');
    const list = await c.store.list('p1');
    expect(list.map((s: ConversationSummary) => s.id)).toEqual([a.id, d.id]);
    const [rowA, rowD] = [await stored(db, 'p1', a.id), await stored(db, 'p1', d.id)];
    expect(list.map((s: ConversationSummary) => s.count)).toEqual([4, 2]);
    expect(list.map((s: ConversationSummary) => s.updatedAt)).toEqual([rowA?.updatedAt, rowD?.updatedAt]);
    expect(rowA!.updatedAt).toBeGreaterThan(rowD!.updatedAt);
    expect((await c.store.list('p2')).map((s: ConversationSummary) => s.id)).toEqual([b.id]);
  });
});

describe('open and delete (ticket row 28)', () => {
  it('load by id gives the conversation; after remove it is gone with its before rows, and the other one is intact', async () => {
    const db = setup(), c = chat(db), one = c.store.create('p1'), two = c.store.create('p1');
    const provider = new ScriptedProvider([[say('One.'), stop('end')], [say('Two.'), stop('end')]]);
    await c.send(one, provider, 'Open me.');
    await c.send(two, provider, 'Keep me.');
    const loaded = await c.store.load('p1', one.id);
    expect(loaded?.turns.map((t: StoredTurn) => t.user)).toEqual(['Open me.']);
    expect(loaded?.id).toBe(one.id);
    const turnId: string = loaded?.turns[0]?.id ?? '', otherTurnId: string = two.turns[0]?.id ?? '';
    expect(await db.row<BeforeRow>('settings', beforeKey('p1', one.id, turnId))).toBeDefined();
    await c.store.remove('p1', one.id);
    expect(await c.store.load('p1', one.id)).toBeUndefined();
    expect((await c.store.list('p1')).map((s: ConversationSummary) => s.id)).toEqual([two.id]);
    expect(await db.row<BeforeRow>('settings', beforeKey('p1', one.id, turnId))).toBeUndefined();
    expect((await c.store.load('p1', two.id))?.turns.map((t: StoredTurn) => t.user)).toEqual(['Keep me.']);
    expect(await db.row<BeforeRow>('settings', beforeKey('p1', two.id, otherTurnId))).toBeDefined();
  });
});

describe('the title (ticket row 28)', () => {
  it('the title is turn 1\'s text as typed; turn 2 does not change it', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([[say('Shorter now.'), stop('end')], [say('Captions added.'), stop('end')]]);
    await c.send(conversation, provider, 'Make the intro shorter, please.');
    expect((await c.store.list('p1')).map((s: ConversationSummary) => s.title)).toEqual(['Make the intro shorter, please.']);
    await c.send(conversation, provider, 'Add captions.');
    expect((await c.store.list('p1')).map((s: ConversationSummary) => s.title)).toEqual(['Make the intro shorter, please.']);
  });
});

describe('interrupted (ticket row 26, lane A Q6 and Q9)', () => {
  it('a turn with no end loads as interrupted and is saved back; a new turn runs at once and closes the open call with STATE_UNKNOWN', async () => {
    const db = setup(), first = chat(db, { prefix: 'a-' }), conversation = first.store.create('p1');
    let started: string | undefined;
    const hanging: ToolExecutor = { execute(call) { started = call.callId; return new Promise<ToolResult>(() => {}); } };
    void first.send(conversation, new ScriptedProvider([[...toolCall('c1', 'context', {}), stop('tool_calls')]]), 'Look at the clip.', { executor: hanging });
    await vi.waitFor(() => expect(started).toBe('c1'));
    const open = await stored(db, 'p1', conversation.id);
    expect(open?.turns.at(-1)?.messages).toHaveLength(2);
    expect(open?.turns.at(-1)?.stop).toBeUndefined();
    const second = chat(setup(db.name), { prefix: 'b-' });
    const loaded = await second.store.load('p1', conversation.id);
    expect(loaded?.turns.at(-1)?.stop).toBe('interrupted');
    expect(loaded?.turns.at(-1)?.rows.at(-1)).toEqual({ kind: 'event', text: INTERRUPTED });
    expect(INTERRUPTED).toBe('Response interrupted');
    const saved = await stored(db, 'p1', conversation.id);
    expect(saved?.turns.at(-1)?.stop).toBe('interrupted');
    expect(saved?.turns.at(-1)?.rows.at(-1)).toEqual({ kind: 'event', text: INTERRUPTED });
    const provider = new ScriptedProvider([[say('I am back.'), stop('end')]]);
    const result = await second.send(loaded!, provider, 'Are you there?');
    expect(result.stop).toBe('done');
    expect(provider.requests[0]?.messages).toEqual([
      { role: 'user', text: 'Look at the clip.' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: { success: false, code: 'TOOL_EXECUTION_STATE_UNKNOWN', error: 'This operation started previously but its result was not recorded. It was not repeated to avoid a duplicate edit.', message: 'This operation started previously but its result was not recorded. It was not repeated to avoid a duplicate edit.' } },
      { role: 'user', text: 'Are you there?' },
    ]);
  });
});

describe('the pre-turn snapshot', () => {
  it('turn 1 on an empty timeline stores the snapshot taken before it; turn 2\'s is the state after turn 1\'s edit', async () => {
    const db = setup(), c = chat(db, { doc: emptyDocument() }), conversation = c.store.create('p1');
    const before1 = snapshot(c.editor.doc);
    const provider = new ScriptedProvider([
      [...toolCall('m1', 'manageMarkers', { actions: [{ action: 'add', time: 1, label: 'Intro' }] }), stop('tool_calls')],
      [say('Added a marker.'), stop('end')],
      [say('Nothing to change.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'Mark the intro.');
    const turn1: string = conversation.turns?.[0]?.id ?? '';
    expect(await c.store.before('p1', conversation.id, turn1)).toEqual(before1);
    expect((await db.row<BeforeRow>('settings', beforeKey('p1', conversation.id, turn1)))?.before).toEqual(before1);
    const after1 = snapshot(c.editor.doc);
    expect(after1.markers).toHaveLength(1);
    await c.send(conversation, provider, 'Anything else?');
    const turn2: string = conversation.turns[1]?.id ?? '';
    expect(turn2).not.toBe(turn1);
    expect(await c.store.before('p1', conversation.id, turn2)).toEqual(after1);
    expect(await c.store.before('p1', conversation.id, turn2)).not.toEqual(before1);
  });
});

describe('not-sent and Resend (ticket row 16, lane A Q5)', () => {
  it('a message queued with no tool boundary left is stored as not-sent; Resend runs it as the user message and removes the entry', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue();
    await c.send(conversation, new ScriptedProvider([queuedAtTheEnd(queue, 'Also trim the end.')]), 'Trim the start.', { queue });
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.notSent.map((n: NotSent) => n.text)).toEqual(['Also trim the end.']);
    expect(row?.turns.at(-1)?.stop).toBe('done');
    const entry: NotSent = row!.notSent[0];
    let atRequest: Conversation | undefined;
    const inner = new ScriptedProvider([[say('Trimmed the end.'), stop('end')]]);
    const provider = readingProvider(inner, async () => { atRequest = await stored(db, 'p1', conversation.id); });
    const result = await c.send(conversation, provider, entry.text, { notSentId: entry.id });
    expect(result.stop).toBe('done');
    expect(inner.requests[0]?.messages.at(-1)).toEqual({ role: 'user', text: 'Also trim the end.' });
    expect(atRequest?.notSent).toEqual([]);
    expect(atRequest?.turns.at(-1)?.user).toBe('Also trim the end.');
    expect((await stored(db, 'p1', conversation.id))?.notSent).toEqual([]);
  });
});

describe('not-sent Delete (ticket row 16)', () => {
  it('removeNotSent removes the entry from the stored row, and the provider gets no request', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue();
    const provider = new ScriptedProvider([queuedAtTheEnd(queue, 'Use the blue title.')]);
    await c.send(conversation, provider, 'Add a title.', { queue });
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.notSent.map((n: NotSent) => n.text)).toEqual(['Use the blue title.']);
    await c.store.removeNotSent(conversation, row!.notSent[0].id);
    expect((await stored(db, 'p1', conversation.id))?.notSent).toEqual([]);
    expect(provider.requests).toHaveLength(1);
  });
});

describe('the next turn\'s context (lane A Q5 and Q6)', () => {
  it('turn 2 gets turn 1\'s messages in order, no not-sent text; after a stopped turn the call it never ran is closed with NOT_RUN', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue();
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), stop('tool_calls')],
      [say('One clip.'), () => queue.send('Never mind.'), stop('end')],
      [say('Trimmed it.'), stop('end')],
      [...toolCall('a1', 'context', {}), ...toolCall('a2', 'context', {}), stop('tool_calls')],
      [say('Going on.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'How many clips?', { queue });
    await c.send(conversation, provider, 'Now trim it.');
    expect(provider.requests[2]?.messages).toEqual([
      { role: 'user', text: 'How many clips?' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: expect.objectContaining({ success: true }) },
      { role: 'assistant', text: 'One clip.', calls: [] },
      { role: 'user', text: 'Now trim it.' },
    ]);
    expect((await stored(db, 'p1', conversation.id))?.notSent.map((n: NotSent) => n.text)).toEqual(['Never mind.']);
    expect(JSON.stringify(provider.requests[2]?.messages)).not.toContain('Never mind.');
    const controller = new AbortController();
    const aborting: ToolExecutor = { execute(call) { if (call.callId === 'a1') controller.abort(); return c.executor.execute(call); } };
    const stopped = await c.send(conversation, provider, 'Check twice.', { signal: controller.signal, executor: aborting });
    expect(stopped.stop).toBe('stopped');
    await c.send(conversation, provider, 'Go on.');
    expect(provider.requests[4]?.messages.slice(-4)).toEqual([
      { role: 'assistant', text: '', calls: [{ id: 'a1', name: 'context', input: {} }, { id: 'a2', name: 'context', input: {} }] },
      { role: 'tool', id: 'a1', result: expect.objectContaining({ success: true }) },
      { role: 'tool', id: 'a2', result: NOT_RUN },
      { role: 'user', text: 'Go on.' },
    ]);
  });
});

describe('deleteProject (lane A Q3)', () => {
  it('deleteProject(p1) removes p1\'s conversation and before rows and keeps p2\'s', async () => {
    const db = setup(), c = chat(db), p1 = (await db.create()).id, p2 = (await db.create()).id;
    const one = c.store.create(p1), two = c.store.create(p2);
    const provider = new ScriptedProvider([[say('One.'), stop('end')], [say('Two.'), stop('end')]]);
    await c.send(one, provider, 'On p1.');
    await c.send(two, provider, 'On p2.');
    expect(await db.row<ConversationRow>('settings', conversationKey(p1, one.id))).toBeDefined();
    const turnOne: string = one.turns[0]?.id ?? '', turnTwo: string = two.turns[0]?.id ?? '';
    expect(await db.row<BeforeRow>('settings', beforeKey(p1, one.id, turnOne))).toBeDefined();
    await db.deleteProject(p1);
    expect(await db.row<ConversationRow>('settings', conversationKey(p1, one.id))).toBeUndefined();
    expect(await db.row<BeforeRow>('settings', beforeKey(p1, one.id, turnOne))).toBeUndefined();
    expect(await db.row<ConversationRow>('settings', conversationKey(p2, two.id))).toBeDefined();
    expect(await db.row<BeforeRow>('settings', beforeKey(p2, two.id, turnTwo))).toBeDefined();
  });
});

describe('a failed write (lane A Q4)', () => {
  it('a putRow that throws once ends the turn error with an Error: row; result.messages still hold the assistant message and the tool result', async () => {
    const db = setup(), failing = failingOnce(db), c = chat(failing.db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), stop('tool_calls')],
      [say('Never reached.'), stop('end')],
    ]);
    const result = await c.send(conversation, provider, 'How many clips?');
    expect(result.rows.at(-1)).toEqual({ kind: 'event', text: expect.stringMatching(/^Error:/) });
    expect(failing.state.thrown).toBe(true);
    expect(result.stop).toBe('error');
    expect(result.messages).toEqual([
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: expect.objectContaining({ success: true }) },
    ]);
    expect(provider.requests).toHaveLength(1);
  });
});

describe('a write after a delivered guidance message (ticket row 28, plan §3)', () => {
  it('when the next request starts, the stored turn holds the run call, the skipped call and the guidance message', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue();
    let atRequest: Conversation | undefined;
    const executor: ToolExecutor = { execute(call) { if (call.callId === 'c1') queue.send('Use the blue title.'); return c.executor.execute(call); } };
    const provider = readingProvider(new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('c2', 'context', {}), stop('tool_calls')],
      [say('Blue it is.'), stop('end')],
    ]), async n => { if (n === 1) atRequest = await stored(db, 'p1', conversation.id); });
    const result = await c.send(conversation, provider, 'Add a title.', { queue, executor });
    expect(atRequest?.turns.at(-1)?.messages).toEqual([
      { role: 'user', text: 'Add a title.' },
      { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'context', input: {} }, { id: 'c2', name: 'context', input: {} }] },
      { role: 'tool', id: 'c1', result: expect.objectContaining({ success: true }) },
      { role: 'tool', id: 'c2', result: { success: false, code: 'SKIPPED', error: 'Skipped after new guidance from the user.', message: 'Skipped after new guidance from the user.' } },
      { role: 'user', text: 'Use the blue title.' },
    ]);
    expect(result.stop).toBe('done');
  });
});

describe('not-sent after a stopped turn (ticket row 16, lane A Q5)', () => {
  it('a message queued before Stop, with no tool boundary, is stored as not-sent, and the turn is stored as stopped', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue(), controller = new AbortController();
    const provider = new ScriptedProvider([[say('Working.'), () => { queue.send('Also X.'); controller.abort(); }, stop('end')]]);
    const result = await c.send(conversation, provider, 'Trim the start.', { queue, signal: controller.signal });
    expect(result.stop).toBe('stopped');
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.notSent.map((n: NotSent) => n.text)).toEqual(['Also X.']);
    expect(row?.turns.at(-1)?.stop).toBe('stopped');
  });
});

describe('a failed turn-start write (review finding 1, lane A Q7 (b), plan §2)', () => {
  it('a Resend whose turn-start write fails leaves the conversation as it was; the next turn stores no turn without a stop and keeps the not-sent entry', async () => {
    const db = setup();
    let armed = false;
    const wrapped: ChatDb = {
      row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
      rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
      putRow: async <T>(store: StoreName, value: T) => {
        if (armed && (value as unknown as Partial<ConversationRow>).conversation) {
          armed = false;
          throw new Error('disk full');
        }
        await db.putRow(store, value);
      },
      deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
    };
    const c = chat(wrapped), conversation = c.store.create('p1'), queue = createQueue();
    const provider = new ScriptedProvider([queuedAtTheEnd(queue, 'Also trim the end.'), [say('Going on.'), stop('end')]]);
    await c.send(conversation, provider, 'Trim the start.', { queue });
    const entry: NotSent = conversation.notSent[0], notSentBefore: NotSent[] = [...conversation.notSent];
    armed = true;
    await expect(c.send(conversation, provider, entry.text, { notSentId: entry.id })).rejects.toThrow('disk full');
    expect(conversation.turns).toHaveLength(1);
    expect(conversation.notSent).toEqual(notSentBefore);
    await c.send(conversation, provider, 'Go on.');
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.turns.slice(0, -1).every((t: StoredTurn) => t.stop !== undefined)).toBe(true);
    expect(row?.notSent.map((n: NotSent) => n.text)).toEqual(['Also trim the end.']);
  });
});

/** A ChatDb that, after arm(), holds the first conversation-row put at a gate before it reaches the database (plan §3.7). A
 *  conversation put made while it holds goes through at once and opens the gate when it is done; release() opens the gate
 *  only if no such put is in flight. `puts` gets each conversation put's updatedAt once that put resolves. */
function holdingDb(db: ProjectStore) {
  let armed = false, holding = false, passing = false, enter!: () => void, open!: () => void;
  const atGate = new Promise<void>(resolve => { enter = resolve; });
  const gate = new Promise<void>(resolve => { open = () => { holding = false; resolve(); }; });
  const puts: number[] = [];
  const wrapped: ChatDb = {
    row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
    rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
    putRow: async <T>(store: StoreName, value: T) => {
      const conversation = (value as unknown as Partial<ConversationRow>).conversation;
      if (conversation && armed) {
        armed = false; holding = true; enter();
        await gate;
      } else if (conversation && holding) {
        passing = true;
        await db.putRow(store, value);
        puts.push(conversation.updatedAt);
        passing = false; open();
        return;
      }
      await db.putRow(store, value);
      if (conversation) puts.push(conversation.updatedAt);
    },
    deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
  };
  return { db: wrapped, puts, atGate, arm: () => { armed = true; }, release: () => { if (!passing) open(); } };
}

describe('one store call at a time per conversation (decider 17:38, D115)', () => {
  it('a not-sent entry deleted while a Resend\'s turn start is pending stays deleted, and updatedAt never moves back', async () => {
    const db = setup(), h = holdingDb(db), c = chat(h.db), conversation = c.store.create('p1'), queue = createQueue();
    const provider = new ScriptedProvider([queuedAtTheEnd(queue, 'Also trim the end.'), queuedAtTheEnd(queue, 'Use the blue title.')]);
    await c.send(conversation, provider, 'Trim the start.', { queue });
    await c.send(conversation, provider, 'Add a title.', { queue });
    const [a, b]: NotSent[] = conversation.notSent;
    h.arm();
    const begin = c.store.beginTurn(conversation, a.text, snapshot(c.editor.doc), a.id);
    await h.atGate;
    const removal = c.store.removeNotSent(conversation, b.id);
    h.release();
    await Promise.all([begin, removal]);
    expect(conversation.notSent).toEqual([]);
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.notSent).toEqual([]);
    expect(row?.turns).toHaveLength(3);
    expect(h.puts.slice(1).every((at: number, i: number) => at > h.puts[i])).toBe(true);
    expect(conversation.updatedAt).toBe(h.puts.at(-1));
  });

  it('a message left at another turn\'s end while a Resend\'s turn start is pending is kept as not-sent', async () => {
    const db = setup(), h = holdingDb(db), c = chat(h.db), conversation = c.store.create('p1'), queue = createQueue();
    await c.send(conversation, new ScriptedProvider([queuedAtTheEnd(queue, 'Also trim the end.')]), 'Trim the start.', { queue });
    const entry: NotSent = conversation.notSent[0];
    const x = await c.store.beginTurn(conversation, 'Trim the end.', snapshot(c.editor.doc));
    h.arm();
    const begin = c.store.beginTurn(conversation, entry.text, snapshot(c.editor.doc), entry.id);
    await h.atGate;
    const ended = c.store.endTurn(conversation, x,
      { stop: 'done', rows: [], messages: [{ role: 'assistant', text: 'Done.', calls: [] }], todo: { tasks: [] } }, ['Also L.']);
    h.release();
    const [resent] = await Promise.all([begin, ended]);
    expect(conversation.notSent.map((n: NotSent) => n.text)).toEqual(['Also L.']);
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.notSent.map((n: NotSent) => n.text)).toEqual(['Also L.']);
    expect(row?.turns.slice(-2).map((t: StoredTurn) => t.id)).toEqual([x.id, resent.id]);
    expect(row?.turns.at(-2)?.stop).toBe('done');
    expect(h.puts.slice(1).every((at: number, i: number) => at > h.puts[i])).toBe(true);
    expect(conversation.updatedAt).toBe(h.puts.at(-1));
  });
});

// holdingDb holds a put before it reaches the database, and fake-indexeddb runs the transactions on one object store in the
// order they were created. So a call off the chain, made while the put is held, creates its first transaction before the put's.
describe('load and remove on the store chain (lane A 29 Nov, Q-A4 (b))', () => {
  it('S1 (Q-A4 (b); row 26): a load while an endTurn write on that conversation is pending returns the stored stop and no "Response interrupted" row, and the stored row has no interrupted mark', async () => {
    const db = setup(), h = holdingDb(db), c = chat(h.db), conversation = c.store.create('p1');
    const turn = await c.store.beginTurn(conversation, 'Trim the start.', snapshot(c.editor.doc));
    expect((await stored(db, 'p1', conversation.id))?.turns.map((t: StoredTurn) => t.stop)).toEqual([undefined]);
    h.arm();
    const ended = c.store.endTurn(conversation, turn,
      { stop: 'done', rows: [{ kind: 'text', text: 'Trimmed the start.' }], messages: [{ role: 'assistant', text: 'Trimmed the start.', calls: [] }], todo: { tasks: [] } }, []);
    await h.atGate;
    // Off the chain, load reads the row now: the read is issued before release() lets the held put reach the database, so
    // it finds the turn with no stop and marks it interrupted.
    const loading = c.store.load('p1', conversation.id);
    h.release();
    const [, loaded] = await Promise.all([ended, loading]);
    expect(loaded?.turns.at(-1)?.stop).toBe('done');
    expect(loaded?.turns.at(-1)?.rows).not.toContainEqual({ kind: 'event', text: INTERRUPTED });
    const row = await stored(db, 'p1', conversation.id);
    expect(row?.turns.at(-1)?.stop).toBe('done');
    expect(row?.turns.at(-1)?.rows).not.toContainEqual({ kind: 'event', text: INTERRUPTED });
  });

  it('S2 (Q-A4 (b); review R1): a remove while a put on that conversation is pending leaves neither its conversation row nor any of its before rows stored', async () => {
    const db = setup(), h = holdingDb(db), c = chat(h.db), conversation = c.store.create('p1');
    const turn = await c.store.beginTurn(conversation, 'Trim the start.', snapshot(c.editor.doc));
    const range = beforeKey('p1', conversation.id, '');
    expect((await stored(db, 'p1', conversation.id))?.turns).toHaveLength(1);
    expect(await db.row<BeforeRow>('settings', beforeKey('p1', conversation.id, turn.id))).toBeDefined();
    h.arm();
    const ended = c.store.endTurn(conversation, turn,
      { stop: 'done', rows: [{ kind: 'text', text: 'Trimmed the start.' }], messages: [{ role: 'assistant', text: 'Trimmed the start.', calls: [] }], todo: { tasks: [] } }, []);
    await h.atGate;
    const removal = c.store.remove('p1', conversation.id);
    h.release();
    await Promise.all([ended, removal]);
    expect(await stored(db, 'p1', conversation.id)).toBeUndefined();
    expect((await db.rows<BeforeRow>('settings')).filter((r: BeforeRow) => r.id.startsWith(range))).toEqual([]);
  });

  // S3 pins the chain order through a spy on db.rowsIn, not a stored outcome: fake-indexeddb gives the same final rows in both orders (lane A 29 Nov).
  it('S3 (pin; Q-E4 (a); review F2; R1\'s order): a remove behind a held saveStep put and the endTurn queued after it reads no before row until both have landed, and leaves neither the conversation row nor any of its before rows stored', async () => {
    const db = setup(), h = holdingDb(db), c = chat(h.db), conversation = c.store.create('p1');
    const turn = await c.store.beginTurn(conversation, 'Trim the start.', snapshot(c.editor.doc));
    const range = beforeKey('p1', conversation.id, '');
    expect(await db.row<BeforeRow>('settings', beforeKey('p1', conversation.id, turn.id))).toBeDefined();
    const rowsIn = vi.spyOn(db, 'rowsIn');
    h.arm();
    const saved = c.store.saveStep(conversation, turn, { rows: [{ kind: 'text', text: 'Trimming.' }], messages: [{ role: 'assistant', text: 'Trimming.', calls: [] }], todo: { tasks: [] } });
    await h.atGate;
    const ended = c.store.endTurn(conversation, turn,
      { stop: 'done', rows: [{ kind: 'text', text: 'Trimmed the start.' }], messages: [{ role: 'assistant', text: 'Trimmed the start.', calls: [] }], todo: { tasks: [] } }, []);
    const removal = c.store.remove('p1', conversation.id);
    // Counted before the release: on the chain, remove's op waits behind both writes, so it has not read the before rows yet.
    const early = rowsIn.mock.calls.filter(([, lower]) => lower === range).length;
    h.release();
    await Promise.all([saved, ended, removal]);
    expect(early).toBe(0);
    expect(await stored(db, 'p1', conversation.id)).toBeUndefined();
    expect((await db.rows<BeforeRow>('settings')).filter((r: BeforeRow) => r.id.startsWith(range))).toEqual([]);
  });
});
