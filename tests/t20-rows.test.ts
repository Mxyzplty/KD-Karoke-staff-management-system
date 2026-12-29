// SPDX-License-Identifier: AGPL-3.0-only
// T20, ticket rows 10, 18, 19, 21 and 42: the panel's controller with a scripted model, the chat's own Executor and a real editor.
// What the panel shows of these rows is in t20-display.test.ts; the clicks and the keys are in tests/ui/t20-rows.spec.ts.
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../apps/web/src/agent/protocol';
import { createChatController, type ChatController, type ChatControllerDb, type TurnView } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import type { ChatMessage } from '../apps/web/src/chat/provider';
import { beforeKey, type ConversationRow } from '../apps/web/src/chat/store';
import { saveProviders } from '../apps/web/src/settings/providers';
import { ProjectStore, type StoreName } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { snapshot, type Snapshot } from '../apps/web/src/timeline/bus';
import { createEditor, type EditorHarness } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

const world = () => build({ tracks: [mkTrack('V1', 'video'), mkTrack('O1', 'overlay')], items: [video('v1', 'V1', 0, 4000), video('v2', 'V1', 4000, 8000)] });
const opened: ProjectStore[] = [], mounted: ChatController[] = [];
function database(): ProjectStore {
  const media: MediaStore = { write: vi.fn(async () => {}), read: vi.fn(async () => new Blob()), remove: vi.fn(async () => {}) };
  const db = new ProjectStore(crypto.randomUUID(), () => Date.now(), media);
  opened.push(db);
  return db;
}
beforeEach(() => useIds());
afterEach(async () => {
  for (const c of mounted.splice(0)) { c.stop(); await c.settled(); c.unmount(); }
  for (const db of opened.splice(0)) await db.close();
  resetIds();
});

