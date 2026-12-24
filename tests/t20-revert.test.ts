// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b, the document Revert (plan: lane E scratch `t20-slice2b-plan.md` §4.6-§4.7; ticket rows 11, 18, 19, 20, 26; G2 and
// G3). Each test runs stored turns through sendTurn over fake-indexeddb, createEditor and the chat's own Executor, then calls
// revertTurn with the editor's own bus. R1-R6: each test's first failing assertion is one the do-nothing stubs of commit 3
// (revertTurn, truncate, revertTo) cannot meet. P1 is a pin, not red first: it passes on the stubs and with the bodies.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import type { ToolExecutor, TurnQueue } from '../apps/web/src/chat/loop';
import { createQueue } from '../apps/web/src/chat/loop';
import type { ChatProvider } from '../apps/web/src/chat/provider';
import { REVERT_LABEL, revertTurn } from '../apps/web/src/chat/revert';
import { sendTurn } from '../apps/web/src/chat/session';
import {
  beforeKey, conversationKey, createChatStore,
  type ChatDb, type ChatStore, type Conversation, type ConversationRow, type StoredTurn,
} from '../apps/web/src/chat/store';
import type { TodoTask } from '../apps/web/src/chat/todo';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Connection } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { emptyDocument, type Asset, type AssetLink, type ProjectDocument } from '../apps/web/src/store/model';
import { snapshot, type Snapshot } from '../apps/web/src/timeline/bus';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall } from './t20-mock';

// The helpers below are copies of tests/t20-store.test.ts's (a test file is never imported: its tests would register here).
// LOCAL and CHAT_MODEL: t20-store.test.ts:28-29. world(): :31.
const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHAT_MODEL: { connection: Connection; model: string } = { connection: LOCAL, model: 'scripted' };

const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

// setup(): t20-store.test.ts:34-44. A fresh database name per test; setup(name) opens a second store on the same database.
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

/** chat(): t20-store.test.ts:46-57. One tab's chat: a chat store over `db` (ids `<prefix>1`, `<prefix>2`, …; the clock counts
 *  1, 2, …), an editor and the chat's own Executor. `send` runs one stored turn; `extra.executor` replaces the Executor for
 *  that turn. */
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

/** stored(): t20-store.test.ts:59-61. The conversation as stored, read raw. */
const stored = async (db: ProjectStore, projectId: string, conversationId: string): Promise<Conversation | undefined> =>
  (await db.row<ConversationRow>('settings', conversationKey(projectId, conversationId)))?.conversation;

/** A reply that reads the timeline and then deletes one clip (the input shape of t20-loop.test.ts:44): the read keeps the
 *  stale-read gate open for the delete. */
const deleting = (n: string, itemId: string) =>
  [...toolCall(`c${n}`, 'context', {}), ...toolCall(`d${n}`, 'deleteItems', { itemIds: [itemId] }), stop('tool_calls')];

