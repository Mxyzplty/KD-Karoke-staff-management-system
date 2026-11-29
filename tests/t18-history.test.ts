// SPDX-License-Identifier: AGPL-3.0-only
// T18 (U8): the agent label on history (tickets l.50, l.293; documented improvement): the journal's agent source value
// (JOURNAL_AGENT_SOURCE, timeline/journal.ts), the Undo / Redo tooltip text (historyTitle, editor/commands.ts) fed by the
// history seam installRuntime sets (the top of the bus undo / redo stack), and the read-only agent tools that add no undo
// entry and no journal record, while editMotionGraphicCode adds one agent entry. The UI half is tests/ui/t18-history.spec.ts.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_EDIT_TAG, dispatch, history, historyTitle } from '../apps/web/src/editor/commands';
import { Executor } from '../apps/web/src/agent/executor';
import type { Call } from '../apps/web/src/agent/executor';
import { group } from '../apps/web/src/agent/tools/reads';
import type { ToolContext } from '../apps/web/src/agent/tools/types';
import { loadCompiler } from '../apps/web/src/mg/tools';
import { createEditor } from '../apps/web/src/timeline/harness';
import { EditJournal, JOURNAL_AGENT_SOURCE } from '../apps/web/src/timeline/journal';
import type { JournalRecord } from '../apps/web/src/timeline/journal';
import * as runtimeModule from '../apps/web/src/timeline/runtime';
import { installRuntime } from '../apps/web/src/timeline/runtime';
import type { Runtime } from '../apps/web/src/timeline/runtime';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { assets, build, fixture, links, mkItem, mkTrack, resetIds, useIds } from './t03-fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const fakeStorage = () => { const data = new Map<string, string>(); return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };
let seq = 0;
const call = (toolName: string, input: Record<string, unknown> = {}): Call => ({ type: 'call', callId: `h${++seq}`, executionKey: `mcp:conn:h${seq}`, toolName, input, session: 's1' });
const SHAPE = { shape: 'rectangle', bounds: { x: 0, y: 0, width: 100, height: 100 }, duration: 2, trackId: 'O1', timelineStart: 0 };

describe('t18 journal: the agent source value (JOURNAL_AGENT_SOURCE)', () => {
  const timers = { set: () => 1, clear: () => {}, now: () => 0 };
  it('is "agent"; agent inputs are recorded with it, user inputs (and Undo / Redo) keep "user"', () => {
    expect(JOURNAL_AGENT_SOURCE).toBe('agent');
    const j = new EditJournal('p1', async () => {}, 'sess', timers);
    j.record({ source: 'agent', label: 'Add items', items_before: 0, items_after: 1 });
    j.record({ source: 'user', label: 'Split items', items_before: 1, items_after: 2 });
    j.record({ source: 'user', label: 'Undo', items_before: 2, items_after: 1 });
    expect(j.queue.map(r => [r.label, r.source])).toEqual([['Add items', JOURNAL_AGENT_SOURCE], ['Split items', 'user'], ['Undo', 'user']]);
  });
  it('a runtime edit records its bus source: agent tool calls "agent", user intents "user"', () => {
    const e = createEditor(build({ tracks: [mkTrack('V1', 'video'), mkTrack('O1', 'overlay')], items: [mkItem('v1', 'V1', 0, 4000, { trim: { from: 0, to: 4000 } })] }));
    expect(e.call('addShape', SHAPE)).toMatchObject({ success: true });
    expect(e.intent({ type: 'splitItems', itemIds: ['v1'], atMs: 2000 })).toMatchObject({ ok: true });
    expect(e.journal.map(r => [r.label, r.source])).toEqual([['Add items', 'agent'], ['Split items', 'user']]);
    expect(e.bus.undoStack.map(h => h.source)).toEqual(['agent', 'user']);
  });
});

describe('t18 historyTitle: the Undo / Redo tooltip text', () => {
  const seam = { ...history };
  afterEach(() => { Object.assign(history, seam); });
  it('no step → undefined; a user step → "Undo <label>"; an agent step adds " (agent edit)"', () => {
    expect(AGENT_EDIT_TAG).toBe('agent edit');
    history.next = () => undefined;
    expect(historyTitle('undo')).toBeUndefined(); expect(historyTitle('redo')).toBeUndefined();
    history.next = kind => kind === 'undo' ? { label: 'Add media', source: 'agent' } : { label: 'Split items', source: 'user' };
    expect(historyTitle('undo')).toBe('Undo Add media (agent edit)');
    expect(historyTitle('redo')).toBe('Redo Split items');
  });
  it('the default seam (no project open) has no step', () => {
    expect(seam.next('undo')).toBeUndefined(); expect(seam.next('redo')).toBeUndefined();
  });
});

