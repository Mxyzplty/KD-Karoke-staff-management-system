// SPDX-License-Identifier: AGPL-3.0-only
// T16 W4 step 1 of the two output decisions (apps/web/src/export/output.ts), without a browser. Oracles:
//   "written-spec oracle" = findings §7 step 2 (i) (`Xapp code-level findings (C).md` ~l.95-98): agent exports never ask; else only where
//                           showSaveFilePicker exists: ask when forced or when OPFS has no room for the size estimate; a cancel
//                           (AbortError) abandons; any other picker failure continues without a handle; MP4 type only.
//                           (ii) the failure dialog offers "save to a file" on STORAGE_QUOTA / OUTPUT_STREAM_FAILED where the picker exists.
//                           Expected values are typed here as literals.
//   "written-spec oracle: RC 5.7 §1" (`Xapp reference compares and facts (C).md` l.1587ff, lane A ruling) = the picker is asked when
//                           quota - usage < 2.5 x the estimate; also when there is no OPFS directory, no storage estimate, quota or usage
//                           is not a number, or the estimate call throws.
//   "provisional (D26 default)" = the "MP4 video" picker description.
import { afterEach, describe, expect, it, vi } from 'vitest';

// The agent-entry case runs the real Executor → exportProject → startExport; only the render, the integrity check and the meter are stubbed.
const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
import type { SavePicker } from '../apps/web/src/export/output';
import { PICKER_TYPES, RETRY_TO_FILE_CODES, canRetryToFile, chooseOutput, opfsHasRoom, pickerTypes, savePicker } from '../apps/web/src/export/output';
import { Executor } from '../apps/web/src/agent/executor';
import { awaitExport } from '../apps/web/src/export/index';
import { launchExport, trackExport } from '../apps/web/src/editor/export-job';
import { fixture } from './t03-fixtures';

const handle = { name: 'out.mp4', createWritable: async () => new WritableStream() };
const OPFS = (usage = 0, quota = 1000) => ({ storage: { getDirectory: async () => ({}), estimate: async () => ({ quota, usage }) } });
const err = (name: string) => Object.assign(new Error(name), { name });
const mkPicker = (impl: () => Promise<typeof handle> = async () => handle) => vi.fn<SavePicker>(impl);

afterEach(() => { vi.unstubAllGlobals(); });

