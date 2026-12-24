// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice "queue, Stop, cap, report" (ticket row 17): a Stop ends the turn within 1 s, also when the provider's stream ignores
// the abort signal or a tool call hangs, and a call that is left behind never changes the timeline later. The held call is a real
// async tool: addMedia with a built-in element, held where its file is imported (agent/executor.ts, callCatalogueTool).
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import { LEDGER_KEY } from '../apps/web/src/agent/ledger';
import { Watcher } from '../apps/web/src/agent/watch';
import type { ChatController } from '../apps/web/src/chat/controller';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { runTurn } from '../apps/web/src/chat/loop';
import type { ChatEvent, ChatProvider } from '../apps/web/src/chat/provider';
import { stoppable } from '../apps/web/src/chat/stop';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Asset } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';
import { chat, cleanUp, done, hold, PROVIDERS, stored, WAIT } from './t20-chat-support';
import { build, mkTrack, useIds, video } from './t03-fixtures';
import { memoryStorage, say, ScriptedProvider, stop, toolCall, type Step } from './t20-mock';

beforeEach(() => useIds());
afterEach(cleanUp);

const STAR: Asset = { id: 'asset-star', name: 'star.png', type: 'image', sizeBytes: 10, mimeType: 'image/png', folderId: null, created_at: '2026-12-23T00:00:00Z', recorded_at: null, location: null, durationMs: null };
const ADD = { assetId: 'element:sticker-star', trackId: 'V2' };
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const usage = (input: number, output: number): Step => ({ type: 'usage', input, output });

/** The import of the built-in element, held: `begun()` once a call waits in it, `open()` lets the call go on and finish. */
function heldImport() {
  const gate = hold();
  let begun = false;
  return { begun: () => begun, open: gate.open, runtime: { addCatalogue: async () => { begun = true; await gate.promise; return { asset: STAR, undo: async () => {} }; } } };
}
/** Presses Stop and gives the time in ms until the controller shows no running turn. The clock is a fake one, which waitFor moves by
 *  its interval at each check, so a busy machine cannot make the time longer. `before` sets a timer of the test on the same clock. */
async function stopTime(controller: ChatController, before?: () => void) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  try {
    const from = performance.now();
    before?.();
    controller.stop();
    await vi.waitFor(() => expect(controller.getState().running).toBe(false), { ...WAIT, interval: 10 });
    return performance.now() - from;
  } finally { vi.useRealTimers(); }
}
/** A turn that reads the timeline and then hangs in addMedia; `rest` are the replies of the next turns. */
async function hanging(rest: (c: ChatController) => ConstructorParameters<typeof ScriptedProvider>[0] = () => []) {
  const held = heldImport();
  const p = await chat(c => new ScriptedProvider([[...toolCall('c1', 'context', {}), ...toolCall('m1', 'addMedia', ADD), stop('tool_calls')], ...rest(c)]), { runtime: held.runtime });
  p.controller.send('Add a star.');
  await vi.waitFor(() => expect(held.begun()).toBe(true), WAIT);
  return { ...p, held };
}

