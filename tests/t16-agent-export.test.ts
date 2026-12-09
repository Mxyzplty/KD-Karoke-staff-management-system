// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16 agent export: exportProject / getExportStatus (apps/web/src/agent/export.ts, executor routing, protocol sets, helper schemas),
// without a browser: runExport and the integrity check are stubbed. Oracles:
//   "contract l.N"     = Cutframe agent tool contracts (C).md (exportProject l.438–449, getExportStatus l.484–491, items #36–40 l.1086–1091)
//   "own choice (W16)" = a W16 decision (the remaining settings follow Author, 14 Nov: the call's value, else last-used, else the defaults)
//   "stored G-13 (RC 5.7 §2)" = Xapp's stored getExportStatus results: 9 keys, "+00:00" times, "WxH", error cut to 500, one unknown-id text
//   "RC 5.7 §3"        = an agent export drives the editor's job UI (top bar, leave-page warning; no success modal)
// These formats are pinned here only; no other file asserts them.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
// The real editor job store is read through useExportJob; useSyncExternalStore has no server snapshot, so read the client one.
vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));

import { TOOLS, validate } from '../apps/helper/src/schemas';
import { BACKGROUND_WARNING, CANCELLED_ERROR, NO_PROJECT_OPEN, START_MESSAGE, exportProject, exportStatus, xappTime } from '../apps/web/src/agent/export';
import { Executor } from '../apps/web/src/agent/executor';
import type { Call } from '../apps/web/src/agent/executor';
import { READ_ONLY, SERVED_TOOLS, TIMELINE_GATED } from '../apps/web/src/agent/protocol';
import { awaitExport, cancelExport, startExport } from '../apps/web/src/export/index';
import { trackExport, useExportJob } from '../apps/web/src/editor/export-job';
import { ExportError } from '../apps/web/src/export/errors';
import { StoreError } from '../apps/web/src/store/model';
import { fixture } from './t03-fixtures';

