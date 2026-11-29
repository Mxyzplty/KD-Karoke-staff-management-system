// SPDX-License-Identifier: AGPL-3.0-only
// T18 dispatch and platform, tab side: the tool groups routed through agent/tools/index.ts, the project check (`noProject`
// vs NO_PROJECT), read-only per call (READ_ONLY, readOnlyCall), the ledger on mutating group calls, the timeline gate, a
// thrown handler, the restore guard, the chat path's PROJECT_CHANGED guard, the pinned ctx.runtime() and the chat-only MG pair.
// Oracles: agent tool results §1 A0.1 (Cutframe adds a code to every failure), A0.2 items 1 (ledger codes and texts; the
// read-only set skips it), 2 (project guard: PROJECT_CHANGED, operationMayHaveRun after a switch; thrown → code or
// PROJECT_UNAVAILABLE), 3 (the gated-tools table: every tool outside it is not gated); results §2 setStatus (our shape) and
// editMotionGraphic (`view` is the default action); contracts §2 (searchUserLibrary "works without an open project"; the
// project tools act on "the current project"), §3a items 3–4 (per-call read-only; R and M of the server tools), §4 (the
// chat-only getMotionGraphicCode / editMotionGraphicCode ↔ editMotionGraphic view / patchCode); tickets T18 ("read-only
// is decided per call", "per-tab execution ledger"); T17 notes, review round 1 note 5 (owner T18: an edit must not reach a
// session a restore is throwing away). Fakes as in t18a-executor: a minimal runtime `{bus:{doc, subscribe}, call, projectId}`.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Executor, PROJECT_CHANGED } from '../apps/web/src/agent/executor';
import type { Call } from '../apps/web/src/agent/executor';
import { CHAT_ONLY, NO_PROJECT, READ_ONLY, readOnlyCall, SERVED_TOOLS, TIMELINE_GATED } from '../apps/web/src/agent/protocol';
import { GROUP_HANDLERS, GROUP_NO_PROJECT } from '../apps/web/src/agent/tools/index';
import { agentStatus } from '../apps/web/src/agent/tools/reads';
import { restoring } from '../apps/web/src/agent/watch';
import { createEditor } from '../apps/web/src/timeline/harness';
import { listEffects } from '../apps/web/src/effects/queries';
import { loadCompiler } from '../apps/web/src/mg/tools';
import type { Runtime } from '../apps/web/src/timeline/runtime';
import { assets, fixture, links } from './t03-fixtures';

const LEDGER_KEY = 'cutframe:tool-execution-ledger:v1';
const COLLISION = { success: false, code: 'TOOL_EXECUTION_KEY_COLLISION', error: 'This tool execution key was already used for different input, so the operation was not run.' };
const GROUP_TOOLS = ['addAssetToProject', 'searchProjectAssets', 'searchUserLibrary', 'viewProjectAssets', 'addExternalToProject', 'importFromAllowedDir', 'listAllowedDir',
  'searchExternalMedia', 'viewReferenceFrame', 'viewReferenceVideo', 'captureFrame', 'getEffectDetails', 'listEffects', 'setStatus'];

const fakeStorage = () => { const data = new Map<string, string>(); return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };
let seq = 0;
const call = (toolName: string, input: Record<string, unknown> = {}, extra: Partial<Call> = {}): Call =>
  ({ type: 'call', callId: `c${++seq}`, executionKey: `mcp:conn:c${seq}`, toolName, input, ...extra });
const ledgerEntries = (s: ReturnType<typeof fakeStorage>) => JSON.parse(s.data.get(LEDGER_KEY) ?? '[]') as unknown[];

