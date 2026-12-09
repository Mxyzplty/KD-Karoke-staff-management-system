// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b, review r1 F9 × F12: the export the open success modal shows is not released while the modal is open
// (apps/web/src/editor/export-job.tsx holds it, apps/web/src/export/index.ts releaseExport defers). An agent export of the same project
// that completes over the modal releases the older export only once the modal closes. runExport is a stub; the real job module and
// editor tracker run. Oracle:
//   "D26 (lane C ruling, gap 1)" = never release an export while the open success modal shows it; the release runs when it closes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
vi.mock('../apps/web/src/export/job', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/job')>()), recordExport: async () => undefined }));
vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));

import { awaitExport, getExportStatus, startExport } from '../apps/web/src/export/index';
import { closeSuccess, trackExport, useExportJob } from '../apps/web/src/editor/export-job';

const resultOf = (name: string) => ({ blob: new Blob([new Uint8Array(8)]), filename: name, frames: 30, fps: 30, size: { width: 640, height: 360 }, codec: 'avc1', messages: [], sink: 'memory' });
let urls = 0;
const revoked: string[] = [];
const tick = () => new Promise(r => setTimeout(r, 0));
/** One tracked export of `project` to its end: a UI export (modal) or an agent export (modal false). */
async function exportOf(project: string, name: string, modal: boolean) {
  run.mockResolvedValueOnce(resultOf(name));
  const job = trackExport(name, modal ? () => undefined : undefined, { modal });
  const id = startExport({ store: {}, doc: { id: project }, onProgress: job.progress } as never);
  job.start(id);
  expect((await awaitExport(id)).status).toBe('completed'); await tick();
  return id;
}

beforeEach(() => {
  run.mockReset(); revoked.length = 0; vi.stubGlobal('addEventListener', vi.fn()); vi.stubGlobal('removeEventListener', vi.fn());
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:h${++urls}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(u => { revoked.push(u); });
});
afterEach(() => { closeSuccess(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('the success modal holds its export from release (review r1 F9 × F12, D26 lane C)', () => {
  it('an agent export of the same project completes over the open modal: the link stays valid; closing the modal releases the older export', async () => {
    const user = await exportOf('hold-P', 'User.mp4', true), url = getExportStatus(user).downloadUrl!;
    expect(useExportJob().finished).toMatchObject({ id: user, downloadUrl: url });
    const agent = await exportOf('hold-P', 'Agent.mp4', false);
    expect(useExportJob().finished).toMatchObject({ id: user, downloadUrl: url }); // F12: the modal stays
    expect(revoked).toEqual([]); expect(getExportStatus(user).downloadUrl).toBe(url); expect(getExportStatus(user).result!.blob.size).toBe(8);
    closeSuccess();
    expect(revoked).toEqual([url]); expect(getExportStatus(user).downloadUrl).toBeUndefined();
    expect(getExportStatus(user).result!.blob).toBeUndefined(); expect(getExportStatus(user).fileSizeBytes).toBe(8);
    expect(getExportStatus(agent).downloadUrl).toBeDefined(); // the newer one is live
  });
  it('closing a modal whose export no newer one replaced releases nothing', async () => {
    const user = await exportOf('hold-Q', 'Q.mp4', true), url = getExportStatus(user).downloadUrl!;
    closeSuccess();
    expect(revoked).toEqual([]); expect(getExportStatus(user).downloadUrl).toBe(url);
  });
  it('a newer UI export of the same project replaces the modal: the older is released at its completion, the new modal holds the newer', async () => {
    const first = await exportOf('hold-R', 'R1.mp4', true), firstUrl = getExportStatus(first).downloadUrl!;
    const second = await exportOf('hold-R', 'R2.mp4', true), secondUrl = getExportStatus(second).downloadUrl!;
    expect(revoked).toEqual([firstUrl]); expect(useExportJob().finished).toMatchObject({ id: second, downloadUrl: secondUrl });
  });
});