describe('step 1 chooseOutput: when to ask (written-spec oracle: findings §7 step 2 (i))', () => {
  // The browser has showSaveFilePicker and no OPFS, so a UI export asks (the control below); the same browser through the agent
  // entry (the tab's Executor, as agent/link.ts calls it) never reaches the picker, and the export still completes.
  it('an agent export never asks: exportProject through the Executor never calls showSaveFilePicker; a UI export in the same browser does', async () => {
    const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
    const picker = vi.fn(async () => { throw err('AbortError'); });
    vi.stubGlobal('navigator', {}); vi.stubGlobal('showSaveFilePicker', picker); vi.stubGlobal('addEventListener', target.addEventListener);
    vi.stubGlobal('removeEventListener', target.removeEventListener); vi.stubGlobal('document', { ...target, visibilityState: 'visible' });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:agent');
    run.mockReset(); run.mockResolvedValue({ blob: new Blob([new Uint8Array(30)]), filename: 'export_1.mp4', frames: 30, fps: 30, size: { width: 1280, height: 720 }, codec: 'avc1.640028', messages: [] });
    const store = { putRow: async () => undefined } as never, doc = fixture(), data = new Map<string, string>(), runtime = { bus: { doc, subscribe: () => () => undefined } };
    const ex = new Executor({ storage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } }, current: () => runtime as never,
      exportDeps: async () => ({ store, track: title => trackExport(title, undefined, { modal: false }) }), ui: () => ({ selection: [], playheadMs: 0 }) });
    const started = await ex.execute({ type: 'call', callId: 'c1', executionKey: 'k1', toolName: 'exportProject', input: {} }) as { success: boolean; renderId: string };
    expect(started, JSON.stringify(started)).toMatchObject({ success: true, status: 'started' });
    expect((await awaitExport(started.renderId)).status).toBe('completed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(picker).not.toHaveBeenCalled();
    // Control: the UI path in this same browser reaches the picker (a cancel there abandons, so nothing starts).
    expect(await launchExport({ store, doc, title: 'T', filename: '' }, { estimate: 10, suggestedName: 'T.mp4' })).toBe(false);
    expect(picker).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('no save picker in the browser: continues without a handle', async () => {
    vi.stubGlobal('navigator', {});
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', force: true, picker: null })).toEqual({ abandoned: false, handle: null });
  });
  it('OPFS has room at 2.5 x (free 1000, estimate 400): does not ask', async () => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 400, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle: null });
    expect(picker).not.toHaveBeenCalled();
  });
  it('free 1 x the estimate is no room any more (free 400, estimate 400): asks', async () => {
    vi.stubGlobal('navigator', OPFS(600, 1000));
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 400, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('free one byte under 2.5 x the estimate (999 vs 1000): asks; exactly 1000: does not', async () => {
    const picker = mkPicker();
    vi.stubGlobal('navigator', OPFS(1, 1000));
    expect(await chooseOutput({ estimate: 400, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
    vi.stubGlobal('navigator', OPFS(0, 1000));
    expect(await chooseOutput({ estimate: 400, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle: null });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('OPFS has no room: asks with the suggested name and the MP4 type only, and returns the handle', async () => {
    vi.stubGlobal('navigator', OPFS(900, 1000));
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 500, suggestedName: 'Cut.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'Cut.mp4', types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
  });
  it('forced with room: asks anyway', async () => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', force: true, picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('a cancelled picker (AbortError) abandons the export', async () => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', force: true, picker: mkPicker(async () => { throw err('AbortError'); }) })).toEqual({ abandoned: true });
  });
  it.each(['SecurityError', 'TypeError', 'NotAllowedError'])('another picker failure (%s) continues without a handle, not abandoned', async name => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', force: true, picker: mkPicker(async () => { throw err(name); }) })).toEqual({ abandoned: false, handle: null });
  });
  it('a non-Error rejection also continues without a handle', async () => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', force: true, picker: mkPicker(async () => { throw undefined; }) })).toEqual({ abandoned: false, handle: null });
  });
  it('storage estimate throwing counts as no room: asks (RC 5.7 §1)', async () => {
    vi.stubGlobal('navigator', OPFS());
    const picker = mkPicker();
    const storage = async () => { throw new Error('denied'); };
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', picker, storage })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('no navigator.storage.getDirectory counts as no room: asks even with ample quota (RC 5.7 §1)', async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } });
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 10, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('uses the global showSaveFilePicker when no picker is passed', async () => {
    vi.stubGlobal('navigator', OPFS(900, 1000));
    const g = mkPicker();
    vi.stubGlobal('showSaveFilePicker', g);
    expect(await chooseOutput({ estimate: 500, suggestedName: 'g.mp4' })).toEqual({ abandoned: false, handle });
    expect(g).toHaveBeenCalledWith({ suggestedName: 'g.mp4', types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] });
  });
});

describe('opfsHasRoom (written-spec oracle: RC 5.7 §1): room = quota - usage >= 2.5 x the estimate', () => {
  const free = (n: number) => async () => ({ quota: 5000 + n, usage: 5000 }); // estimate 400 below: 2.5 x 400 = 1000
  it('free 999 (2.5E - 1): no room', async () => {
    vi.stubGlobal('navigator', OPFS());
    expect(await opfsHasRoom(400, free(999))).toBe(false);
  });
  it('free 1000 (2.5E): room', async () => {
    vi.stubGlobal('navigator', OPFS());
    expect(await opfsHasRoom(400, free(1000))).toBe(true);
  });
  it('free 1001 (2.5E + 1): room', async () => {
    vi.stubGlobal('navigator', OPFS());
    expect(await opfsHasRoom(400, free(1001))).toBe(true);
  });
  it('free 400 (1 x the estimate, the old rule): no room', async () => {
    vi.stubGlobal('navigator', OPFS());
    expect(await opfsHasRoom(400, free(400))).toBe(false);
  });
  it('no getDirectory: no room even with ample quota', async () => {
    vi.stubGlobal('navigator', { storage: { estimate: async () => ({ quota: 1e12, usage: 0 }) } });
    expect(await opfsHasRoom(400)).toBe(false);
  });
  it('no navigator.storage.estimate and no storage function passed: no room', async () => {
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}) } });
    expect(await opfsHasRoom(400)).toBe(false);
  });
  it('with no storage function it reads navigator.storage.estimate', async () => {
    vi.stubGlobal('navigator', OPFS(0, 1000));
    expect(await opfsHasRoom(400)).toBe(true);
    vi.stubGlobal('navigator', OPFS(1, 1000));
    expect(await opfsHasRoom(400)).toBe(false);
  });
  it.each([
    ['quota a string', async () => ({ quota: '100000000000', usage: 0 })],
    ['usage undefined', async () => ({ quota: 100_000_000_000 })],
    ['quota null', async () => ({ quota: null, usage: 0 })],
    ['quota missing', async () => ({})],
    ['the estimate call throws', async () => { throw new Error('denied'); }],
  ])('%s: no room', async (_n, storage) => {
    vi.stubGlobal('navigator', OPFS());
    expect(await opfsHasRoom(1, storage as never)).toBe(false);
  });
  it.each([
    ['quota a string', { quota: '100000000000', usage: 0 }],
    ['usage undefined', { quota: 100_000_000_000 }],
    ['quota null', { quota: null, usage: 0 }],
  ])('chooseOutput asks when %s', async (_n, est) => {
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => est } });
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 1, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
  it('chooseOutput asks when navigator.storage.estimate is missing', async () => {
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}) } });
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 1, suggestedName: 'a.mp4', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledTimes(1);
  });
});

