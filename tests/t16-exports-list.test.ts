// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b, review r2 N2: Library → Exports (apps/web/src/library.tsx ExportsList) follows completed and released exports through
// export/index.ts watchExports, so a newer export's row shows without a reload and a released export's revoked link is dropped. The
// list is modelled as what it renders: the last records watchExports passed on, each with getExportStatus's downloadUrl. runExport is a
// stub; the records go through the real export/job.ts into a fake settings store. Oracles:
//   "D26 (lane C, N2)" = the list follows releases and completions; a click never uses a revoked URL.
//   "ticket l.185"     = every finished export is a Library → Exports row.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { awaitExport, getExportStatus, releaseExport, startExport, watchExports } from '../apps/web/src/export/index';
import type { ExportRecord } from '../apps/web/src/export/job';

const rows = new Map<string, unknown>();
const store = { putRow: async (_s: string, v: { id: string }) => { rows.set(v.id, v); }, rowsIn: async () => [...rows.values()] };
const resultOf = (filename: string) => ({ blob: new Blob([new Uint8Array(8)]), filename, frames: 30, fps: 30, size: { width: 640, height: 360 }, codec: 'avc1', messages: [], sink: 'memory' });
const tick = () => new Promise(r => setTimeout(r, 0));
let urls = 0;
async function exportOf(project: string, filename: string) {
  run.mockResolvedValueOnce(resultOf(filename));
  const id = startExport({ store, doc: { id: project } } as never);
  expect((await awaitExport(id)).status).toBe('completed'); await tick();
  return id;
}
/** What ExportsList renders when it gets records: each row's file name and its Download link, read at that render (undefined: "File
 *  not kept in this tab"). The list does not re-read the links until it renders again. */
const shown = (records: ExportRecord[]) => records.map(r => [r.filename, getExportStatus(r.renderId).downloadUrl]);
type View = (string | undefined)[][];

beforeEach(() => {
  rows.clear(); run.mockReset();
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:l${++urls}`); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('Library → Exports follows completions and releases (review r2 N2)', () => {
  it('the list is open while P#2 runs: when P#2 completes, P#2 has a row and P#1 shows no link (its URL was revoked)', async () => {
    const p1 = await exportOf('list-P', 'P1.mp4'), p1Url = getExportStatus(p1).downloadUrl!;
    let last: View = [], views = 0;
    const stop = watchExports(store as never, r => { last = shown(r); views++; }, e => { throw e; });
    await tick();
    expect(last).toEqual([['P1.mp4', p1Url]]);
    const before = views;
    const p2 = await exportOf('list-P', 'P2.mp4'), p2Url = getExportStatus(p2).downloadUrl!;
    expect(views).toBeGreaterThan(before); // the list re-rendered without a reload
    expect(getExportStatus(p1).downloadUrl).toBeUndefined(); // F9: P#1 was released
    expect(last.sort()).toEqual([['P1.mp4', undefined], ['P2.mp4', p2Url]]); // no rendered link is the revoked p1Url
    stop();
  });
  it('a release with no new export (the success modal closing, a direct releaseExport) re-renders the list too', async () => {
    const q1 = await exportOf('list-Q', 'Q1.mp4');
    let last: View = [];
    const stop = watchExports(store as never, r => { last = shown(r); }, e => { throw e; });
    await tick(); expect(last).toEqual([['Q1.mp4', getExportStatus(q1).downloadUrl]]);
    releaseExport(q1); await tick();
    expect(last).toEqual([['Q1.mp4', undefined]]);
    stop();
  });
  it('after the unsubscribe (the list unmounted) nothing more is passed on', async () => {
    const calls: number[] = [];
    const stop = watchExports(store as never, r => { calls.push(r.length); }, e => { throw e; });
    await tick(); stop();
    await exportOf('list-R', 'R1.mp4');
    expect(calls).toEqual([0]);
  });
  it('a failed load reaches onError', async () => {
    const errors: unknown[] = [];
    const stop = watchExports({ rowsIn: async () => { throw new Error('blocked'); } } as never, () => undefined, e => { errors.push(e); });
    await tick(); stop();
    expect(errors).toHaveLength(1);
  });
});
