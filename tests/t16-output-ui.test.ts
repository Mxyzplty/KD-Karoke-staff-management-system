// SPDX-License-Identifier: AGPL-3.0-only
// T16 W4 failure dialog and launchExport (apps/web/src/editor/export-job.tsx) rendered to static HTML, without a browser. awaitExport /
// startExport / cancelExport are stubs; the module store is driven through trackExport / launchExport. Oracles:
//   "written-spec oracle" = findings §7 step 2 (`Xapp code-level findings (C).md` ~l.95-98): on STORAGE_QUOTA or OUTPUT_STREAM_FAILED, where the
//                           save picker exists, the failure dialog offers retrying to a file; a cancelled picker starts nothing; otherwise the
//                           picker's handle goes to startExport. A cancel (USER_CANCELLED) needs no notice.
//   "provisional (D26 default)" = the dialog title "Export failed" and the button text "Save to a file".
//   "lane A" = lane A (07:58, from Xapp's client): an export with no retry (an agent export) opens the same dialog, no notice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { ExportFailed, launchExport, trackExport, useExportJob } from '../apps/web/src/editor/export-job';

const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean);
const failed = () => renderToStaticMarkup(createElement(ExportFailed));
const flush = () => new Promise(r => setTimeout(r, 0));
let settle: (s: ExportStatus) => void;
const fail = async (code: string, message = 'msg') => { settle({ status: 'failed', error: { code, message } } as never); await flush(); };
const handle = { name: 'chosen.mp4', createWritable: async () => new WritableStream() };
const err = (name: string) => Object.assign(new Error(name), { name });

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify]) f.mockReset();
  exportApi.awaitExport.mockImplementation(() => new Promise<ExportStatus>(r => { settle = r; }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('ExportFailed (written-spec oracle: findings §7 step 2 (ii); texts provisional (D26 default))', () => {
  it.each(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'])('%s with a picker and a retry: dialog "Export failed", the message and "Save to a file"', async code => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T', () => undefined).start(`r-${code}`);
    await fail(code, 'The disk is full: x');
    const html = failed(), t = text(html);
    expect(t).toContain('Export failed'); expect(t).toContain('The disk is full: x'); expect(t).toContain('Save to a file'); expect(t).toContain('Close');
    expect(html).toContain(`data-code="${code}"`);
    expect(ui.notify).not.toHaveBeenCalled();
  });
  it('without a picker: the dialog without "Save to a file", not notified (T16 W10: error codes §12 l.39, l.315)', async () => {
    trackExport('T', () => undefined).start('r-nop');
    await fail('STORAGE_QUOTA', 'full');
    const t = text(failed());
    expect(t).toContain('Export failed'); expect(t).toContain('full'); expect(t).not.toContain('Save to a file'); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('another code (ENCODE_ERROR) with a picker: the dialog without "Save to a file", not notified (T16 W10: error codes §12 l.39, l.315)', async () => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T', () => undefined).start('r-enc');
    await fail('ENCODE_ERROR', 'bad');
    const t = text(failed());
    expect(t).toContain('Export failed'); expect(t).toContain('bad'); expect(t).not.toContain('Save to a file'); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('a retry code with no retry callback: the dialog without "Save to a file", not notified (lane A)', async () => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T').start('r-nor');
    await fail('STORAGE_QUOTA', 'full');
    const t = text(failed());
    expect(t).toContain('full'); expect(t).not.toContain('Save to a file'); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('USER_CANCELLED: nothing shown, nothing notified', async () => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T', () => undefined).start('r-can');
    await fail('USER_CANCELLED', 'cancelled');
    expect(failed()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
  });
});

describe('launchExport (written-spec oracle: findings §7 step 2 (i))', () => {
  const options = { title: 'T', doc: { id: 'd' } } as never;
  it('a cancelled picker resolves false and starts nothing', async () => {
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 0, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', async () => { throw err('AbortError'); });
    expect(await launchExport(options, { estimate: 100, suggestedName: 'a.mp4' })).toBe(false);
    expect(exportApi.startExport).not.toHaveBeenCalled();
  });
  it("the picker's handle goes to startExport, and the job is tracked", async () => {
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 0, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    exportApi.startExport.mockReturnValue('r-launch');
    expect(await launchExport(options, { estimate: 100, suggestedName: 'a.mp4' })).toBe(true);
    expect(exportApi.startExport).toHaveBeenCalledTimes(1);
    expect(exportApi.startExport.mock.calls[0][0]).toMatchObject({ title: 'T', handle });
    expect(exportApi.awaitExport).toHaveBeenCalledWith('r-launch');
    await fail('USER_CANCELLED');
  });
  it('OPFS with room and no force: starts with a null handle and never asks', async () => {
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 1000, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', picker);
    exportApi.startExport.mockReturnValue('r-room');
    expect(await launchExport(options, { estimate: 100, suggestedName: 'a.mp4' })).toBe(true);
    expect(picker).not.toHaveBeenCalled();
    expect(exportApi.startExport.mock.calls[0][0].handle).toBeNull();
    await fail('USER_CANCELLED');
  });
  it('the dialog\'s "Save to a file" retry runs the export again with the picker forced', async () => {
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 1000, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', picker);
    exportApi.startExport.mockReturnValueOnce('r-first').mockReturnValueOnce('r-second');
    await launchExport(options, { estimate: 100, suggestedName: 'a.mp4' });
    expect(picker).not.toHaveBeenCalled();
    await fail('STORAGE_QUOTA', 'full');
    expect(text(failed())).toContain('Save to a file');
    useExportJob().failed!.retry!(); // the dialog button's onClick
    await flush();
    expect(failed()).toBe('');
    expect(picker).toHaveBeenCalledTimes(1);
    expect(exportApi.startExport.mock.calls[1][0].handle).toBe(handle);
    await fail('USER_CANCELLED');
  });
});