const fakeStorage = () => { const data = new Map<string, string>(); return { data, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };
const result = { blob: new Blob([new Uint8Array(3000)]), filename: 'Cut.mp4', frames: 90, fps: 30, size: { width: 1280, height: 720 }, codec: 'avc1.640028', messages: [] };
let seq = 0;
const store = { putRow: async () => undefined } as never;
const mkDoc = () => ({ id: `agent-export-doc-${++seq}` }) as never;
const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => { run.mockReset(); run.mockResolvedValue(result); vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:agent'); });
afterEach(() => { vi.restoreAllMocks(); });

describe('schema (helper validate)', () => {
  it('contract l.438: exportProject {} passes; every param is optional', () => { expect(validate('exportProject', {})).toBeNull(); });
  it('contract l.443–445: format is mp4 | webm only', () => {
    expect(validate('exportProject', { format: 'mp4' })).toBeNull(); expect(validate('exportProject', { format: 'webm' })).toBeNull();
    expect(validate('exportProject', { format: 'mov' })).toMatchObject({ code: 'INVALID_TOOL_INPUT', details: { errors: [{ path: '$.format', code: 'ENUM' }] } });
  });
  it('contract l.446: resolution enum is exactly original, 720p, 1080p, 1440p, 4k', () => {
    for (const resolution of ['original', '720p', '1080p', '1440p', '4k']) expect(validate('exportProject', { resolution }), resolution).toBeNull();
    expect(validate('exportProject', { resolution: '480p' })).toMatchObject({ code: 'INVALID_TOOL_INPUT', details: { errors: [{ path: '$.resolution', code: 'ENUM' }] } });
  });
  it('contract l.443–446 (3 params only): filename passes; bitrate, range and any extra field are refused ADDITIONALPROPERTIES', () => {
    expect(validate('exportProject', { filename: 'My Cut' })).toBeNull();
    for (const extra of ['bitrate', 'range', 'extra']) expect(validate('exportProject', { [extra]: 1 }), extra).toMatchObject({ code: 'INVALID_TOOL_INPUT', details: { errors: [{ path: `$.${extra}`, code: 'ADDITIONALPROPERTIES' }] } });
  });
  it('contract l.443–445 as corrected (lane A ruling, 28 Nov): each description names the real default; filename research 5.8 §4, never the project title; format and resolution Author, 14 Nov (last-used.ts:1-4, 31-33)', () => {
    const props = TOOLS.find(t => t.name === 'exportProject')?.inputSchema.properties as Record<string, { description?: string }>;
    expect({ filename: props.filename.description, format: props.format.description, resolution: props.resolution.description }).toEqual({
      filename: 'Name without extension (default: the name given to the last export started in this page load, else export_<ms>; never the project title)',
      format: 'Container (default: the container of the last export started in this page load, else mp4)',
      resolution: 'Output size (default: the size of the last export started in this page load, else original)',
    });
  });
  it('contract l.488: getExportStatus requires renderId', () => {
    expect(validate('getExportStatus', {})).toMatchObject({ code: 'INVALID_TOOL_INPUT', details: { errors: [{ path: '$.renderId', code: 'REQUIRED' }] } });
    expect(validate('getExportStatus', { renderId: 'r1' })).toBeNull();
    expect(validate('getExportStatus', { renderId: 'r1', x: 1 })).toMatchObject({ details: { errors: [{ path: '$.x', code: 'ADDITIONALPROPERTIES' }] } });
  });
});

describe('exportProject with an injected start', () => {
  // Each test gets a fresh last-used (module state lives for the page load); the rules per setting are tests/t16-last-used.test.ts.
  let exportProject: typeof import('../apps/web/src/agent/export').exportProject;
  beforeEach(async () => { vi.resetModules(); ({ exportProject } = await import('../apps/web/src/agent/export')); });
  const doc = mkDoc();
  const go = (input: Record<string, unknown>) => { const start = vi.fn((_o: unknown) => 'render_x'); const r = exportProject({ doc, store, start: start as never }, input); return { start, r }; };
  const opts = (start: { mock: { calls: unknown[][] } }) => start.mock.calls[0][0] as Record<string, unknown>;
  it('contract l.447 / Author, 14 Nov: with nothing last-used, mp4, original, 20 Mbps, export_<ms> filename, title = that file base, no range', () => {
    const { start } = go({});
    expect(start).toHaveBeenCalledTimes(1);
    expect(opts(start)).toMatchObject({ store, doc, title: expect.stringMatching(/^export_\d+$/), filename: expect.stringMatching(/^export_\d+$/), format: 'mp4', resolution: 'original', bitrate: 20_000_000 });
    expect(opts(start).title).toBe(opts(start).filename);
    expect(opts(start)).toHaveProperty('range', undefined);
  });
  it('contract l.443: filename, format and resolution pass through; the title is the file base (RC 5.7)', () => {
    const { start } = go({ filename: 'Reel', format: 'webm', resolution: '1080p' });
    expect(opts(start)).toMatchObject({ filename: 'Reel', format: 'webm', resolution: '1080p', title: 'Reel' });
  });
  it('RC 5.7: a filename with a typed extension gives the base as the title', () => {
    expect(opts(go({ filename: 'clip.mp4' }).start)).toMatchObject({ title: 'clip' });
  });
  it('Author, 14 Nov: 20 Mbps for original/1080p/1440p/4k, lowered to the 15 Mbps cap for 720p (clampBitrate)', () => {
    for (const [resolution, bitrate] of [['original', 20e6], ['1080p', 20e6], ['1440p', 20e6], ['4k', 20e6], ['720p', 15e6]] as const) {
      const { start } = go({ resolution });
      expect(opts(start).bitrate, resolution).toBe(bitrate);
    }
  });
  it('contract l.449 (a render id returned at once): result is exactly 4 keys in order {success, renderId, status started (stored G-13 M03), message = START_MESSAGE}', () => {
    const { r } = go({});
    expect(Object.keys(r)).toEqual(['success', 'renderId', 'status', 'message']);
    expect(r).toEqual({ success: true, renderId: 'render_x', status: 'started', message: START_MESSAGE });
    expect(START_MESSAGE).not.toContain('render_x');
  });
  describe('RC 5.7: warning only when the tab is hidden as exportProject returns (read once, no listener)', () => {
    afterEach(() => { vi.unstubAllGlobals(); });
    it('hidden: a 5th key warning = BACKGROUND_WARNING, last', () => {
      vi.stubGlobal('document', { visibilityState: 'hidden' });
      const { r } = go({});
      expect(Object.keys(r)).toEqual(['success', 'renderId', 'status', 'message', 'warning']);
      expect(r).toMatchObject({ warning: BACKGROUND_WARNING });
    });
    it('visible: 4 keys, no warning', () => {
      vi.stubGlobal('document', { visibilityState: 'visible' });
      const { r } = go({});
      expect(Object.keys(r)).toEqual(['success', 'renderId', 'status', 'message']);
    });
    it('no document (node): 4 keys, no warning', () => {
      expect(typeof document).toBe('undefined');
      expect(Object.keys(go({}).r)).toEqual(['success', 'renderId', 'status', 'message']);
    });
  });
});

const KEYS = ['success', 'status', 'downloadUrl', 'error', 'fileSizeBytes', 'durationSeconds', 'resolution', 'startedAt', 'completedAt'];
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?\+00:00$/;
const never = () => { let release!: (v: unknown) => void; run.mockReturnValue(new Promise(r => { release = r; })); return () => release(result); };

describe('exportStatus over a real job (stored G-13, RC 5.7 §2; contract l.491, #40)', () => {
  // Uses the file's own exportProject instance; its first call here has nothing last-used, so the first test sees the default "original".
  it('stored G-13: while rendering, exactly the 9 keys; unknowns null; resolution is the requested preset (original by default)', () => {
    const release = never();
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    const st = exportStatus({ renderId });
    expect(Object.keys(st).sort()).toEqual([...KEYS].sort());
    expect(st).toEqual({ success: true, status: 'rendering', downloadUrl: null, error: null, fileSizeBytes: null, durationSeconds: null, resolution: 'original', startedAt: expect.stringMatching(ISO), completedAt: null });
    expect(st).not.toHaveProperty('code'); expect(st).not.toHaveProperty('progress');
    release();
  });
  it('stored G-13: while rendering with 720p, resolution is "720p"', () => {
    const release = never();
    const { renderId } = exportProject({ doc: mkDoc(), store }, { resolution: '720p' }) as unknown as { renderId: string };
    expect(exportStatus({ renderId })).toMatchObject({ status: 'rendering', resolution: '720p', completedAt: null });
    release();
  });
  it('lane A ruling: over the real startExport, renderId is a bare UUID (no render_ prefix)', async () => {
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    expect(renderId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await awaitExport(renderId); await flush();
  });
  it('RC 5.7: getExportStatus never has a warning key, even while the tab is hidden', () => {
    vi.stubGlobal('document', { visibilityState: 'hidden' });
    try {
      const release = never();
      const started = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string; warning?: string };
      expect(started.warning).toBe(BACKGROUND_WARNING);
      expect(exportStatus({ renderId: started.renderId })).not.toHaveProperty('warning');
      release();
    } finally { vi.unstubAllGlobals(); }
  });
  it('lane A ruling: an export stopped by cancelExport is failed with error exactly "Export cancelled"; another failure keeps its classified text', async () => {
    run.mockImplementation((o: { signal: AbortSignal }) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))));
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    cancelExport(renderId);
    await awaitExport(renderId); await flush();
    expect(exportStatus({ renderId })).toMatchObject({ success: true, status: 'failed', error: 'Export cancelled' });
    expect(CANCELLED_ERROR).toBe('Export cancelled');
    const err = new ExportError('ENCODE_ERROR', 'encoder died');
    run.mockRejectedValue(err);
    const other = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    await awaitExport(other.renderId); await flush();
    // Xapp client (C l.11464): the original message, not the failure dialog text (t16-agent-export-failed.test.ts).
    expect((exportStatus({ renderId: other.renderId }) as unknown as { error: string }).error).toBe('encoder died');
  });
  it('stored G-13: completed has the 9 keys: blob URL, error null, integer size, frames/fps seconds, "WxH", completedAt', async () => {
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    await awaitExport(renderId); await flush();
    const st = exportStatus({ renderId });
    expect(Object.keys(st).sort()).toEqual([...KEYS].sort());
    expect(st).toEqual({ success: true, status: 'completed', downloadUrl: 'blob:agent', error: null, fileSizeBytes: 3000, durationSeconds: 3, resolution: '1280x720', startedAt: expect.stringMatching(ISO), completedAt: expect.stringMatching(ISO) });
    expect(Number.isInteger((st as unknown as { fileSizeBytes: number }).fileSizeBytes)).toBe(true);
    expect(st).not.toHaveProperty('code');
  });
  it('stored G-13: durationSeconds is frames/fps as a decimal rounded to 15 significant digits', async () => {
    run.mockResolvedValue({ ...result, frames: 100, fps: 30 });
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    await awaitExport(renderId); await flush();
    expect((exportStatus({ renderId }) as unknown as { durationSeconds: number }).durationSeconds).toBe(Number((100 / 30).toPrecision(15)));
  });
  it('stored G-13: failed is still success:true; error is the original message cut to 500 (Xapp client C l.11464); URL, size, duration null; resolution still the preset; no code', async () => {
    const text = 'x'.repeat(600), err = new ExportError('ENCODE_ERROR', text);
    run.mockRejectedValue(err);
    const { renderId } = exportProject({ doc: mkDoc(), store }, { resolution: '720p' }) as unknown as { renderId: string };
    await awaitExport(renderId); await flush();
    const st = exportStatus({ renderId });
    expect(Object.keys(st).sort()).toEqual([...KEYS].sort());
    expect(st).toEqual({ success: true, status: 'failed', downloadUrl: null, error: text.slice(0, 500), fileSizeBytes: null, durationSeconds: null, resolution: '720p', startedAt: expect.stringMatching(ISO), completedAt: expect.stringMatching(ISO) });
    expect(st).not.toHaveProperty('code');
  });
  it('stored G-13: unknown renderId is exactly {success:false, error:"Unknown renderId", code:"NOT_FOUND"}, the same for any id, no throw', () => {
    const want = { success: false, error: 'Unknown renderId', code: 'NOT_FOUND' };
    for (const renderId of ['render_nope', 'x', '', '00000000-0000-4000-8000-000000000000']) expect(exportStatus({ renderId }), renderId).toEqual(want);
  });
  it('stored G-13: an export not started by exportProject has null startedAt, completedAt and resolution while rendering', () => {
    const release = never();
    const renderId = startExport({ store, doc: mkDoc(), title: 'plain' });
    expect(exportStatus({ renderId })).toEqual({ success: true, status: 'rendering', downloadUrl: null, error: null, fileSizeBytes: null, durationSeconds: null, resolution: null, startedAt: null, completedAt: null });
    release();
  });
});