describe('Revert sits under its own turn (ticket row 18)', () => {
  it('R1 (row 18): each Revert gives back the document from before its own turn, a turn that started on an empty timeline included, and a reload keeps the same turns', async () => {
    const db = setup(), c = chat(db, { doc: emptyDocument() }), conversation = c.store.create('p1');
    // Turn 0 starts on an empty timeline: its executor double adds three clips as the agent.
    const clips = build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000), video('v2', 'V1', 4000, 8000), video('v3', 'V1', 8000, 12000)] });
    const adding: ToolExecutor = {
      async execute() {
        c.editor.bus.run('Add items', 'agent', draft => { draft.tracks = clips.tracks; draft.items = clips.items; draft.layerOrder = clips.layerOrder; });
        return { success: true };
      },
    };
    const provider = new ScriptedProvider([
      [...toolCall('k0', 'context', {}), stop('tool_calls')], [say('Added three clips.'), stop('end')],
      deleting('1', 'v1'), [say('Deleted the first clip.'), stop('end')],
      deleting('2', 'v2'), [say('Deleted the second clip.'), stop('end')],
      deleting('3', 'v3'), [say('Deleted the third clip.'), stop('end')],
    ]);
    const before: Snapshot[] = [snapshot(c.editor.doc)];
    await c.send(conversation, provider, 'Add my three clips.', { executor: adding });
    for (const id of ['v1', 'v2', 'v3']) {
      before.push(snapshot(c.editor.doc));
      await c.send(conversation, provider, `Delete ${id}.`);
    }
    const ids: string[] = conversation.turns.map((t: StoredTurn) => t.id);
    expect(ids).toHaveLength(4);
    expect(before.map((s: Snapshot) => s.items.length)).toEqual([0, 3, 2, 1]);
    expect(c.editor.doc.items).toEqual([]);
    await revertTurn({ store: c.store, conversation, turnId: ids[3], bus: c.editor.bus });
    expect(snapshot(c.editor.doc)).toEqual(before[3]);
    expect(conversation.turns.map((t: StoredTurn) => t.id)).toEqual(ids.slice(0, 3));
    // The headless form of "after a reload the Revert controls sit under the same turns": a second store on the same database.
    const reloaded = createChatStore(setup(db.name));
    const loaded = await reloaded.load('p1', conversation.id);
    expect(loaded?.turns.map((t: StoredTurn) => t.id)).toEqual(ids.slice(0, 3));
    for (const [n, id] of ids.slice(0, 3).entries()) expect(await reloaded.before('p1', conversation.id, id)).toEqual(before[n]);
    await revertTurn({ store: c.store, conversation, turnId: ids[0], bus: c.editor.bus });
    expect(snapshot(c.editor.doc)).toEqual(before[0]);
    expect(c.editor.doc.items).toEqual([]);
    expect(conversation.turns).toEqual([]);
    expect((await stored(db, 'p1', conversation.id))?.turns).toEqual([]);
  });
});

describe('one undoable step with the exact duration (ticket row 19, G2)', () => {
  it('R2 (row 19, G2): after Revert the snapshot is deep-equal JSON to the one before the turn, a set duration longer than the content included; it is one undo entry', async () => {
    const db = setup(), c = chat(db, { doc: { ...world(), duration: 9000 } }), conversation = c.store.create('p1');
    const before = snapshot(c.editor.doc);
    await c.send(conversation, new ScriptedProvider([deleting('1', 'v1'), [say('Deleted the clip.'), stop('end')]]), 'Delete the clip.');
    const afterTurn = snapshot(c.editor.doc);
    // The turn's delete made the duration follow the content (bus.ts:58), so only the snapshot path gives 9000 back.
    expect(afterTurn.items).toEqual([]);
    expect(afterTurn.duration).not.toBe(9000);
    expect(c.editor.bus.undoStack).toHaveLength(1);
    await revertTurn({ store: c.store, conversation, turnId: conversation.turns[0].id, bus: c.editor.bus });
    expect(JSON.stringify(snapshot(c.editor.doc))).toBe(JSON.stringify(before));
    expect(c.editor.doc.duration).toBe(9000);
    expect(c.editor.bus.undoStack).toHaveLength(2);
    expect(c.editor.bus.undoStack.at(-1)).toMatchObject({ label: 'Revert AI turn', source: 'user' });
    expect(REVERT_LABEL).toBe('Revert AI turn');
    c.editor.bus.undo();
    expect(snapshot(c.editor.doc)).toEqual(afterTurn);
    c.editor.bus.redo();
    expect(snapshot(c.editor.doc)).toEqual(before);
  });
});