describe('Stop ends the turn within 1 s (ticket row 17)', () => {
  it('S1: the provider\'s stream ignores the abort signal', async () => {
    const gate = hold();
    const p = await chat((): ChatProvider => ({ async *stream(): AsyncIterable<ChatEvent> { yield { type: 'text', text: 'Working.' }; await gate.promise; } }));
    p.controller.send('Start.');
    await vi.waitFor(() => expect(p.controller.getState().turns[0]?.streaming).toBe('Working.'), WAIT);
    expect(await stopTime(p.controller)).toBeLessThanOrEqual(1000);
    expect(p.controller.getState().turns[0].stop).toBe('stopped');
  });

  it('S2: a tool call hangs: its row stays and says that it may have run, on the screen and in the store', async () => {
    const p = await hanging();
    expect(await stopTime(p.controller)).toBeLessThanOrEqual(1000);
    const { conversationId, turns: [turn] } = p.controller.getState();
    expect(turn.stop).toBe('stopped');
    expect(turn.rows.at(-1)).toEqual({ kind: 'event', text: 'Response stopped by user' });
    expect(turn.rows.at(-2)).toMatchObject({ kind: 'tool', tool: 'addMedia', status: 'failed' });
    // The panel shows a failed call's code before its text.
    expect(turn.calls.m1.result).toMatchObject({ success: false, code: 'STOPPED_BY_USER', operationMayHaveRun: true });
    expect((await stored(p.db, conversationId!))?.turns[0].stop).toBe('stopped');
  });

  it('S3: a call that ends within the grace keeps its result, its row and its edit', async () => {
    const p = await hanging();
    expect(await stopTime(p.controller, () => setTimeout(p.held.open, 100))).toBeLessThanOrEqual(1000);
    const [turn] = p.controller.getState().turns;
    expect(turn.stop).toBe('stopped');
    expect(turn.calls.m1.result?.success).toBe(true);
    expect(turn.rows.at(-2)).toMatchObject({ kind: 'tool', tool: 'addMedia', status: 'done' });
    expect(p.editor.doc.items).toHaveLength(2);
  });

  it('S8: a message that waits at Stop is not delivered by the call that ends in the grace: it becomes not-sent', async () => {
    const p = await hanging();
    expect(p.controller.send('Make it red.')).toBe(true);
    await stopTime(p.controller, () => setTimeout(p.held.open, 100));
    const state = p.controller.getState();
    expect(state.turns[0].calls.m1.result?.success).toBe(true);
    expect(state.turns[0].rows.some(row => row.kind === 'user')).toBe(false);
    expect(state.notSent.map(n => n.text)).toEqual(['Make it red.']);
  });

  it('S10: with no Stop, a call that takes longer than the grace is waited for', async () => {
    const p = await hanging(() => [[say('Added.'), stop('end')]]);
    await pause(700);
    expect(p.controller.getState().running).toBe(true);
    p.held.open();
    await done(p.controller, 1);
    expect(p.controller.getState().turns[0].calls.m1.result?.success).toBe(true);
  });
});

describe('a Stop during the last allowed call, with one more call in the reply (ticket rows 9 and 32)', () => {
  /** A turn with a limit of 1 and a reply of two calls. The first call ends shortly after `during`, with its result. */
  async function limited(during: (abort: AbortController) => void) {
    const abort = new AbortController(), execute = vi.fn(async () => { during(abort); await pause(20); return { success: true }; });
    const result = await runTurn({
      model: { connection: PROVIDERS.connections[0], model: 'scripted' }, provider: new ScriptedProvider([[...toolCall('c1', 'context', {}), ...toolCall('c2', 'context', {}), stop('tool_calls')]]),
      executor: { execute }, tools: CHAT_TOOLS, conversationId: 'c', turnId: 't', messages: [{ role: 'user', text: 'Read it.' }], signal: abort.signal, cap: 1,
    });
    expect(execute).toHaveBeenCalledTimes(1);
    return result;
  }
  const read = expect.objectContaining({ kind: 'tool', tool: 'context', status: 'done' });

  it('S14: the turn ends `stopped`, not `cap`, and its row says that the user stopped it', async () => {
    const turn = await limited(abort => abort.abort());
    expect(turn.stop).toBe('stopped');
    expect(turn.rows).toEqual([read, { kind: 'event', text: 'Response stopped by user' }]);
  });

  it('S15 (a pin): with no Stop the same turn ends `cap`', async () => {
    const turn = await limited(() => {});
    expect(turn.stop).toBe('cap');
    expect(turn.rows).toEqual([read, { kind: 'event', text: 'Stopped after 1 tool call' }]);
  });
});

describe('the turn\'s token usage is still recorded (ticket row 17)', () => {
  it('S12: a turn stopped in its second request is stored with that request\'s usage', async () => {
    const p = await chat(c => new ScriptedProvider([
      [...toolCall('c1', 'context', {}), usage(100, 5), stop('tool_calls')],
      [say('Partly'), usage(200, 7), () => { c.stop(); }, say(' more')],
    ]));
    p.controller.send('What is here?');
    await done(p.controller, 1);
    expect((await stored(p.db, p.controller.getState().conversationId!))?.turns[0]).toMatchObject({ stop: 'stopped', usage: { input: 200, output: 7 } });
  });

  it('S13: a second usage event of one request replaces the first, in the meter and in the store', async () => {
    const p = await chat(() => new ScriptedProvider([[say('One.'), usage(100, 0), usage(100, 20), stop('end')]]));
    p.controller.send('One?');
    await done(p.controller, 1);
    const { conversationId, meter } = p.controller.getState();
    expect(meter?.used).toBe(120);
    expect((await stored(p.db, conversationId!))?.turns[0].usage).toEqual({ input: 100, output: 20 });
  });
});