describe('xappTime (stored G-13, RC 5.7 §2a)', () => {
  it('"+00:00" instead of "Z", trailing zeros of the fraction dropped', () => {
    expect(xappTime(new Date('2026-11-14T10:20:12.130Z'))).toBe('2026-11-14T10:20:12.13+00:00');
    expect(xappTime(new Date('2026-11-14T10:20:12.000Z'))).toBe('2026-11-14T10:20:12+00:00');
    expect(xappTime(new Date('2026-11-14T10:20:12.105Z'))).toBe('2026-11-14T10:20:12.105+00:00');
    expect(xappTime(new Date('2026-11-14T10:20:10.500Z'))).toBe('2026-11-14T10:20:10.5+00:00');
    expect(xappTime(new Date('2026-11-14T10:20:00.000Z'))).toBe('2026-11-14T10:20:00+00:00');
  });
});

describe('exportProject drives the editor job UI (RC 5.7 §3)', () => {
  const order = () => {
    const calls: string[] = [], onProgress = vi.fn(), jobStart = vi.fn((id: string) => { calls.push(`job.start(${id})`); });
    const track = vi.fn((title: string) => { calls.push(`track(${title})`); return { progress: onProgress, start: jobStart }; });
    return { calls, onProgress, jobStart, track };
  };
  it('RC 5.7 §3: track(file base) first, its progress goes to start as onProgress, then job.start(renderId) after a successful start', () => {
    const { calls, onProgress, jobStart, track } = order();
    const start = vi.fn((_o: unknown) => { calls.push('start'); return 'render_t'; });
    exportProject({ doc: mkDoc(), store, start: start as never, track }, { filename: 'Reel' });
    expect(calls).toEqual(['track(Reel)', 'start', 'job.start(render_t)']);
    expect(track).toHaveBeenCalledTimes(1); expect(track).toHaveBeenCalledWith('Reel', expect.any(Function), expect.objectContaining({ bitrate: expect.any(Number) })); // the dialog's retry and the estimate's inputs (t16-agent-export-retry, -estimate)
    expect((start.mock.calls[0][0] as { title: string }).title).toBe('Reel');
    expect((start.mock.calls[0][0] as { onProgress: unknown }).onProgress).toBe(onProgress);
    expect(jobStart).toHaveBeenCalledTimes(1); expect(jobStart).toHaveBeenCalledWith('render_t');
  });
  it('RC 5.7 §3: job.start is never called when start throws; the failure is still returned', () => {
    const { calls, jobStart, track } = order();
    const r = exportProject({ doc: mkDoc(), store, track, start: () => { throw new StoreError('NOT_IMPLEMENTED', 'no'); } }, { format: 'webm', filename: 't' });
    expect(r).toEqual({ success: false, code: 'NOT_IMPLEMENTED', error: 'no' });
    expect(calls).toEqual(['track(t)']); expect(jobStart).not.toHaveBeenCalled();
  });
});

