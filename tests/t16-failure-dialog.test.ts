// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 (A20, R2, R6, R7): the failure dialog for every export failure code (apps/web/src/editor/export-job.tsx ExportFailed),
// rendered to static HTML without a browser; awaitExport / startExport are stubs, the store is driven through trackExport and
// launchExport. Oracles:
//   "EC §12" = error codes §12 l.39 and l.315: the export dialog shows {kind, code, message, canRetry}; retry and user_fixable allow a
//              retry, our_bug does not. The texts are errors.ts EXPORT_FAILURES (the §12 table), checked here row by row; the precheck
//              rows (l.319, l.320, l.323) name the items and files, taken from the detail (lane C ruling, 15 Nov), else the row text.
//   "§7"     = findings §7 step 2: STORAGE_QUOTA / OUTPUT_STREAM_FAILED, where the save picker exists, offer retrying to a file.
//   "D26"    = lane C rulings (15 Nov): the title "Export failed", "Error code: X", "Try again" and "Close" are own words; USER_CANCELLED
//              and SUPERSEDED open no dialog; an agent export (no retry) keeps the "Export failed: <text>" notice.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { ExportFailed, NO_DIALOG, launchExport, trackExport, useExportJob } from '../apps/web/src/editor/export-job';
import { EXPORT_FAILURES, classifyExportError } from '../apps/web/src/export/errors';

const ENTITIES: Record<string, string> = { '&#x27;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean).map(s => s.replace(/&#x27;|&quot;|&lt;|&gt;|&amp;/g, e => ENTITIES[e]));
const dialog = () => renderToStaticMarkup(createElement(ExportFailed));
const flush = () => new Promise(r => setTimeout(r, 0));
let settle: (s: ExportStatus) => void;
/** The failure the job reports for a code: the classifier's output, as index.ts stores it. */
const failure = (code: string) => classifyExportError(Object.assign(new Error(`detail of ${code}`), { code }));
const fail = async (code: string) => { settle({ status: 'failed', error: failure(code) } as never); await flush(); };
const handle = { name: 'chosen.mp4', createWritable: async () => new WritableStream() };
const WRITE = ['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'];

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify]) f.mockReset();
  exportApi.awaitExport.mockImplementation(() => new Promise<ExportStatus>(r => { settle = r; }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const rows = [...EXPORT_FAILURES.filter(r => !NO_DIALOG.includes(r.code)).map(r => ({ code: r.code, kind: r.kind, text: r.text })),
  { code: 'UNKNOWN', kind: 'our_bug', text: failure('UNKNOWN').message }];

describe('every code but a cancel or a supersede opens the dialog (EC §12, D26)', () => {
  it('the walk covers the whole table: 28 codes + the 5 T05 font codes, plus UNKNOWN, minus the 2 without a dialog', () => {
    expect(EXPORT_FAILURES.filter(r => !r.code.startsWith('FONT_'))).toHaveLength(28); // 27 §12 codes + INVALID_RANGE (D26, lane C 15 Nov); + UNKNOWN
    expect(rows).toHaveLength(33 - 2 + 1);
  });
  it.each(rows)('$code ($kind): title, §12 text, code, "Try again" iff kind ≠ our_bug, no "Save to a file" without a picker', async row => {
    trackExport('T', () => undefined).start(`r-${row.code}`);
    await fail(row.code);
    const html = dialog(), t = text(html);
    expect(t).toContain('Export failed'); expect(t).toContain(row.text); expect(t).toContain(`Error code: ${row.code}`); expect(t).toContain('Close');
    expect(html).toContain(`data-code="${row.code}"`); expect(html).toContain(`data-kind="${row.kind}"`);
    expect(t.includes('Try again')).toBe(row.kind !== 'our_bug');
    expect(t).not.toContain('Save to a file');
    expect(html).not.toContain(`detail of ${row.code}`); // the raw detail is not the dialog's text
    expect(ui.notify).not.toHaveBeenCalled();
  });
  it.each(WRITE)('%s with a save picker: "Save to a file" (primary) and "Try again" (§7, EC §12)', async code => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T', () => undefined).start(`r-p-${code}`);
    await fail(code);
    const html = dialog(), t = text(html);
    expect(t).toContain('Save to a file'); expect(t).toContain('Try again');
    expect(html).toMatch(/<button class="primary">Save to a file<\/button>/); expect(html).toMatch(/<button>Try again<\/button>/);
  });
  it.each(['ENCODE_ERROR', 'UNRESOLVED_MEDIA'])('%s with a save picker: no "Save to a file" (only the write codes, §7)', async code => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('T', () => undefined).start(`r-q-${code}`);
    await fail(code);
    expect(text(dialog())).not.toContain('Save to a file');
  });
});

