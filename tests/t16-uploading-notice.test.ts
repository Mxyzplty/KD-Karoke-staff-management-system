// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 B: ASSETS_STILL_UPLOADING gives an 8000 ms notice in place of the failure dialog (apps/web/src/editor/export-job.tsx
// trackExport), for a UI and an agent export alike; there is no automatic retry. awaitExport / startExport are stubs. Oracles:
//   "lane A (08:21)" = lane R's stored client (C l.11464 ufr @187575, syncing @68169): an 8000 ms notice with the count of clips still
//                      uploading and their comma-separated names; no auto-retry. The words are our own (clean room).
//   "D26 (W10)"      = the names come from the precheck's data.names (export/prep.ts), so a name with a comma is still one clip.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { ExportFailed, UPLOADING_NOTICE_MS, trackExport } from '../apps/web/src/editor/export-job';
import { ExportError, classifyExportError } from '../apps/web/src/export/errors';

const dialog = () => renderToStaticMarkup(createElement(ExportFailed));
const flush = () => new Promise(r => setTimeout(r, 0));
const settles = new Map<string, (s: ExportStatus) => void>();
const end = async (id: string, st: Partial<ExportStatus>) => { settles.get(id)!(st as ExportStatus); await flush(); };
/** The failure as the precheck throws it (prep.ts) and index.ts stores it (classifyExportError). */
const uploading = (names: string[]) => ({ status: 'failed', error: classifyExportError(new ExportError('ASSETS_STILL_UPLOADING', `SYNCING_ASSETS: ${names.join(', ')}`, { names })) }) as never;

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify]) f.mockReset();
  exportApi.awaitExport.mockImplementation((id: string) => new Promise<ExportStatus>(r => { settles.set(id, r); }));
});
afterEach(async () => { trackExport('reset', () => undefined).start('reset'); await end('reset', { status: 'failed', error: classifyExportError(new ExportError('USER_CANCELLED', 'x')) }); vi.unstubAllGlobals(); });

describe('ASSETS_STILL_UPLOADING: an 8000 ms notice, no dialog (lane A, 08:21)', () => {
  it('the notice lasts 8000 ms', () => { expect(UPLOADING_NOTICE_MS).toBe(8000); });
  it('one clip: the count, the name, and to export again once it has arrived; no dialog', async () => {
    trackExport('T', () => undefined).start('u-1'); await end('u-1', uploading(['Intro.mp4']));
    expect(dialog()).toBe('');
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith('1 clip is still uploading: Intro.mp4. Export again once it has finished uploading.', { ms: 8000 });
  });
  it('three clips: the count and the comma-separated names; a name with a comma is one clip', async () => {
    trackExport('T', () => undefined).start('u-3'); await end('u-3', uploading(['a.mp4', 'b, final.mov', 'c.png']));
    expect(dialog()).toBe('');
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith('3 clips are still uploading: a.mp4, b, final.mov, c.png. Export again once they have finished uploading.', { ms: 8000 });
  });
  it('an agent export gets the same notice, no dialog', async () => {
    trackExport('Agent', undefined, { modal: false }).start('u-a'); await end('u-a', uploading(['a.mp4', 'b.mp4']));
    expect(dialog()).toBe('');
    expect(ui.notify).toHaveBeenCalledExactlyOnceWith('2 clips are still uploading: a.mp4, b.mp4. Export again once they have finished uploading.', { ms: 8000 });
  });
  it('no automatic retry: nothing is started again, not even after the notice has gone', async () => {
    vi.useFakeTimers();
    try {
      const retry = vi.fn();
      trackExport('T', retry).start('u-r');
      settles.get('u-r')!(uploading(['a.mp4']) as ExportStatus); await vi.advanceTimersByTimeAsync(20_000);
      expect(retry).not.toHaveBeenCalled(); expect(exportApi.startExport).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it('other codes keep the dialog and give no notice', async () => {
    trackExport('T', () => undefined).start('u-o'); await end('u-o', { status: 'failed', error: classifyExportError(Object.assign(new Error('x'), { code: 'ENCODE_ERROR' })) });
    expect(dialog()).toContain('data-code="ENCODE_ERROR"'); expect(ui.notify).not.toHaveBeenCalled();
  });
});