describe('trackExport over a real job (RC 5.7 §3)', () => {
  const listeners: string[] = [];
  beforeEach(() => {
    listeners.length = 0;
    vi.stubGlobal('addEventListener', (t: string) => listeners.push(`+${t}`));
    vi.stubGlobal('removeEventListener', (t: string) => listeners.push(`-${t}`));
  });
  afterEach(() => { vi.unstubAllGlobals(); });
  const begin = (opts?: { modal: boolean }) => {
    const release = never(), job = trackExport('Agent Cut', undefined, opts);
    const renderId = startExport({ store, doc: mkDoc(), title: 'Agent Cut', onProgress: job.progress });
    job.start(renderId);
    return { renderId, release };
  };
  const end = async (renderId: string, release: () => void) => { release(); await awaitExport(renderId); await flush(); };

  it('RC 5.7 §3 modal false: running set and beforeunload armed at start; after completion running and finished null, listener removed', async () => {
    const { renderId, release } = begin({ modal: false });
    expect(useExportJob().running).toMatchObject({ id: renderId, title: 'Agent Cut' });
    expect(listeners).toEqual(['+beforeunload']);
    await end(renderId, release);
    const s = useExportJob();
    expect(s.running).toBeNull(); expect(s.finished).toBeNull(); expect(s.failed).toBeNull();
    expect(listeners).toEqual(['+beforeunload', '-beforeunload']);
  });
  it('RC 5.7 §3 modal default (control): finished is set on completion with the blob URL; running null; listener removed', async () => {
    const { renderId, release } = begin();
    expect(useExportJob().running).toMatchObject({ id: renderId });
    await end(renderId, release);
    const s = useExportJob();
    expect(s.running).toBeNull();
    expect(s.finished).toMatchObject({ title: 'Agent Cut', downloadUrl: 'blob:agent' });
    expect(listeners).toEqual(['+beforeunload', '-beforeunload']);
  });
});