/** A minimal runtime (t18a-executor's fake) with a project id and a call recorder. */
function fakeRuntime(projectId = 'p1', handler: (tool: string, input: Record<string, unknown>) => any = () => ({ success: true })) {
  const calls: [string, Record<string, unknown>][] = [];
  const rt = {
    projectId, assets: new Map(),
    bus: { doc: fixture(), subscribe: () => () => {} },
    call: (tool: string, input: Record<string, unknown>) => { calls.push([tool, input]); return handler(tool, input); },
    calls,
  };
  return rt;
}
const asRuntime = (r: unknown) => r as Runtime;
function rig(opts: { runtime?: ReturnType<typeof fakeRuntime> | null; analysis?: () => Promise<any> } = {}) {
  const storage = fakeStorage();
  let current: Runtime | undefined = opts.runtime === null ? undefined : asRuntime(opts.runtime ?? fakeRuntime());
  const ex = new Executor({ storage, current: () => current, ui: () => ({ selection: [], playheadMs: 0 }), ...(opts.analysis ? { analysis: opts.analysis } : {}) });
  return { ex, storage, setCurrent: (r: unknown) => { current = r as Runtime | undefined; } };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-11-15T10:00:00.000Z')); });
afterEach(() => { vi.useRealTimers(); restoring.runtime = undefined; agentStatus.set(null); });

describe('t18 dispatch: tool groups through tools/index.ts', () => {
  it('every group tool and the chat-only pair have one handler in GROUP_HANDLERS', () => {
    for (const name of [...GROUP_TOOLS, ...CHAT_ONLY]) expect(GROUP_HANDLERS.has(name), name).toBe(true);
  });
  it('a served group tool is routed to its group\'s handler (listEffects = the T10a registry query)', async () => {
    const { ex } = rig();
    expect(await ex.execute(call('listEffects', { itemType: 'text' }))).toEqual({ ...listEffects('text') });
  });
  it('every group handler name is either served over MCP or chat-only (contracts §4)', () => {
    for (const name of GROUP_HANDLERS.keys()) expect([...GROUP_TOOLS, ...CHAT_ONLY], name).toContain(name);
    for (const name of SERVED_TOOLS) if (GROUP_HANDLERS.has(name)) expect(GROUP_TOOLS, name).toContain(name);
  });
});

describe('t18 dispatch: noProject vs NO_PROJECT', () => {
  it('the catalogue reads and setStatus answer with no project open', async () => {
    const { ex } = rig({ runtime: null });
    expect(await ex.execute(call('listEffects'))).toEqual({ ...listEffects(undefined) });
    expect(await ex.execute(call('getEffectDetails', {}))).toEqual({ success: false, code: 'MISSING_PARAM', error: 'Missing effect name', message: 'Pass effectNames (array of effect IDs) or effectName (single ID). Use listEffects() to discover available effects.' }); // results §4 rule 2; the code is ours (A0.1); T18 (C8 assertion-only edit): RC 8.1 C4 D23 adds the message
    expect(await ex.execute(call('setStatus', { label: 'Planning' }))).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Planning', detail: null, done: false } } }); // T18 (C8 assertion-only edit): RC 10.4 C3: Xapp's setStatus result shape
  });
  it('searchUserLibrary works without an open project (contracts §2: noProject)', () => {
    expect(GROUP_NO_PROJECT.has('searchUserLibrary')).toBe(true);
  });
  // T18 (C8 assertion-only edit): RC 10.3 (U4 C7): importFromAllowedDir is in noProject; with no project its handler answers no_project.
  it('importFromAllowedDir is in noProject and answers no_project itself (RC 10.3 B2)', async () => {
    expect(GROUP_NO_PROJECT.has('importFromAllowedDir')).toBe(true);
    const { ex } = rig({ runtime: null });
    expect(await ex.execute(call('importFromAllowedDir', { paths: ['Footage/a.mp4'] }))).toEqual({ success: false, error: 'no_project', code: 'no_project', message: 'No project is open. Open a project in the editor first.' });
  });
  it('the tools that act on the open project are not in noProject and answer NO_PROJECT without one', async () => {
    const PROJECT = ['addAssetToProject', 'viewProjectAssets', 'searchProjectAssets', 'addExternalToProject', 'captureFrame', 'getMotionGraphicCode', 'editMotionGraphicCode']; // T18 (C8 assertion-only edit): RC 10.3: importFromAllowedDir moved out
    const { ex } = rig({ runtime: null });
    for (const name of PROJECT) {
      expect(GROUP_NO_PROJECT.has(name), name).toBe(false);
      expect(await ex.execute(call(name, {})), name).toEqual(NO_PROJECT);
    }
  });
  it('NO_PROJECT is the A0.2 PROJECT_UNAVAILABLE refusal', () => {
    expect(NO_PROJECT).toEqual({ success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' });
  });
});

describe('t18 dispatch: read-only per call', () => {
  it('READ_ONLY holds A0.2 item 1\'s set and the R server tools of contracts §3a item 4, and none of its M tools', () => {
    const R = ['viewItemDetails', 'context', 'fonts', 'listEffects', 'getEffectDetails', 'captureFrame', 'viewMaskFrame', 'listAllowedDir', 'listCaptionTemplates', 'getMotionGraphicCode', 'searchStockMedia',
      'getHelpSection', 'searchHelpDocs', 'viewProjectAssets', 'searchProjectAssets', 'searchUserLibrary', 'viewReferenceVideo', 'viewReferenceFrame', 'searchExternalMedia', 'browsePresets', 'previewSmartMask'];
    for (const name of R) expect(READ_ONLY.has(name), name).toBe(true);
    for (const name of ['addAssetToProject', 'setStatus', 'workspace', 'importFromAllowedDir', 'addExternalToProject', 'editMotionGraphicCode', 'editMotionGraphic'])
      expect(READ_ONLY.has(name), name).toBe(false);
  });
  it('readOnlyCall: editMotionGraphic is read-only for view and for no action (view is the default), not for patchCode / updateCode', () => {
    expect(readOnlyCall('editMotionGraphic', { itemId: 'm1' })).toBe(true);
    expect(readOnlyCall('editMotionGraphic', { itemId: 'm1', action: 'view' })).toBe(true);
    expect(readOnlyCall('editMotionGraphic', { itemId: 'm1', action: 'patchCode', patches: [] })).toBe(false);
    expect(readOnlyCall('editMotionGraphic', { itemId: 'm1', action: 'updateCode', code: '' })).toBe(false);
  });
  it('readOnlyCall: workspace ls / view / cat / grep are read-only, its writes are not (contracts §2 workspace heading)', () => {
    for (const command of ['ls', 'view', 'cat', 'grep']) expect(readOnlyCall('workspace', { command }), command).toBe(true);
    for (const command of ['write', 'edit', 'copy', 'delete']) expect(readOnlyCall('workspace', { command }), command).toBe(false);
    expect(readOnlyCall('workspace', {})).toBe(false);
  });
  it('readOnlyCall: READ_ONLY names are read-only for any input; a mutating name is not', () => {
    expect(readOnlyCall('listEffects', undefined)).toBe(true);
    expect(readOnlyCall('setStatus', { label: 'x' })).toBe(false);
    expect(readOnlyCall('moveItem', {})).toBe(false);
  });
  it('a read-only group call skips the ledger: no entry, and a reused key with other input does not collide', async () => {
    const { ex, storage } = rig();
    const a = await ex.execute(call('listEffects', {}, { executionKey: 'mcp:conn:same' }));
    const b = await ex.execute(call('listEffects', { itemType: 'video' }, { executionKey: 'mcp:conn:same' }));
    expect(a).toEqual({ ...listEffects(undefined) });
    expect(b).toEqual({ ...listEffects('video') });
    expect(ledgerEntries(storage)).toEqual([]);
  });
  it('editMotionGraphic view skips the ledger too (per-call read-only)', async () => {
    const { ex, storage } = rig({ runtime: null });
    await ex.execute(call('editMotionGraphic', { itemId: 'm1', action: 'view' }, { executionKey: 'mcp:conn:mg' }));
    expect(await ex.execute(call('editMotionGraphic', { itemId: 'm2' }, { executionKey: 'mcp:conn:mg' }))).toEqual(NO_PROJECT);
    expect(ledgerEntries(storage)).toEqual([]);
  });
});

describe('t18 dispatch: the ledger on mutating group calls (setStatus is M and needs no project)', () => {
  it('same key and input → the stored result, the status set once; other input → TOOL_EXECUTION_KEY_COLLISION', async () => {
    const { ex, storage } = rig({ runtime: null });
    const seen: unknown[] = [];
    const off = agentStatus.subscribe(() => seen.push(agentStatus.state));
    const first = await ex.execute(call('setStatus', { label: 'Cutting' }, { executionKey: 'mcp:conn:s1' }));
    const again = await ex.execute(call('setStatus', { label: 'Cutting' }, { executionKey: 'mcp:conn:s1' }));
    const clash = await ex.execute(call('setStatus', { label: 'Other' }, { executionKey: 'mcp:conn:s1' }));
    off();
    expect(first).toEqual({ success: true, ui: { event: 'STATUS', payload: { source: 'agent', label: 'Cutting', detail: null, done: false } } }); // T18 (C8 assertion-only edit): RC 10.4 C3: Xapp's setStatus result shape
    expect(again).toEqual(first);
    expect(clash).toEqual(COLLISION);
    expect(seen).toEqual([{ label: 'Cutting', done: false }]); // the handler ran once
    expect(agentStatus.state).toEqual({ label: 'Cutting', done: false });
    expect(ledgerEntries(storage).length).toBe(1);
  });
  it('a different tool on a used key collides too (A0.2 item 1)', async () => {
    const { ex } = rig();
    await ex.execute(call('setStatus', { label: 'x' }, { executionKey: 'mcp:conn:k' }));
    expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { executionKey: 'mcp:conn:k' }))).toEqual(COLLISION);
  });
});