describe('t18 installRuntime: history.next is the top of the bus stacks, restored on uninstall', () => {
  const listeners = () => ({ addEventListener: () => {}, removeEventListener: () => {} });
  beforeEach(() => { vi.stubGlobal('document', { ...listeners(), visibilityState: 'visible' }); vi.stubGlobal('window', listeners()); });
  afterEach(() => { vi.unstubAllGlobals(); });
  function install(doc: ProjectDocument) {
    const session = { document: doc, update(d: ProjectDocument) { this.document = d; }, subscribe: () => () => {} };
    const putRow = vi.fn(async () => {});
    const store = { row: async () => undefined, putRow, library: async () => ({ assets: [], links: [] }) };
    const uninstall = installRuntime(session as Any, store as Any, 'p1');
    return { uninstall, runtime: runtimeModule.activeRuntime as Runtime, putRow };
  }
  it('an agent edit, then a user edit, then undo / redo: the tooltip follows the stacks and keeps the agent tag', async () => {
    const before = history.next;
    const { uninstall, runtime, putRow } = install(build({ tracks: [mkTrack('V1', 'video'), mkTrack('O1', 'overlay')], items: [mkItem('v1', 'V1', 0, 4000, { trim: { from: 0, to: 4000 } })] }));
    try {
      expect(historyTitle('undo')).toBeUndefined();
      expect(runtime.call('addShape', SHAPE)).toMatchObject({ success: true });
      expect(historyTitle('undo')).toBe('Undo Add items (agent edit)'); expect(historyTitle('redo')).toBeUndefined();
      expect(dispatch({ type: 'splitItems', itemIds: ['v1'], atMs: 2000 })).toMatchObject({ ok: true });
      expect(historyTitle('undo')).toBe('Undo Split items');
      expect(dispatch({ type: 'undo' })).toEqual({ ok: true });
      expect(historyTitle('undo')).toBe('Undo Add items (agent edit)'); expect(historyTitle('redo')).toBe('Redo Split items');
      expect(dispatch({ type: 'undo' })).toEqual({ ok: true });
      expect(historyTitle('undo')).toBeUndefined(); expect(historyTitle('redo')).toBe('Redo Add items (agent edit)');
      expect(dispatch({ type: 'redo' })).toEqual({ ok: true }); // a redone agent entry keeps its tag
      expect(historyTitle('undo')).toBe('Undo Add items (agent edit)');
    } finally { uninstall(); }
    expect(history.next).toBe(before); expect(historyTitle('undo')).toBeUndefined();
    // The journal rows written on uninstall carry the sources: the agent edit 'agent', the rest (Undo / Redo too) 'user'.
    await vi.waitFor(() => expect(putRow.mock.calls.some(c => String((c as Any[])[1]?.id).startsWith('journal:'))).toBe(true));
    const rows = putRow.mock.calls.map(c => (c as Any[])[1]).filter(r => String(r.id).startsWith('journal:')) as JournalRecord[];
    expect(rows.map(r => [r.label, r.source])).toEqual([['Add items', JOURNAL_AGENT_SOURCE], ['Split items', 'user'], ['Undo', 'user'], ['Undo', 'user'], ['Redo', 'user']]);
  });
});

describe('t18 read-only agent tools add no undo entry and no journal record', () => {
  beforeAll(loadCompiler);
  beforeEach(() => useIds());
  afterEach(() => resetIds());
  const CODE = `export const Card = () => <AbsoluteFill style={{ backgroundColor: '#112233' }}><div style={{ color: '#fff' }}>Hello</div></AbsoluteFill>;`;
  const mgDoc = () => build({ tracks: [mkTrack('V1', 'video'), mkTrack('O1', 'overlay')], items: [mkItem('v1', 'V1', 0, 4000, { trim: { from: 0, to: 4000 } }),
    mkItem('mg1', 'O1', 0, 5000, { type: 'motionGraphic', trim: { from: 0, to: 5000 }, sourceDuration: 5000, details: { name: 'Motion graphic', code: CODE }, metadata: { summary: 'A card.' } })] });
  const editor = () => createEditor(mgDoc(), { assets: assets(), links: links() });
  const ctxOf = (runtime: Runtime): ToolContext => ({ session: 's1', runtime: () => runtime, asAgent: (fn: () => unknown) => fn(), markRead: () => {},
    analysis: async () => ({ store: { row: async () => undefined, media: async () => undefined } as Any, service: {} as Any }),
    dryRun: vi.fn(async () => undefined), ui: () => ({ selection: [], playheadMs: 0 }) } as Any);

  it('listEffects, getEffectDetails, captureFrame, setStatus through the executor: nothing on the stacks, nothing journaled', async () => {
    const e = editor(), before = JSON.stringify(e.doc);
    const ex = new Executor({ storage: fakeStorage(), current: () => e.runtime, ui: () => ({ selection: [], playheadMs: 0 }) });
    for (const [tool, input] of [['listEffects', { itemType: 'video' }], ['getEffectDetails', { effectNames: ['grayscale'] }], ['captureFrame', { timestamps: [0.5] }], ['setStatus', { label: 'Looking' }]] as const) {
      await ex.execute(call(tool, input as Record<string, unknown>)); // captureFrame may fail without a renderer: still no history
      expect(e.bus.undoStack, tool).toHaveLength(0); expect(e.bus.redoStack, tool).toHaveLength(0); expect(e.journal, tool).toHaveLength(0);
    }
    expect(JSON.stringify(e.doc)).toBe(before);
  });
  it('getMotionGraphicCode adds nothing; editMotionGraphicCode adds one "agent" entry and one "agent" journal record', async () => {
    const e = editor(), ctx = ctxOf(e.runtime);
    expect(await group.handlers.getMotionGraphicCode({ itemId: 'mg1' }, ctx)).toMatchObject({ success: true });
    expect(e.bus.undoStack).toHaveLength(0); expect(e.journal).toHaveLength(0);
    expect(await group.handlers.editMotionGraphicCode({ itemId: 'mg1', old_string: 'Hello', new_string: 'Hi' }, ctx)).toMatchObject({ success: true });
    expect(e.bus.undoStack.map(h => h.source)).toEqual(['agent']);
    expect(e.journal.map(r => r.source)).toEqual(['agent']);
  });
});