describe('the next request is clean (ticket row 20)', () => {
  it('R3 (row 20): the request after a Revert holds none of the reverted turn\'s user text, assistant text or call id, and still holds the turn before it', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([
      [...toolCall('call-one', 'context', {}), stop('tool_calls')], [say('One clip.'), stop('end')],
      [...toolCall('call-two', 'context', {}), stop('tool_calls')], [say('Captions are not on yet.'), stop('end')],
      [say('Nothing to trim.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'How many clips?');
    await c.send(conversation, provider, 'Are the captions on?');
    await revertTurn({ store: c.store, conversation, turnId: conversation.turns[1].id, bus: c.editor.bus });
    await c.send(conversation, provider, 'Trim the end.');
    const request: string = JSON.stringify(provider.requests.at(-1)?.messages);
    expect(request).not.toContain('Are the captions on?');
    expect(request).not.toContain('Captions are not on yet.');
    expect(request).not.toContain('call-two');
    expect(request).toContain('How many clips?');
    expect(request).toContain('One clip.');
    expect(request).toContain('call-one');
    expect(conversation.turns.map((t: StoredTurn) => t.user)).toEqual(['How many clips?', 'Trim the end.']);
  });
});

describe('the todo goes back with its turn (ticket row 11)', () => {
  it('R4 (row 11): reverting the turn that made the list leaves no tasks, and the next turn starts with an empty list', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([
      [say('One clip.'), stop('end')],
      [...toolCall('t1', 'agentTodo', { action: 'create', tasks: [{ title: 'Trim the intro' }, { title: 'Add captions' }] }), stop('tool_calls')],
      [say('Planned two tasks.'), stop('end')],
      [say('Nothing planned.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'How many clips?');
    await c.send(conversation, provider, 'Plan the edit.');
    expect(conversation.turns.at(-1)?.todo.tasks.map((t: TodoTask) => t.title)).toEqual(['Trim the intro', 'Add captions']);
    await revertTurn({ store: c.store, conversation, turnId: conversation.turns[1].id, bus: c.editor.bus });
    expect(conversation.turns.at(-1)?.todo.tasks ?? []).toEqual([]);
    expect(conversation.turns).toHaveLength(1);
    const next = await c.send(conversation, provider, 'What is planned?');
    expect(next.todo.tasks).toEqual([]);
    expect((await stored(db, 'p1', conversation.id))?.turns.at(-1)?.todo.tasks).toEqual([]);
  });
});

describe('a failed Revert is reported (ticket row 19)', () => {
  it('R5 (row 19): a missing before row and a failed conversation write each reject revertTurn and leave the document, the turns and the undo history as they were', async () => {
    const db = setup();
    // The wrapper of t20-store.test.ts:419-428: the next conversation-row put throws once.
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
    const c = chat(wrapped), conversation = c.store.create('p1');
    const provider = new ScriptedProvider([deleting('1', 'v1'), [say('Deleted the clip.'), stop('end')], [say('Nothing else.'), stop('end')]]);
    await c.send(conversation, provider, 'Delete the clip.');
    await c.send(conversation, provider, 'Anything else?');
    const [first, second]: string[] = conversation.turns.map((t: StoredTurn) => t.id);
    const unchanged = { doc: snapshot(c.editor.doc), turns: [first, second], row: await stored(db, 'p1', conversation.id) };
    const check = async () => {
      expect(snapshot(c.editor.doc)).toEqual(unchanged.doc);
      expect(conversation.turns.map((t: StoredTurn) => t.id)).toEqual(unchanged.turns);
      expect(c.editor.bus.undoStack).toHaveLength(1);
      expect(await stored(db, 'p1', conversation.id)).toEqual(unchanged.row);
    };
    // (a) The before row of the second turn is gone.
    await db.deleteRow('settings', beforeKey('p1', conversation.id, second));
    await expect(revertTurn({ store: c.store, conversation, turnId: second, bus: c.editor.bus }))
      .rejects.toThrow('The state before this turn is not stored, so it can\'t be reverted.');
    await check();
    // (b) The first turn's before row is stored, and the truncating write fails.
    armed = true;
    await expect(revertTurn({ store: c.store, conversation, turnId: first, bus: c.editor.bus })).rejects.toThrow('disk full');
    expect(armed).toBe(false);
    await check();
    // Plan §4.2 step 1: a turn id that is not in the conversation.
    await expect(revertTurn({ store: c.store, conversation, turnId: 'no-such-turn', bus: c.editor.bus }))
      .rejects.toThrow('This turn is no longer in the conversation.');
    await check();
  });
});

describe('an interrupted turn is revertable (ticket row 26)', () => {
  it('R6 (row 26): a turn that died after an agent edit loads as interrupted, and its Revert gives back the before snapshot and leaves no turns', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const before = snapshot(c.editor.doc);
    const turn = await c.store.beginTurn(conversation, 'Delete the clip.', before);
    c.editor.bus.run('Delete items', 'agent', draft => { draft.items = []; });
    expect(c.editor.doc.items).toEqual([]);
    // No endTurn: the turn died mid-way. load() marks it interrupted (store.ts:76-80).
    const loaded = await c.store.load('p1', conversation.id);
    expect(loaded?.turns.map((t: StoredTurn) => t.stop)).toEqual(['interrupted']);
    await revertTurn({ store: c.store, conversation: loaded!, turnId: turn.id, bus: c.editor.bus });
    expect(snapshot(c.editor.doc)).toEqual(before);
    expect(loaded?.turns).toEqual([]);
    expect((await stored(db, 'p1', conversation.id))?.turns).toEqual([]);
    expect(c.editor.bus.undoStack.at(-1)).toMatchObject({ label: 'Revert AI turn', source: 'user' });
  });
});

describe('the not-sent entries go back with their turns (lane A Q3 (a))', () => {
  // A pin, not red first: commit 5's truncate already keeps only the entries made before the reverted turn (store.ts:133).
  it('R7 (pin; lane A Q3 (a), 28 Nov): a Revert drops the not-sent entries made at or after its turn and keeps the earlier ones', async () => {
    // chat()'s clock counts 1, 2, …: every now() is a new millisecond, so each entry's `at` lies between the turns' `at`.
    const db = setup(), c = chat(db), conversation = c.store.create('p1'), queue = createQueue();
    // queuedAtTheEnd's shape (t20-store.test.ts:89): a text queued while the final reply streams finds no tool boundary, so
    // endTurn leaves it as a not-sent entry.
    const provider = new ScriptedProvider([
      [say('Trimmed the start.'), () => queue.send('Also trim the end.'), stop('end')],
      [say('Added a title.'), () => queue.send('Use the blue title.'), stop('end')],
    ]);
    await c.send(conversation, provider, 'Trim the start.', { queue });
    await c.send(conversation, provider, 'Add a title.', { queue });
    expect(conversation.notSent).toEqual([expect.objectContaining({ text: 'Also trim the end.' }), expect.objectContaining({ text: 'Use the blue title.' })]);
    const [first] = conversation.notSent;
    await revertTurn({ store: c.store, conversation, turnId: conversation.turns[1].id, bus: c.editor.bus });
    expect(conversation.notSent).toEqual([first]);
    expect((await stored(db, 'p1', conversation.id))?.notSent).toEqual([first]);
  });
});

describe('the G3 pin: imported media stay (plan §4.7, lane E 18:2x)', () => {
  // A pin, not red first: the before row is a Snapshot with no assets and revertTurn touches no asset store, so this passes
  // on commit 3's stubs and with commit 5's bodies.
  it('P1 (pin, G3): media imported during a reverted AI turn stay in the library; only the document goes back', async () => {
    const db = setup(), c = chat(db), conversation = c.store.create('p1');
    const asset: Asset = {
      id: 'asset-new', name: 'beach.mp4', type: 'video', sizeBytes: 1000, mimeType: 'video/mp4', folderId: null,
      created_at: '2026-11-28T00:00:00Z', recorded_at: null, location: null, durationMs: 5000,
    };
    const link: AssetLink = {
      id: 'p1:asset-new', projectId: 'p1', assetId: 'asset-new', agent_id: 'video_1', content_type: 'video',
      added_at: '2026-11-28T00:00:00Z', deleted_at: null,
    };
    // The way an import lands in storage: an `assets` row and the project's `links` row (database.ts:13, attach :340).
    const importing: ToolExecutor = {
      async execute() { await db.putRow('assets', asset); await db.putRow('links', link); return { success: true }; },
    };
    const provider = new ScriptedProvider([[...toolCall('k1', 'context', {}), stop('tool_calls')], [say('Imported one clip.'), stop('end')]]);
    await c.send(conversation, provider, 'Import my beach clip.', { executor: importing });
    await revertTurn({ store: c.store, conversation, turnId: conversation.turns[0].id, bus: c.editor.bus });
    expect((await db.library()).assets).toEqual([asset]);
    expect(await db.projectAssets('p1')).toEqual([link]);
  });
});