describe('t18 dispatch: the timeline gate (A0.2 item 3)', () => {
  it('no group tool is in the gated table', () => {
    for (const name of [...GROUP_TOOLS, ...CHAT_ONLY]) expect(TIMELINE_GATED.has(name), name).toBe(false);
  });
  it('a group call in a session that never read the timeline runs (no STALE_READ_REFRESHED)', async () => {
    const rt = fakeRuntime();
    const { ex } = rig({ runtime: rt });
    expect(await ex.execute(call('setStatus', { label: 'x' }, { session: 'fresh' }))).toMatchObject({ success: true });
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }, { session: 'fresh' }))).toEqual({ success: true });
    // A gated tool in the same session still is refused, so the gate is live.
    expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 'fresh' }))).toMatchObject({ success: false, code: 'STALE_READ_REFRESHED' });
  });
});

describe('t18 dispatch: a thrown group handler (A0.1, A0.2 item 2)', () => {
  it('becomes {success:false, code:<its code>, error:<its message>, operationMayHaveRun:true}', async () => {
    const { ex } = rig({ analysis: () => Promise.reject(Object.assign(new Error('store gone'), { code: 'STORE_CLOSED' })) });
    expect(await ex.execute(call('captureFrame', {}))).toEqual({ success: false, code: 'STORE_CLOSED', error: 'store gone', operationMayHaveRun: true });
  });
  it('without a code it is PROJECT_UNAVAILABLE (Cutframe adds a code to every failure)', async () => {
    const { ex } = rig({ analysis: () => Promise.reject(new Error('boom')) });
    expect(await ex.execute(call('captureFrame', {}))).toEqual({ success: false, code: 'PROJECT_UNAVAILABLE', error: 'boom', operationMayHaveRun: true });
  });
});