/** A mounted controller on `editor`, as the panel has it. A second one on the same database is the chat after a reload. */
async function open(db: ProjectStore, editor: EditorHarness, provider: ScriptedProvider = new ScriptedProvider([]), over: ChatControllerDb = db): Promise<ChatController> {
  await saveProviders(db, { connections: [{ id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' }], fallback: null, jobs: { chat: { connection: 'local', model: 'scripted' } }, speech: 'local' });
  const executor = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage(), ui: () => ({ selection: [], playheadMs: 0 }) });
  const controller = createChatController({ projectId: 'p1', db: over, runtime: () => editor.runtime, executor, provider });
  mounted.push(controller);
  await controller.mount();
  return controller;
}
async function chat(options: { doc?: ProjectDocument; replies: (c: () => ChatController, editor: EditorHarness) => Step[][]; over?: (db: ProjectStore) => ChatControllerDb }) {
  const db = database(), editor = createEditor(options.doc ?? world());
  let controller!: ChatController;
  const provider = new ScriptedProvider(options.replies(() => controller, editor));
  controller = await open(db, editor, provider, options.over?.(db));
  return { db, editor, provider, controller };
}
/** Sends `text` and waits for the turn's end and its last write. */
async function send(c: ChatController, text: string): Promise<TurnView> {
  expect(c.send(text)).toBe(true);
  await c.settled();
  return c.getState().turns.at(-1)!;
}
async function revert(c: ChatController, turnId: string) { c.askRevert(turnId); expect(c.getState().revertConfirm?.turnId).toBe(turnId); await c.confirmRevert(); }
const ids = (c: ChatController) => c.getState().turns.map(t => t.id);
const itemIds = (editor: EditorHarness) => editor.doc.items.map(i => i.id);
const history = (editor: EditorHarness) => editor.bus.undoStack.map(e => [e.label, e.source]);
/** The result of call `id` as a model request carries it. */
const resultIn = (request: { messages: unknown[] }, id: string): ToolResult => {
  const message = (request.messages as ChatMessage[]).find(m => m.role === 'tool' && m.id === id);
  if (message?.role !== 'tool') throw new Error(`no result of ${id} in the request`);
  return message.result;
};
const shape = (id: string, timelineStart: number) => toolCall(id, 'addShape', { shape: 'rectangle', bounds: { x: 0, y: 0, width: 100, height: 100 }, duration: 2, trackId: 'O1', timelineStart });

describe('the undo history of a chat call (ticket row 10)', () => {
  it('R10: a call that changes several items is one agent entry under the command\'s label; reading calls add none', async () => {
    const { controller, editor } = await chat({ replies: () => [
      [...toolCall('c1', 'context', {}), ...toolCall('m1', 'moveItem', { itemIds: ['v1', 'v2'], by: 10 }), ...toolCall('c2', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1', 'v2'] }), stop('tool_calls')],
      [say('Moved both, then deleted both.'), stop('end')],
    ] });
    const turn = await send(controller, 'Move both clips, then delete them.');
    expect(turn.calls.m1.result).toMatchObject({ success: true });
    expect(history(editor), 'one entry per changing call').toEqual([['Move items', 'agent'], ['Delete items', 'agent']]);
    expect(itemIds(editor)).toEqual([]);
    editor.bus.undo();
    expect(editor.doc.items.map(i => [i.id, i.display.from])).toEqual([['v1', 10_000], ['v2', 14_000]]);
  });
});

describe('Revert of every turn (ticket row 18)', () => {
  it('R18 (the ticket\'s own test): four turns, the first on an empty timeline; after a reload the Reverts sit under the same turns; reverting turn 3 and then turn 0 gives back what was before each', async () => {
    const { controller, db, editor } = await chat({ doc: build({ tracks: [mkTrack('O1', 'overlay')] }), replies: () => [
      [...toolCall('c0', 'context', {}), ...shape('s0', 0), stop('tool_calls')], [say('Added one.'), stop('end')],
      ...[1, 2, 3].flatMap((n): Step[][] => [[...shape(`s${n}`, 2 * n), stop('tool_calls')], [say('Added another.'), stop('end')]]),
    ] });
    const before: Snapshot[] = [];
    for (let n = 0; n < 4; n++) { before.push(snapshot(editor.doc)); await send(controller, `Add shape ${n}.`); }
    expect(before.map(s => s.items.length)).toEqual([0, 1, 2, 3]);
    expect(editor.doc.items).toHaveLength(4);
    const turns = ids(controller);
    const controls = (c: ChatController) => c.getState().turns.map(t => [t.id, t.canRevert]);
    const second = await open(db, editor);
    expect(controls(second), 'the Reverts after a reload').toEqual(turns.map(id => [id, true]));
    await revert(second, turns[3]);
    expect(snapshot(editor.doc), 'before turn 3').toEqual(before[3]);
    const third = await open(db, editor);
    expect(controls(third), 'the Reverts after a Revert and a reload').toEqual(turns.slice(0, 3).map(id => [id, true]));
    await revert(third, turns[0]);
    expect(snapshot(editor.doc), 'before turn 0').toEqual(before[0]);
    expect(ids(third)).toEqual([]);
  });

  it('R18b: a failed turn has Revert, and it takes back the edit made before the failure', async () => {
    // The second request has no scripted reply, so the provider throws.
    const { controller, editor } = await chat({ replies: () => [[...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')]] });
    const before = snapshot(editor.doc), turn = await send(controller, 'Delete the first clip.');
    expect(turn.stop).toBe('error');
    expect(itemIds(editor)).toEqual(['v2']);
    expect(turn.canRevert, 'Revert after an ended turn').toBe(true);
    await revert(controller, turn.id);
    expect(snapshot(editor.doc)).toEqual(before);
    expect(ids(controller)).toEqual([]);
  });

  it('R18c: a stopped turn has Revert, and it takes back the edit made before the Stop', async () => {
    const { controller, editor } = await chat({ replies: c => [
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Next, the second clip.'), () => c().stop(), ...toolCall('d2', 'deleteItems', { itemIds: ['v2'] }), stop('tool_calls')],
    ] });
    const before = snapshot(editor.doc), turn = await send(controller, 'Delete both clips.');
    expect(turn.stop).toBe('stopped');
    expect(itemIds(editor)).toEqual(['v2']);
    expect(turn.canRevert, 'Revert after an ended turn').toBe(true);
    await revert(controller, turn.id);
    expect(snapshot(editor.doc)).toEqual(before);
    expect(ids(controller)).toEqual([]);
  });
});

describe('a failed Revert (ticket row 19)', () => {
  it('R19: the reason is in the turn\'s state, nothing has changed, and the next try succeeds and clears it; a missing before row has its own reason; no Revert asks the model', async () => {
    let failing = false;
    const { controller, db, editor, provider } = await chat({
      replies: () => [
        [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')], [say('Deleted it.'), stop('end')], [say('Nothing else.'), stop('end')],
      ],
      over: db => ({
        row: <T>(store: StoreName, key: string) => db.row<T>(store, key),
        rowsIn: <T>(store: StoreName, lower: string, upper: string) => db.rowsIn<T>(store, lower, upper),
        putRow: async <T>(store: StoreName, value: T) => {
          if (failing && (value as Partial<ConversationRow>).conversation) throw new Error('disk full');
          await db.putRow(store, value);
        },
        deleteRow: (store: StoreName, key: string) => db.deleteRow(store, key),
        projectAssets: (projectId: string) => db.projectAssets(projectId),
        library: () => db.library(),
      }),
    });
    const before = snapshot(editor.doc);
    await send(controller, 'Delete the first clip.');
    await send(controller, 'Anything else?');
    const after = snapshot(editor.doc), [first, second] = ids(controller), requests = provider.requests.length;
    const errors = () => controller.getState().turns.map(t => t.revertError);
    failing = true;
    await revert(controller, first);
    expect(errors(), 'the reason of the failed write').toEqual(['disk full', null]);
    expect(snapshot(editor.doc)).toEqual(after);
    expect(history(editor)).toEqual([['Delete items', 'agent']]);
    expect(controller.getState().turns.map(t => [t.id, t.canRevert])).toEqual([[first, true], [second, true]]);
    failing = false;
    await db.deleteRow('settings', beforeKey('p1', controller.getState().conversationId!, second));
    await revert(controller, second);
    expect(errors()).toEqual(['disk full', 'The state before this turn is not stored, so it can\'t be reverted.']);
    await revert(controller, first);
    expect(snapshot(editor.doc)).toEqual(before);
    expect(ids(controller)).toEqual([]);
    expect(provider.requests).toHaveLength(requests);
  });
});

describe('undo after an agent turn (ticket row 21)', () => {
  // The clause "the next request reflects the undone state": R21 by a read, R21b by the editor state in the request itself (row 12).
  it('R21: undo takes back the agent\'s last command and only that one; the next turn\'s read shows the undone state to the model', async () => {
    const { controller, editor, provider } = await chat({ replies: () => [
      [...toolCall('c1', 'context', {}), ...shape('s1', 0), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), ...toolCall('c2', 'context', {}), stop('tool_calls')], [say('Added a shape and deleted the clip.'), stop('end')],
      [...toolCall('c3', 'context', {}), stop('tool_calls')], [say('The clip is back.'), stop('end')],
    ] });
    await send(controller, 'Add a shape and delete the first clip.');
    expect(history(editor)).toEqual([['Add items', 'agent'], ['Delete items', 'agent']]);
    // What Ctrl+Z dispatches.
    expect(editor.intent({ type: 'undo' })).toEqual({ ok: true });
    expect(itemIds(editor), 'the clip is back and the shape stays').toEqual(expect.arrayContaining(['v1', 'v2']));
    expect(editor.doc.items).toHaveLength(3);
    expect(history(editor)).toEqual([['Add items', 'agent']]);
    await send(controller, 'What is on the timeline?');
    const request = provider.requests.at(-1)!;
    expect(JSON.stringify(resultIn(request, 'c2'))).not.toContain('"v1"');
    expect(JSON.stringify(resultIn(request, 'c3')), 'the read after the undo').toContain('"v1"');
  });

  it('R21b: the first request of the next turn carries the undone state itself, with no tool call', async () => {
    const { controller, editor, provider } = await chat({ replies: () => [
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')], [say('Deleted the first clip.'), stop('end')],
      [say('The clip is back.'), stop('end')],
    ] });
    await send(controller, 'Delete the first clip.');
    expect(itemIds(editor)).toEqual(['v2']);
    const sent = provider.requests.length;
    expect(String(provider.requests.at(-1)!.editorState), 'before the undo').not.toContain('"id":"v1"');
    expect(editor.intent({ type: 'undo' })).toEqual({ ok: true });
    await send(controller, 'What is on the timeline?');
    // Only the first request of the turn: what the later ones carry is not this row's.
    expect(String(provider.requests[sent].editorState), 'after the undo').toContain('"id":"v1"');
  });
});

describe('a user edit in the middle of a turn (ticket row 42)', () => {
  it('R42: it is accepted while the turn runs, stands between the agent\'s entries in one undo history, and the agent\'s next read reports it', async () => {
    const mid: unknown[] = [];
    const { controller, editor, provider } = await chat({ replies: (c, e) => [
      [...toolCall('c1', 'context', {}), ...shape('s1', 0), stop('tool_calls')],
      [() => { mid.push(c().getState().running, e.intent({ type: 'deleteItems', itemIds: ['v2'], ripple: false })); }, ...toolCall('c2', 'context', {}), ...shape('s2', 2), stop('tool_calls')],
      [say('Added two shapes.'), stop('end')],
    ] });
    const turn = await send(controller, 'Add two shapes.');
    expect(mid).toEqual([true, { ok: true }]);
    expect(turn.stop).toBe('done');
    expect(history(editor), 'one history').toEqual([['Add items', 'agent'], ['Delete items', 'user'], ['Add items', 'agent']]);
    const request = provider.requests.at(-1)!;
    expect(JSON.stringify(resultIn(request, 'c1'))).toContain('"v2"');
    expect(JSON.stringify(resultIn(request, 'c2')), 'the read after the user\'s edit').not.toContain('"v2"');
    expect(itemIds(editor)).not.toContain('v2');
  });

  it('R42b: a call on an item that the user just deleted is refused with the current state, and the same call again says that the item is not there; the item stays deleted', async () => {
    const { controller, editor, provider } = await chat({ replies: (_c, e) => [
      [...toolCall('c1', 'context', {}), stop('tool_calls')],
      [() => { e.intent({ type: 'deleteItems', itemIds: ['v1'], ripple: false }); }, ...toolCall('m1', 'moveItem', { itemId: 'v1', to: 20 }), stop('tool_calls')],
      [...toolCall('m2', 'moveItem', { itemId: 'v1', to: 20 }), stop('tool_calls')],
      [say('That clip is gone.'), stop('end')],
    ] });
    const turn = await send(controller, 'Move the first clip.');
    const [stale, missing] = [resultIn(provider.requests[2], 'm1'), resultIn(provider.requests[3], 'm2')];
    expect(stale, 'the refusal after the user\'s edit').toMatchObject({ success: false, code: 'STALE_READ_REFRESHED', message: expect.stringContaining('the user modified state') });
    expect(JSON.stringify(stale.currentState)).toContain('"v2"');
    expect(JSON.stringify(stale.currentState)).not.toContain('"v1"');
    expect(missing).toMatchObject({ success: false, code: 'ITEM_NOT_FOUND', error: expect.stringContaining('v1') });
    expect(turn.rows.filter(r => r.kind === 'tool').map(r => r.status)).toEqual(['done', 'failed', 'failed']);
    expect(itemIds(editor)).toEqual(['v2']);
    expect(history(editor)).toEqual([['Delete items', 'user']]);
  });
});