describe('pickerTypes (MP4 written-spec oracle: findings §7; the WebM row is provisional (D26 default))', () => {
  const MP4 = [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }], WEBM = [{ description: 'WebM video', accept: { 'video/webm': ['.webm'] } }];
  it('a .mp4 name: MP4 only', () => { expect(pickerTypes('Reel.mp4')).toEqual(MP4); });
  it.each(['Reel.webm', 'Reel.WEBM'])('%s: WebM only', name => { expect(pickerTypes(name)).toEqual(WEBM); });
  it('chooseOutput with suggestedName Reel.webm asks with the WebM type only', async () => {
    vi.stubGlobal('navigator', OPFS(900, 1000));
    const picker = mkPicker();
    expect(await chooseOutput({ estimate: 500, suggestedName: 'Reel.webm', picker })).toEqual({ abandoned: false, handle });
    expect(picker).toHaveBeenCalledWith({ suggestedName: 'Reel.webm', types: WEBM });
  });
});

describe('PICKER_TYPES / RETRY_TO_FILE_CODES (written-spec oracle: findings §7; description provisional)', () => {
  it('MP4 only', () => { expect(PICKER_TYPES).toEqual([{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }]); });
  it('the two retry codes', () => { expect([...RETRY_TO_FILE_CODES]).toEqual(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED']); });
});

describe('canRetryToFile (written-spec oracle: findings §7 step 2 (ii))', () => {
  const picker = mkPicker();
  it.each(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'])('%s with a picker: true', code => { expect(canRetryToFile(code, picker)).toBe(true); });
  it.each(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'])('%s without a picker: false', code => { expect(canRetryToFile(code, null)).toBe(false); });
  it.each(['ENCODE_ERROR', 'USER_CANCELLED', 'WORKSPACE_FILE_MISSING', 'SUPERSEDED', ''])('other code "%s": false', code => { expect(canRetryToFile(code, picker)).toBe(false); });
  it('undefined code: false', () => { expect(canRetryToFile(undefined, picker)).toBe(false); });
  it('with no picker argument it reads the global', () => {
    expect(canRetryToFile('STORAGE_QUOTA')).toBe(false);
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    expect(canRetryToFile('STORAGE_QUOTA')).toBe(true);
    expect(canRetryToFile('ENCODE_ERROR')).toBe(false);
  });
});

describe('savePicker', () => {
  it('null when the browser has no showSaveFilePicker', () => { expect(savePicker()).toBeNull(); });
  it('null when the global is not a function', () => { vi.stubGlobal('showSaveFilePicker', 'nope'); expect(savePicker()).toBeNull(); });
  it('wraps the global and forwards the options', async () => {
    const g = vi.fn(async () => handle);
    vi.stubGlobal('showSaveFilePicker', g);
    const p = savePicker();
    expect(p).toBeTypeOf('function');
    expect(await p!({ suggestedName: 'x.mp4', types: [] })).toBe(handle);
    expect(g).toHaveBeenCalledWith({ suggestedName: 'x.mp4', types: [] });
  });
});