describe('t18 dispatch: the restore guard (T17 review note 5)', () => {
  it('while a restore replaces the runtime, every project call sees no project; project-free tools still answer', async () => {
    const rt = fakeRuntime();
    const { ex } = rig({ runtime: rt });
    await ex.execute(call('context', {}, { session: 's' }));
    restoring.runtime = asRuntime(rt);
    expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toEqual(NO_PROJECT);
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }))).toEqual(NO_PROJECT);
    expect(await ex.execute(call('captureFrame', {}))).toEqual(NO_PROJECT);
    expect(await ex.execute(call('setStatus', { label: 'x' }))).toMatchObject({ success: true });
    expect(rt.calls).toEqual([]); // nothing reached the runtime being thrown away
    restoring.runtime = undefined;
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }))).toEqual({ success: true });
  });
  it('a restore that starts during an async group call stops it from using the runtime', async () => {
    const rt = fakeRuntime();
    const { ex } = rig({ runtime: rt, analysis: async () => { restoring.runtime = asRuntime(rt); return { store: {}, service: {} }; } });
    expect(await ex.execute(call('captureFrame', {}))).toEqual(NO_PROJECT);
  });
});

describe('t18 dispatch: the project guard on the chat path (A0.2 item 2)', () => {
  it('a call for another project is PROJECT_CHANGED and does not run', async () => {
    const rt = fakeRuntime('p1');
    const { ex } = rig({ runtime: rt });
    expect(PROJECT_CHANGED).toEqual({ success: false, code: 'PROJECT_CHANGED', error: 'The open project changed. Return to the intended project before editing.' });
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }, { projectId: 'p2' }))).toEqual(PROJECT_CHANGED);
    expect(await ex.execute(call('setStatus', { label: 'x' }, { projectId: 'p2' }))).toEqual(PROJECT_CHANGED);
    expect(rt.calls).toEqual([]);
  });
  it('no project open with a projectId is PROJECT_CHANGED', async () => {
    const { ex } = rig({ runtime: null });
    expect(await ex.execute(call('listEffects', {}, { projectId: 'p1' }))).toEqual(PROJECT_CHANGED);
  });
  it('a call for the open project runs', async () => {
    const rt = fakeRuntime('p1');
    const { ex } = rig({ runtime: rt });
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }, { projectId: 'p1' }))).toEqual({ success: true });
  });
  it('a switch during the call → PROJECT_CHANGED with operationMayHaveRun:true', async () => {
    const rt = fakeRuntime('p1'), other = fakeRuntime('p2');
    let setCurrent: (r: unknown) => void = () => {};
    const r = rig({ runtime: rt, analysis: async () => { setCurrent(other); return { store: {}, service: {} }; } });
    setCurrent = r.setCurrent;
    expect(await r.ex.execute(call('captureFrame', {}, { projectId: 'p1' }))).toEqual({ ...PROJECT_CHANGED, operationMayHaveRun: true });
  });
  it('MCP calls carry no projectId: no guard', async () => {
    const rt = fakeRuntime('p1');
    const { ex } = rig({ runtime: rt });
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }))).toEqual({ success: true });
  });
});

