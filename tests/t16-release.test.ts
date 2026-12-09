// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b, review r1 F9: the release point (apps/web/src/export/index.ts). Each project keeps its latest completed export; when a newer
// export of the same project completes, the older one is released: its download URL is revoked, getExportStatus still says
// "completed" with no downloadUrl (the agent row reads null), its blob is dropped (its size kept), and its OPFS file is left to the
// stale sweep. runExport is a stub and OPFS a fake (as tests/t16-sinks.test.ts). Oracles:
//   "D26 (lane A accepted, W10b)" = keep the latest completed file per project; the older one is released.
//   "lane C ruling (gap 2)"       = a release drops the blob; fileSizeBytes is the size stored at completion.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
vi.mock('../apps/web/src/export/job', () => ({ exportRecord: () => ({}), recordExport: async () => undefined }));

import { awaitExport, getExportStatus, startExport } from '../apps/web/src/export/index';
import { cleanStaleExports } from '../apps/web/src/export/sinks';
import { exportStatus } from '../apps/web/src/agent/export';

const NOW = 10_000_000, OLD = NOW - 3 * 60_000;
let files: Map<string, number>;
function fakeOpfs() {
  const dir = {
    async *entries() { for (const [name, lm] of [...files]) yield [name, { kind: 'file', getFile: async () => ({ lastModified: lm }) }]; },
    removeEntry: async (name: string) => { files.delete(name); },
  };
  const app = { getDirectoryHandle: async () => dir };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => app }) } });
}
const resultOf = (sinkName: string, sink = 'opfs') => ({ blob: new Blob([new Uint8Array(8)]), filename: 'Cut.mp4', frames: 30, fps: 30, size: { width: 640, height: 360 }, codec: 'avc1', messages: [], sink, sinkName });
let urls = 0;
const revoked: string[] = [];
/** Runs one export of a project to its end. */
async function exportOf(project: string, sinkName: string, sink = 'opfs') {
  run.mockResolvedValueOnce(resultOf(sinkName, sink)); files.set(sinkName, OLD);
  const id = startExport({ store: {}, doc: { id: project } } as never);
  expect((await awaitExport(id)).status).toBe('completed');
  return id;
}

beforeEach(() => {
  files = new Map(); fakeOpfs(); run.mockReset(); revoked.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:u${++urls}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(u => { revoked.push(u); });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the release point: a newer completed export of the same project (review r1 F9, D26)', () => {
  it('2 exports of project P and 1 of project Q: only the older P export is released', async () => {
    const p1 = await exportOf('rel-P', 'export-p1.mp4'), p1Url = getExportStatus(p1).downloadUrl!;
    const q1 = await exportOf('rel-Q', 'export-q1.mp4'), q1Url = getExportStatus(q1).downloadUrl!;
    expect(revoked).toEqual([]); // another project's export releases nothing
    const p2 = await exportOf('rel-P', 'export-p2.mp4'), p2Url = getExportStatus(p2).downloadUrl!;
    expect(revoked).toEqual([p1Url]);
    expect(getExportStatus(p1).status).toBe('completed'); expect(getExportStatus(p1).downloadUrl).toBeUndefined();
    expect(getExportStatus(q1).downloadUrl).toBe(q1Url); expect(getExportStatus(p2).downloadUrl).toBe(p2Url);
    // The agent's row: still "completed", downloadUrl null, the rest unchanged (fileSizeBytes is the size stored at completion).
    expect(exportStatus({ renderId: p1 })).toMatchObject({ success: true, status: 'completed', downloadUrl: null, fileSizeBytes: 8, durationSeconds: 1, resolution: '640x360' });
    // Lane C ruling (gap 2): the released job holds no blob; its size stays.
    expect(getExportStatus(p1).result).toBeDefined(); expect(getExportStatus(p1).result!.blob).toBeUndefined(); expect(getExportStatus(p1).fileSizeBytes).toBe(8);
    expect(getExportStatus(p2).result!.blob.size).toBe(8); // the live one keeps its blob
    expect(exportStatus({ renderId: p2 })).toMatchObject({ status: 'completed', downloadUrl: p2Url });
    // The released file goes to the sweep; the two live ones stay.
    expect(await cleanStaleExports(NOW)).toEqual(['export-p1.mp4']);
    expect([...files.keys()].sort()).toEqual(['export-p2.mp4', 'export-q1.mp4']);
  });
  it('a third export of P releases the second only (the first is not released twice)', async () => {
    await exportOf('rel-R', 'export-r1.mp4'); const r2 = await exportOf('rel-R', 'export-r2.mp4'), r2Url = getExportStatus(r2).downloadUrl!;
    revoked.length = 0;
    await exportOf('rel-R', 'export-r3.mp4');
    expect(revoked).toEqual([r2Url]);
  });
  it('a newer export of the same project that fails releases nothing', async () => {
    const s1 = await exportOf('rel-S', 'export-s1.mp4'), s1Url = getExportStatus(s1).downloadUrl!;
    run.mockRejectedValueOnce(new Error('boom'));
    const s2 = startExport({ store: {}, doc: { id: 'rel-S' } } as never);
    expect((await awaitExport(s2)).status).toBe('failed');
    expect(revoked).toEqual([]); expect(getExportStatus(s1).downloadUrl).toBe(s1Url);
  });
  it('a memory export is released the same way (its URL revoked), with no file to sweep', async () => {
    const m1 = await exportOf('rel-M', 'export-m1.mp4', 'memory'), m1Url = getExportStatus(m1).downloadUrl!;
    await exportOf('rel-M', 'export-m2.mp4', 'memory');
    expect(revoked).toEqual([m1Url]); expect(getExportStatus(m1)).toMatchObject({ status: 'completed' }); expect(getExportStatus(m1).downloadUrl).toBeUndefined();
    // Lane C ruling (gap 2): the memory blob is dropped from the job; the agent row's fileSizeBytes is unchanged.
    expect(getExportStatus(m1).result!.blob).toBeUndefined();
    expect(exportStatus({ renderId: m1 })).toMatchObject({ status: 'completed', downloadUrl: null, fileSizeBytes: 8 });
  });
});
