// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b, review r1 F2: a cancel or a supersede that lands after the pipeline returned (before or during the integrity check, before the
// Library record) still ends the job (apps/web/src/export/index.ts). runExport and verifyOutput are stubs, recordExport a spy, OPFS a
// fake, so the order of the checks is driven by hand. The pipeline's own checks (after the frame loop, after the file is closed) are in
// tests/t16-remux-count.test.ts (remux path) and tests/ui/t16-runtime.spec.ts (encode path, cancel during finalize). Oracles:
//   "lane A ruling 14 Nov / RC 5.7 §3" = a confirmed cancel ends the job: no Library record, and the agent row ends "Export cancelled".
//   "lane C ruling (W10b)"             = the same for a late SUPERSEDED; the finished OPFS file is removed.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
const verify = vi.hoisted(() => vi.fn());
const record = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: verify }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
vi.mock('../apps/web/src/export/job', () => ({ exportRecord: (id: string) => ({ id }), recordExport: record }));

import { awaitExport, cancelExport, getExportStatus, startExport } from '../apps/web/src/export/index';
import { exportStatus, CANCELLED_ERROR } from '../apps/web/src/agent/export';

let files: Set<string>;
function fakeOpfs() {
  const exports = { removeEntry: async (name: string) => { if (!files.delete(name)) throw new DOMException('gone', 'NotFoundError'); } };
  const app = { getDirectoryHandle: async () => exports };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => app }) } });
}
const resultOf = (name: string) => ({ blob: new Blob([new Uint8Array(8)]), filename: 'Cut.mp4', frames: 30, fps: 30, size: { width: 640, height: 360 }, codec: 'avc1', messages: [], sink: 'opfs', sinkName: name });
/** A verifyOutput that waits until the test lets it go. */
const held = () => { let go!: (e?: Error) => void; const p = new Promise<void>((res, rej) => { go = e => (e ? rej(e) : res()); }); verify.mockImplementationOnce(() => p); return (e?: Error) => go(e); };
const tick = () => new Promise(r => setTimeout(r, 0));
const order: string[] = [];