describe('t18 dispatch: ctx.runtime() is pinned to the call', () => {
  it('another project opened during an async group call: the handler sees no project and writes nothing to either', async () => {
    const rt = fakeRuntime('p1'), other = fakeRuntime('p2');
    let setCurrent: (r: unknown) => void = () => {};
    const r = rig({ runtime: rt, analysis: async () => { setCurrent(other); return { store: {}, service: {} }; } });
    setCurrent = r.setCurrent;
    expect(await r.ex.execute(call('captureFrame', {}))).toEqual(NO_PROJECT);
    expect([rt.calls, other.calls]).toEqual([[], []]);
  });
});

describe('t18 dispatch: the chat-only motion-graphic pair (contracts §4, §3b item 5)', () => {
  it('getMotionGraphicCode is editMotionGraphic view on the open runtime', async () => {
    const rt = fakeRuntime('p1', () => ({ success: true, message: 'Motion graphic code retrieved', data: { agentId: 'm1', code: 'x' } }));
    const { ex } = rig({ runtime: rt });
    expect(await ex.execute(call('getMotionGraphicCode', { itemId: 'm1' }))).toEqual({ success: true, message: 'Motion graphic code retrieved', data: { agentId: 'm1', code: 'x' } });
    expect(rt.calls).toEqual([['editMotionGraphic', { itemId: 'm1', action: 'view' }]]);
  });
  it('getMotionGraphicCode is read-only (A0.2 item 1), editMotionGraphicCode is not', () => {
    expect(readOnlyCall('getMotionGraphicCode', { itemId: 'm1' })).toBe(true);
    expect(readOnlyCall('editMotionGraphicCode', { itemId: 'm1', old_string: 'a', new_string: 'b' })).toBe(false);
  });
  it('neither is served over MCP', () => {
    for (const name of CHAT_ONLY) expect(SERVED_TOOLS as readonly string[], name).not.toContain(name);
  });
});