describe('a call left behind by a Stop never changes the timeline (ticket row 17)', () => {
  it('S4: it goes on while no turn runs: the document does not change', async () => {
    const p = await hanging();
    expect(await stopTime(p.controller)).toBeLessThanOrEqual(1000);
    const doc = p.editor.doc;
    p.held.open();
    await pause(50);
    expect(p.editor.doc).toBe(doc);
    expect(p.editor.bus.undoStack).toHaveLength(0);
  });

  it('S5: it goes on in the middle of the next turn: it changes nothing, and that turn\'s own edit works after a new read', async () => {
    const p = await hanging(() => [[...toolCall('c2', 'context', {}), stop('tool_calls')], [say('Deleted.'), stop('end')]]);
    // The next turn's second reply waits until the left-behind call has gone on to its end, then asks for the turn's own edit.
    const scripted = p.provider.stream.bind(p.provider);
    let requests = 0, between: string[] = [];
    vi.spyOn(p.provider, 'stream').mockImplementation(async function* (request, signal) {
      // After the Stop the loop starts one more request with its signal aborted (K-L11); like fetch, this sends nothing for it.
      signal?.throwIfAborted();
      if (++requests !== 2) { yield* scripted(request, signal); return; }
      p.held.open();
      await pause(50);
      between = p.editor.doc.items.map(i => i.id);
      yield { type: 'toolStart', id: 'd1', name: 'deleteItems' };
      yield { type: 'toolEnd', id: 'd1', input: { itemIds: ['v1'] } };
      yield { type: 'stop', reason: 'tool_calls' };
    });
    expect(await stopTime(p.controller)).toBeLessThanOrEqual(1000);
    p.controller.send('Delete the clip.');
    await done(p.controller, 2);
    expect(between).toEqual(['v1']);
    const turn = p.controller.getState().turns[1];
    expect(turn.stop).toBe('done');
    expect(turn.calls.d1.result?.success).toBe(true);
    expect(p.editor.doc.items).toEqual([]);
    expect(p.editor.bus.undoStack.map(e => e.label)).toEqual(['Delete items']);
  });
});

describe('a tool call that timed out, and a Stop of its turn (ticket rows 17 and 24)', () => {
  afterEach(() => { vi.useRealTimers(); });
  /** Waits in real time; a fake clock stands still meanwhile, which vi.waitFor would move. */
  async function until(ok: () => boolean) {
    for (const end = Date.now() + WAIT.timeout; !ok();) { expect(Date.now()).toBeLessThan(end); await new Promise<void>(resolve => setImmediate(resolve)); }
  }
  /** A turn whose addMedia hangs until its time limit of 55,000 ms. Its Stop comes `early` ms before the limit, or with 0 in the reply after
   *  the time-out. The clock is a fake one that only this function and the test move. `gates` hold the imports of this turn and the next. */
  async function timedOut(early: number) {
    const gates = [hold(), hold()], add = (n: number): Step[] => [...toolCall(`c${n}`, 'context', {}), ...toolCall(`m${n}`, 'addMedia', ADD), stop('tool_calls')];
    let begun = 0;
    const p = await chat(c => new ScriptedProvider([add(1), [say('It hangs.'), () => { c.stop(); }, stop('end')], add(2), [say('Added.'), stop('end')]]),
      { runtime: { addCatalogue: async () => { await gates[begun++].promise; return { asset: STAR, undo: async () => {} }; } } });
    const ended = () => until(() => !p.controller.getState().running);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    p.controller.send('Add a star.');
    await until(() => begun === 1);
    await vi.advanceTimersByTimeAsync(55_000 - early);
    if (early) { p.controller.stop(); await vi.advanceTimersByTimeAsync(early); }
    await ended();
    const [turn] = p.controller.getState().turns;
    expect(turn.stop).toBe('stopped');
    expect(turn.calls.m1.result?.code).toBe('TOOL_TIMEOUT');
    return { ...p, gates, ended, begun: () => begun };
  }

  it('S16: a call of the next turn that starts within 500 ms of the Stop and ends after them succeeds, and its edit is there', async () => {
    const p = await timedOut(0);
    p.controller.send('Add it again.');
    await until(() => p.begun() === 2);
    await vi.advanceTimersByTimeAsync(500);
    p.gates[1].open();
    await p.ended();
    expect(p.controller.getState().turns[1].calls.m2.result).toMatchObject({ success: true });
    expect(p.editor.doc.items).toHaveLength(2);
  });

  it.each<[string, string, number]>([['S17', 'after the time-out', 0], ['S18', 'before the time-out, which falls inside the grace', 200]])('%s: a Stop %s: once the turn has ended, the timed-out call goes on to its end and changes nothing', async (_id, _when, early) => {
    const p = await timedOut(early), { doc } = p.editor;
    vi.useRealTimers();
    p.gates[0].open();
    await pause(50);
    expect(p.editor.doc).toBe(doc);
    expect(p.editor.bus.undoStack).toHaveLength(0);
  });
});