beforeEach(() => {
  files = new Set(); fakeOpfs(); order.length = 0;
  for (const f of [run, verify, record]) f.mockReset();
  verify.mockImplementation(async () => { order.push('verify'); });
  record.mockImplementation(async () => { order.push('record'); });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:late'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the order of the checks after the pipeline returns (review r1 F2)', () => {
  it('no abort: verify, then the record, then completed', async () => {
    files.add('export-ok.mp4'); run.mockResolvedValue(resultOf('export-ok.mp4'));
    const id = startExport({ store: {}, doc: { id: 'p-ok' } } as never);
    expect((await awaitExport(id)).status).toBe('completed');
    expect(order).toEqual(['verify', 'record']); expect(files.has('export-ok.mp4')).toBe(true);
  });
  it('a cancel before the check: verifyOutput never runs, no record, USER_CANCELLED, the OPFS file is removed', async () => {
    files.add('export-a.mp4');
    let returned!: (r: unknown) => void; run.mockImplementation(() => new Promise(r => { returned = r; }));
    const id = startExport({ store: {}, doc: { id: 'p-a' } } as never);
    cancelExport(id); returned(resultOf('export-a.mp4'));
    const st = await awaitExport(id);
    expect(st).toMatchObject({ status: 'failed', error: { code: 'USER_CANCELLED' } }); expect(st.downloadUrl).toBeUndefined();
    expect(verify).not.toHaveBeenCalled(); expect(record).not.toHaveBeenCalled(); expect(files.has('export-a.mp4')).toBe(false);
  });
  it('a cancel during the check: no record, USER_CANCELLED, the file is removed, and the agent row ends "Export cancelled"', async () => {
    files.add('export-b.mp4'); run.mockResolvedValue(resultOf('export-b.mp4'));
    const go = held();
    const id = startExport({ store: {}, doc: { id: 'p-b' } } as never);
    await tick(); expect(verify).toHaveBeenCalledTimes(1); expect(getExportStatus(id).status).toBe('rendering');
    cancelExport(id); go();
    const st = await awaitExport(id);
    expect(st).toMatchObject({ status: 'failed', error: { code: 'USER_CANCELLED' } });
    expect(record).not.toHaveBeenCalled(); expect(files.has('export-b.mp4')).toBe(false);
    expect(exportStatus({ renderId: id })).toMatchObject({ success: true, status: 'failed', downloadUrl: null, error: CANCELLED_ERROR });
    expect(CANCELLED_ERROR).toBe('Export cancelled');
  });
  it('a newer export of the same project during the check: the older ends SUPERSEDED with no record and no file; the newer completes', async () => {
    files.add('export-old.mp4'); files.add('export-new.mp4');
    run.mockResolvedValueOnce(resultOf('export-old.mp4')).mockResolvedValueOnce(resultOf('export-new.mp4'));
    const go = held();
    const older = startExport({ store: {}, doc: { id: 'p-s' } } as never);
    await tick(); expect(verify).toHaveBeenCalledTimes(1);
    const newer = startExport({ store: {}, doc: { id: 'p-s' } } as never);
    go();
    expect(await awaitExport(older)).toMatchObject({ status: 'failed', error: { code: 'SUPERSEDED' } });
    expect((await awaitExport(newer)).status).toBe('completed');
    expect(record).toHaveBeenCalledTimes(1); expect(record.mock.calls[0][1]).toEqual({ id: newer });
    expect(files.has('export-old.mp4')).toBe(false); expect(files.has('export-new.mp4')).toBe(true);
  });
  it('a cancel that lands while the record is written: the record is taken out again, USER_CANCELLED, no file (lane C ruling, gap 3)', async () => {
    files.add('export-rec.mp4'); run.mockResolvedValue(resultOf('export-rec.mp4'));
    const rows = new Map<string, unknown>(), store = { deleteRow: vi.fn(async (_s: string, key: string) => { rows.delete(key); }) };
    let id = '';
    record.mockImplementationOnce(async (_store: unknown, rec: { id: string }) => { rows.set(rec.id, rec); cancelExport(id); order.push('record'); });
    id = startExport({ store, doc: { id: 'p-rec' } } as never);
    const st = await awaitExport(id);
    expect(st).toMatchObject({ status: 'failed', error: { code: 'USER_CANCELLED' } }); expect(st.downloadUrl).toBeUndefined();
    expect(order).toEqual(['verify', 'record']);
    expect(store.deleteRow).toHaveBeenCalledWith('settings', id); expect(rows.size).toBe(0); // 0 Library records
    expect(files.has('export-rec.mp4')).toBe(false);
  });
  it('a failed check without an abort keeps its own code and leaves the file to the stale sweep', async () => {
    files.add('export-bad.mp4'); run.mockResolvedValue(resultOf('export-bad.mp4'));
    verify.mockRejectedValueOnce(Object.assign(new Error('The exported file failed the integrity check: it holds 29 video frames, expected 30.'), { code: 'ENCODE_ERROR' }));
    const id = startExport({ store: {}, doc: { id: 'p-bad' } } as never);
    expect(await awaitExport(id)).toMatchObject({ status: 'failed', error: { code: 'ENCODE_ERROR' } });
    expect(record).not.toHaveBeenCalled(); expect(files.has('export-bad.mp4')).toBe(true);
  });
  it('a cancel after completion changes nothing (the job is no longer rendering)', async () => {
    files.add('export-done.mp4'); run.mockResolvedValue(resultOf('export-done.mp4'));
    const id = startExport({ store: {}, doc: { id: 'p-done' } } as never);
    expect((await awaitExport(id)).status).toBe('completed');
    cancelExport(id);
    expect(getExportStatus(id)).toMatchObject({ status: 'completed', downloadUrl: 'blob:late' }); expect(files.has('export-done.mp4')).toBe(true);
  });
});