describe('precheck dialogs name the items and files (EC §12 l.319, l.320, l.323; lane C ruling 15 Nov)', () => {
  const named = (code: string, detail: string) => classifyExportError(Object.assign(new Error(detail), { code }));
  it.each([
    ['UNRESOLVED_MEDIA', 'Reconnect or re-add the media for Intro, B-roll before exporting.', 'Reconnect or re-add the media for Intro, B-roll before exporting.'],
    ['LOCAL_STORAGE_UNAVAILABLE', 'Browser storage could not read a.mp4. Reopen the project and retry before relinking these files.', 'Browser storage could not read a.mp4. Reopen the project and retry before relinking these files.'],
    ['MISSING_LOCAL_FILES', "MISSING_LOCAL_FILES: a.mp4 isn't on this device — re-add it and export again.", "a.mp4 isn't on this device — re-add it and export again."],
    ['MISSING_LOCAL_FILES', "MISSING_LOCAL_FILES: a.mp4, b.png aren't on this device — re-add them and export again.", "a.mp4, b.png aren't on this device — re-add them and export again."],
  ])('%s: the dialog shows the detail with its names', async (code, detail, shown) => {
    trackExport('T', () => undefined).start(`r-named-${code}-${detail.length}`);
    settle({ status: 'failed', error: named(code, detail) } as never); await flush();
    const t = text(dialog());
    expect(t).toContain(shown); expect(t).not.toContain(named(code, detail).message);
    expect(t.join(' ')).not.toContain('MISSING_LOCAL_FILES:');
  });
  it.each(['UNRESOLVED_MEDIA', 'LOCAL_STORAGE_UNAVAILABLE', 'MISSING_LOCAL_FILES'])('%s with a detail without names: the row text', async code => {
    trackExport('T', () => undefined).start(`r-plain-${code}`);
    settle({ status: 'failed', error: named(code, 'something else') } as never); await flush();
    const t = text(dialog());
    expect(t).toContain(named(code, '').message); expect(t).not.toContain('something else');
  });
  it('another code keeps its row text even when the detail names a file', async () => {
    trackExport('T', () => undefined).start('r-named-other');
    settle({ status: 'failed', error: named('DECODE_ERROR', "a.mp4 isn't on this device — re-add it and export again.") } as never); await flush();
    expect(text(dialog())).toContain(failure('DECODE_ERROR').message);
  });
});

describe('no dialog (D26)', () => {
  it.each(NO_DIALOG)('%s: no dialog, no notice', async code => {
    trackExport('T', () => undefined).start(`r-n-${code}`);
    await fail(code);
    expect(dialog()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('NO_DIALOG is exactly USER_CANCELLED and SUPERSEDED', () => { expect(NO_DIALOG).toEqual(['USER_CANCELLED', 'SUPERSEDED']); });
  it('a superseded UI job: the newer job is tracked and the older end changes nothing', async () => {
    trackExport('One', () => undefined).start('r-old'); const settleOld = settle;
    trackExport('Two', () => undefined).start('r-new');
    settleOld({ status: 'failed', error: failure('SUPERSEDED') } as never); await flush();
    expect(dialog()).toBe(''); expect(useExportJob().running?.id).toBe('r-new'); expect(ui.notify).not.toHaveBeenCalled();
    await fail('USER_CANCELLED');
  });
});

describe('agent export (trackExport with no retry; D26: today\'s behaviour)', () => {
  it.each(['UNRESOLVED_MEDIA', 'ENCODE_ERROR', 'STORAGE_QUOTA', 'SUPERSEDED'])('%s: no dialog, the notice "Export failed: <§12 text>"', async code => {
    vi.stubGlobal('showSaveFilePicker', async () => handle);
    trackExport('Agent', undefined, { modal: false }).start(`r-a-${code}`);
    await fail(code);
    expect(dialog()).toBe(''); expect(ui.notify).toHaveBeenCalledExactlyOnceWith(`Export failed: ${failure(code).message}`);
  });
  it('USER_CANCELLED: nothing', async () => {
    trackExport('Agent', undefined, { modal: false }).start('r-a-c');
    await fail('USER_CANCELLED');
    expect(dialog()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
  });
});

describe('the dialog\'s retries through launchExport', () => {
  const options = { store: {} as never, doc: {} as never, title: 'T' };
  it('"Try again" (retry(false)) runs the export again without forcing the picker; "Save to a file" (retry(true)) forces it', async () => {
    const picker = vi.fn(async () => handle);
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 1000, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', picker);
    exportApi.startExport.mockReturnValueOnce('r-1').mockReturnValueOnce('r-2').mockReturnValueOnce('r-3');
    await launchExport(options, { estimate: 100, suggestedName: 'a.mp4' });
    await fail('STORAGE_QUOTA');
    useExportJob().failed!.retry(false); await flush();
    expect(dialog()).toBe(''); expect(picker).not.toHaveBeenCalled();
    expect(exportApi.startExport).toHaveBeenCalledTimes(2); expect(exportApi.startExport.mock.calls[1][0].handle).toBeNull();
    await fail('STORAGE_QUOTA');
    useExportJob().failed!.retry(true); await flush();
    expect(picker).toHaveBeenCalledTimes(1); expect(exportApi.startExport.mock.calls[2][0].handle).toBe(handle);
    await fail('USER_CANCELLED');
  });
});