// Review r1 F2 (lane G ruling, 15 Nov): a read stamps its place in the gate order when it captures the document; a user change
// while its stored rows still load keeps the read stale, so the next write is refused (results §1 A0.2 item 3; RC 8.1 H6 text).
// Real T03 runtime with assets (as t19-c5); every store.row waits on one deferred that the test releases.
describe('r1 F2: a user change during a read\'s load makes the next write stale', () => {
  const modifiedAt = (iso: string) => `Operation not applied — the user modified state at ${iso} after your last read. Current 'timeline' state attached below; the scope is now marked fresh, so retry your operation with the new info.`;
  function held() {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const row = vi.fn(async () => { await gate; return undefined; });
    const deps = { store: { row, putRow: async () => {}, media: {} }, service: { rhythm: async () => { throw new Error('unused'); } } };
    const editor = createEditor(fixture(), { assets: assets(), links: links() });
    const ex = new Executor({ storage: fakeStorage(), current: () => editor.runtime, ui: () => ({ selection: [], playheadMs: 0 }), analysis: (async () => deps) as never });
    return { editor, ex, row, release };
  }
  const READS: [string, Record<string, unknown>][] = [['context', {}], ['viewItemDetails', { itemId: 'v1', include: 'transcript' }]];
  for (const [tool, input] of READS) {
    it(`${tool}: the user adds a marker while the rows load → the next moveItem is STALE_READ_REFRESHED with modifiedAt(change); the retry passes`, async () => {
      const { editor, ex, row, release } = held();
      const read = ex.execute(call(tool, input, { session: 's' }));
      await vi.waitFor(() => expect(row).toHaveBeenCalled()); // the document is captured; the row read is held
      vi.setSystemTime(new Date('2026-11-15T10:00:04.500Z'));
      expect(editor.intent({ type: 'addMarker', timeMs: 500 })).toEqual({ ok: true });
      release();
      expect(await read).toMatchObject({ success: true });
      expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toMatchObject({ success: false, code: 'STALE_READ_REFRESHED', scope: 'timeline', message: modifiedAt('2026-11-15T10:00:04.500Z') });
      expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toMatchObject({ success: true });
    });
    it(`${tool} control: no user change while the rows load → the next moveItem passes`, async () => {
      const { ex, row, release } = held();
      const read = ex.execute(call(tool, input, { session: 's' }));
      await vi.waitFor(() => expect(row).toHaveBeenCalled());
      release();
      expect(await read).toMatchObject({ success: true });
      expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toMatchObject({ success: true });
    });
  }

  // A write held in flight: addMotionGraphic waits on the injected sandbox dry run (ExecutorOptions.dryRun, executor.ts:131;
  // handle() re-runs the gate before applying, executor.ts:231–232), as t08-executor-gate does. The read before it is complete.
  const MG = { code: `export const Card = () => <AbsoluteFill style={{ backgroundColor: '#112233' }}><div style={{ fontFamily: 'Roboto', color: '#fff' }}>Hello</div></AbsoluteFill>;`,
    summary: 'A lower third.', width: 540, height: 960, x: 10, y: 20, trackId: 'O1', timelineStart: 20 };
  async function writing() {
    await loadCompiler();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const dry = vi.fn(async () => { await hold; });
    const deps = { store: { row: async () => undefined, putRow: async () => {}, media: {} }, service: { rhythm: async () => { throw new Error('unused'); } } };
    const editor = createEditor(fixture(), { assets: assets(), links: links() });
    const ex = new Executor({ storage: fakeStorage(), current: () => editor.runtime, ui: () => ({ selection: [], playheadMs: 0 }), dryRun: dry, analysis: (async () => deps) as never });
    expect(await ex.execute(call('context', {}, { session: 's' }))).toMatchObject({ success: true });
    const write = ex.execute(call('addMotionGraphic', MG, { session: 's' }));
    await vi.waitFor(() => expect(dry).toHaveBeenCalledTimes(1)); // gated once; the dry run is held
    const graphics = () => editor.doc.items.filter(i => i.type === 'motionGraphic');
    return { editor, ex, write, graphics, release };
  }
  // D125 (Author, 26 Nov: F2 stays stricter than Xapp): a user change made after an agent write has settled marks the timeline dirty, so the next write is refused (RC 8.1 H6 text).
  it('completed write, later user edit: a marker added after addMotionGraphic settles → the next moveItem is STALE_READ_REFRESHED with modifiedAt(change); the retry passes', async () => {
    const { editor, ex, write, graphics, release } = await writing();
    release();
    expect(await write).toMatchObject({ success: true, data: { trackId: 'O1' } });
    expect(graphics()).toHaveLength(1);
    vi.setSystemTime(new Date('2026-11-15T10:00:04.500Z'));
    expect(editor.intent({ type: 'addMarker', timeMs: 500 })).toEqual({ ok: true });
    expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toMatchObject({ success: false, code: 'STALE_READ_REFRESHED', error: 'Stale read — refreshed and not applied', scope: 'timeline', message: modifiedAt('2026-11-15T10:00:04.500Z') });
    expect(editor.doc.items.find(i => i.id === 'v3')!.display).toEqual({ from: 10000, to: 12000 }); // nothing applied
    expect(await ex.execute(call('moveItem', { itemId: 'v3', by: 1 }, { session: 's' }))).toMatchObject({ success: true });
  });
});