describe('Executor routing', () => {
  const runtime = () => ({ bus: { doc: fixture(), subscribe: () => () => undefined }, call: () => ({ success: true }) });
  const mk = (rt: ReturnType<typeof runtime> | undefined, start: (o: never) => string, current: () => unknown = () => rt, deps?: () => Promise<unknown>) =>
    new Executor({ storage: fakeStorage(), exportDeps: (deps ?? (async () => ({ store, start: start as never }))) as never, current: current as never, ui: () => ({ selection: [], playheadMs: 0 }) });
  const call = (toolName: string, input: Record<string, unknown> = {}, executionKey = `k${++seq}`): Call => ({ type: 'call', callId: `c${++seq}`, executionKey, toolName, input });

  it('RC 5.7: exportProject with no open project is exactly NO_PROJECT_OPEN and starts nothing', async () => {
    const start = vi.fn(() => 'r');
    const r = await mk(undefined, start).execute(call('exportProject'));
    expect(r).toEqual({ success: false, error: 'No project open', code: 'PROJECT_UNAVAILABLE' });
    expect(r).toEqual(NO_PROJECT_OPEN);
    expect(start).not.toHaveBeenCalled();
  });
  it('RC 5.7: the runtime changing while the deps load is NO_PROJECT_OPEN too, and starts nothing', async () => {
    const rt = runtime(), start = vi.fn(() => 'r');
    let cur: unknown = rt;
    const ex = mk(rt, start, () => cur, async () => { cur = undefined; return { store, start }; });
    expect(await ex.execute(call('exportProject'))).toEqual(NO_PROJECT_OPEN);
    cur = rt;
    const other = runtime();
    const ex2 = mk(rt, start, () => cur, async () => { cur = other; return { store, start }; });
    expect(await ex2.execute(call('exportProject'))).toEqual(NO_PROJECT_OPEN);
    expect(start).not.toHaveBeenCalled();
  });
  it('own choice (W16; executor.ts unavailable(e)): a deps-load failure is PROJECT_UNAVAILABLE with its own text and operationMayHaveRun, and starts nothing', async () => {
    const start = vi.fn(() => 'r'), fail = (e: unknown) => mk(runtime(), start, undefined, async () => { throw e; }).execute(call('exportProject'));
    expect(await fail(new Error('Failed to fetch dynamically imported module'))).toEqual({ success: false, code: 'PROJECT_UNAVAILABLE', error: 'Failed to fetch dynamically imported module', operationMayHaveRun: true });
    expect(await fail({})).toEqual({ success: false, code: 'PROJECT_UNAVAILABLE', error: 'Unable to verify the open project.', operationMayHaveRun: true });
    expect(await fail(new StoreError('NOT_FOUND', 'Project not found'))).toEqual({ success: false, code: 'NOT_FOUND', error: 'Project not found', operationMayHaveRun: true });
    expect(start).not.toHaveBeenCalled();
  });
  it('other tools keep the old NO_PROJECT text with no project (deleteItems)', async () => {
    const r = await mk(undefined, () => 'r').execute(call('deleteItems', { itemIds: ['a'] }));
    expect(r).toMatchObject({ success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' });
  });
  it('with a project: start gets doc = runtime.bus.doc and the file base as title', async () => {
    const rt = runtime(), start = vi.fn((_o: unknown) => 'render_1');
    expect(await mk(rt, start).execute(call('exportProject', { resolution: '720p', filename: 'Reel' }))).toEqual({ success: true, renderId: 'render_1', status: 'started', message: START_MESSAGE });
    expect(start.mock.calls[0][0]).toMatchObject({ title: 'Reel', resolution: '720p' });
    expect((start.mock.calls[0][0] as { doc: unknown }).doc).toBe(rt.bus.doc);
  });
  it('ledger: the same executionKey starts ONE export and returns the same result; a new key starts another', async () => {
    let n = 0; const start = vi.fn(() => `render_${++n}`), ex = mk(runtime(), start);
    const a = await ex.execute(call('exportProject', {}, 'same')), b = await ex.execute(call('exportProject', {}, 'same'));
    expect(start).toHaveBeenCalledTimes(1); expect(b).toEqual(a);
    const c = await ex.execute(call('exportProject', {}, 'other'));
    expect(start).toHaveBeenCalledTimes(2); expect((c as unknown as { renderId: string }).renderId).toBe('render_2');
  });
  it('stored G-13: getExportStatus needs no runtime; an unknown id is the one NOT_FOUND result', async () => {
    expect(await mk(undefined, () => 'r').execute(call('getExportStatus', { renderId: 'render_unknown' }))).toEqual({ success: false, error: 'Unknown renderId', code: 'NOT_FOUND' });
  });
  it('exportProject is not stale-gated: succeeds with no prior context read, twice', async () => {
    const ex = mk(runtime(), () => 'render_9');
    expect(await ex.execute(call('exportProject', {}))).toMatchObject({ success: true });
    expect(await ex.execute(call('exportProject', {}))).toMatchObject({ success: true });
  });
});

describe('protocol sets', () => {
  it('SERVED_TOOLS ends with exportProject, getExportStatus', () => { expect(SERVED_TOOLS.slice(-2)).toEqual(['exportProject', 'getExportStatus']); });
  it('READ_ONLY has getExportStatus and not exportProject', () => { expect(READ_ONLY.has('getExportStatus')).toBe(true); expect(READ_ONLY.has('exportProject')).toBe(false); });
  it('TIMELINE_GATED has neither', () => { expect(TIMELINE_GATED.has('exportProject')).toBe(false); expect(TIMELINE_GATED.has('getExportStatus')).toBe(false); });
});