describe('the executor that a Stop cuts off (chat/stop.ts)', () => {
  const editorOf = () => createEditor(build({ tracks: [mkTrack('V1', 'video'), mkTrack('V2', 'video')], items: [video('v1', 'V1', 0, 4000)] }));
  const call = (id: string, toolName: string, input: Record<string, unknown>): Call => ({ type: 'call', callId: id, executionKey: `chat:t:${id}`, toolName, input, session: 'chat:c' });

  it('S6: a write that keeps its runtime and only goes through asAgent, as a mask job\'s, is refused', async () => {
    const editor = editorOf(), gate = hold(), inner = createChatExecutor({ current: () => editor.runtime, storage: memoryStorage() });
    let late: Promise<unknown> | undefined;
    const job = async () => { await gate.promise; return inner.watcher.asAgent(() => editor.call('deleteItems', { itemIds: ['v1'] })); };
    const front = stoppable({ current: () => editor.runtime, storage: memoryStorage() }, { watcher: inner.watcher, execute: () => late = job() });
    const abort = new AbortController(), result = front.execute(call('m1', 'removeBackground', {}), abort.signal);
    abort.abort();
    expect(await Promise.race([result, pause(1000)])).toMatchObject({ success: false, operationMayHaveRun: true });
    gate.open();
    await expect(late).rejects.toThrow();
    expect(editor.doc.items.map(i => i.id)).toEqual(['v1']);
  });

  it('S7: the watcher moves to the new executor: the old one stops, the new one runs until the panel closes', async () => {
    const started = vi.spyOn(Watcher.prototype, 'start'), stopped = vi.spyOn(Watcher.prototype, 'stop');
    const p = await hanging();
    expect(await stopTime(p.controller)).toBeLessThanOrEqual(1000);
    expect(new Set(started.mock.contexts).size).toBe(2);
    const [first, second] = started.mock.contexts;
    expect(stopped.mock.contexts).toEqual([first]);
    p.controller.unmount();
    expect(stopped.mock.contexts.at(-1)).toBe(second);
  });

  it('S9: when the left-behind call ends, its ledger does not write over the new executor\'s entries', async () => {
    const editor = editorOf(), storage = memoryStorage(), gate = hold();
    editor.runtime.addCatalogue = async () => { await gate.promise; return async () => {}; };
    const front = stoppable({ current: () => editor.runtime, storage, ui: () => ({ selection: [], playheadMs: 0 }) }), abort = new AbortController();
    await front.execute(call('c1', 'context', {}), abort.signal);
    const result = front.execute(call('m1', 'addMedia', ADD), abort.signal);
    abort.abort();
    expect(await Promise.race([result, pause(1000)])).toMatchObject({ success: false, operationMayHaveRun: true });
    const next = new AbortController();
    await front.execute(call('c2', 'context', {}), next.signal);
    expect((await front.execute(call('d1', 'deleteItems', { itemIds: ['v1'] }), next.signal)).success).toBe(true);
    gate.open();
    await pause(50);
    const keys = (JSON.parse(storage.getItem(`chat:${LEDGER_KEY}`)!) as { key: string }[]).map(e => e.key);
    expect(keys).toContain('chat:t:d1');
  });

  it('S11: an export that still loads its parts when the Stop cuts it off never starts', async () => {
    // exportProject does not write through asAgent: only the lost runtime stops it (agent/executor.ts, export).
    const editor = editorOf(), gate = hold(), trackExport = vi.fn(() => { throw new Error('An export started.'); });
    let loading = false;
    vi.doMock('../apps/web/src/editor/export-job', async () => { loading = true; await gate.promise; return { storageEstimate: () => 0, trackExport }; });
    // The app imports the database and the export job together, and only the first import waits until the mock is there. This one waits for it before the call.
    await import('../apps/web/src/store/database');
    const front = stoppable({ current: () => editor.runtime, storage: memoryStorage() }), abort = new AbortController();
    const result = front.execute(call('e1', 'exportProject', {}), abort.signal);
    await vi.waitFor(() => expect(loading).toBe(true), WAIT);
    abort.abort();
    expect(await Promise.race([result, pause(1000)])).toMatchObject({ success: false, operationMayHaveRun: true });
    gate.open();
    await pause(50);
    expect(trackExport).not.toHaveBeenCalled();
  });
});
