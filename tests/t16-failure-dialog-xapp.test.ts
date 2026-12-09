// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10, the failure dialog toward Xapp parity (apps/web/src/editor/export-job.tsx ExportFailed / trackExport), rendered to static
// HTML; awaitExport / startExport are stubs. Oracles:
//   "lane A (07:58)" = lane R's stored client (C l.11468, l.11464): the dialog has no "Try again" and shows no code; "Save to a file"
//                      only for STORAGE_QUOTA / OUTPUT_STREAM_FAILED where the save picker exists; Close always; an agent-started failure
//                      opens the same dialog (no notice); UNKNOWN shows the original error text, else "Export failed. Please try again.".
//   "lane C rulings" = canRetry = kind !== 'our_bug' (EC §12 l.315, RX l.39); the button closes the dialog, then retries (Xapp's order);
//                      an agent failure offers "Save to a file" too (its retry is W16's, agent/export.ts).
//   "D26 (W10)"      = accepted picks: an export with no retry has no "Save to a file"; an agent failure leaves an open user failure
//                      dialog (and its retry) alone and opens over an open success modal.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { ExportFailed, ExportSuccess, launchExport, trackExport, useExportJob } from '../apps/web/src/editor/export-job';
import { classifyExportError } from '../apps/web/src/export/errors';

const ENTITIES: Record<string, string> = { '&#x27;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean).map(s => s.replace(/&#x27;|&quot;|&lt;|&gt;|&amp;/g, e => ENTITIES[e]));
const dialog = () => renderToStaticMarkup(createElement(ExportFailed)), success = () => renderToStaticMarkup(createElement(ExportSuccess));
/** The action row's buttons (the heading's × is the Dialog's own). */
const buttons = (html: string) => [...(/<div class="dialog-actions">(.*?)<\/div>/.exec(html)?.[1] ?? '').matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map(m => m[1]);
const flush = () => new Promise(r => setTimeout(r, 0));
const settles = new Map<string, (s: ExportStatus) => void>();
const end = async (id: string, st: Partial<ExportStatus>) => { settles.get(id)!(st as ExportStatus); await flush(); };
const failure = (code: string, detail = `detail of ${code}`) => ({ status: 'failed', error: classifyExportError(Object.assign(new Error(detail), { code })) }) as never;
const done = (filename: string, url: string) => ({ status: 'completed', downloadUrl: url, result: { filename, frames: 30, fps: 30, blob: new Blob([new Uint8Array(4)]), messages: [] } }) as never;
const user = (id: string, retry: () => void = () => undefined) => trackExport('User', retry).start(id);
const agent = (id: string) => trackExport('Agent', undefined, { modal: false }).start(id);
const handle = { name: 'chosen.mp4', createWritable: async () => new WritableStream() };
const PICKER = async () => handle;
type El = { type?: unknown; props?: { children?: unknown; onClick?: () => void } };
/** Clicks the dialog's own button: ExportFailed is called as a function (the store hook is mocked) and the button's onClick is run. */
function click(label: string) {
  const find = (n: unknown): El | undefined => {
    if (!n || typeof n !== 'object') return undefined;
    if (Array.isArray(n)) { for (const c of n) { const f = find(c); if (f) return f; } return undefined; }
    const e = n as El;
    if (e.type === 'button' && e.props?.children === label) return e;
    return find(e.props?.children); // Dialog's children are its props: it is not called
  };
  const b = find(ExportFailed());
  if (!b) throw new Error(`no button ${label}`);
  b.props!.onClick!();
}

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify]) f.mockReset();
  exportApi.awaitExport.mockImplementation((id: string) => new Promise<ExportStatus>(r => { settles.set(id, r); }));
});
// Every row starts with a UI job, whose start clears what the row before left open.
afterEach(async () => { user('reset'); await end('reset', failure('USER_CANCELLED')); vi.unstubAllGlobals(); });

describe('the buttons and the code line (lane A, 07:58)', () => {
  it.each(['ENCODE_ERROR', 'DECODE_ERROR', 'OOM', 'UNRESOLVED_MEDIA', 'STORAGE_QUOTA', 'UNKNOWN'])('%s without a picker: Close only, no "Try again", no code shown', async code => {
    user(`b-${code}`); await end(`b-${code}`, failure(code, 'boom')); // a detail without the code: UNKNOWN shows its detail
    const html = dialog();
    expect(buttons(html)).toEqual(['Close']);
    expect(text(html).join(' ')).not.toMatch(/Error code|Try again/);
    expect(text(html).join(' ')).not.toContain(code);
  });
  it.each(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'])('%s with a picker: Close and "Save to a file", nothing else', async code => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    user(`s-${code}`); await end(`s-${code}`, failure(code));
    expect(buttons(dialog())).toEqual(['Close', 'Save to a file']);
  });
  it.each(['ENCODE_ERROR', 'AUDIO_FAILED', 'UNKNOWN'])('%s with a picker: Close only', async code => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    user(`p-${code}`); await end(`p-${code}`, failure(code));
    expect(buttons(dialog())).toEqual(['Close']);
  });
  it('"Save to a file" closes the dialog, then runs the retry (a retry that does not close it itself; lane C ruling)', async () => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    let openAtRetry: unknown = 'not run';
    const retry = vi.fn(() => { openAtRetry = useExportJob().failed; });
    user('r-1', retry); await end('r-1', failure('STORAGE_QUOTA'));
    click('Save to a file');
    expect(retry).toHaveBeenCalledTimes(1); expect(retry).toHaveBeenCalledWith(); expect(openAtRetry).toBeNull();
    expect(dialog()).toBe('');
  });
  it('a UI export: cancelling the picker after "Save to a file" leaves no failure dialog open and starts nothing', async () => {
    const picker = vi.fn(async () => { throw Object.assign(new Error('AbortError'), { name: 'AbortError' }); });
    vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({}), estimate: async () => ({ quota: 1000, usage: 0 }) } });
    vi.stubGlobal('showSaveFilePicker', picker);
    exportApi.startExport.mockReturnValueOnce('c-1');
    await launchExport({ store: {} as never, doc: {} as never, title: 'T' }, { estimate: 100, suggestedName: 'a.mp4' });
    await end('c-1', failure('STORAGE_QUOTA'));
    click('Save to a file'); await flush();
    expect(picker).toHaveBeenCalledTimes(1); expect(exportApi.startExport).toHaveBeenCalledTimes(1); expect(dialog()).toBe('');
  });
  it('canRetry false (an our_bug kind) on a write code: no "Save to a file" (EC §12 l.315, RX l.39)', async () => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    user('k-1'); await end('k-1', { status: 'failed', error: { code: 'STORAGE_QUOTA', category: 'system_error', kind: 'our_bug', message: 'full', detail: 'full' } } as never);
    expect(buttons(dialog())).toEqual(['Close']);
  });
});

describe('the body text (lane A, 07:58)', () => {
  it('UNKNOWN shows the original error text, not the row text', async () => {
    user('u-1'); await end('u-1', failure('UNKNOWN', 'Something broke in the muxer'));
    const t = text(dialog());
    expect(t).toContain('Something broke in the muxer'); expect(t).not.toContain(classifyExportError(new Error('')).message);
  });
  it('UNKNOWN with an empty original text: "Export failed. Please try again."', async () => {
    user('u-2'); await end('u-2', failure('UNKNOWN', ''));
    expect(text(dialog())).toContain('Export failed. Please try again.');
  });
  // Review r3 R3-4 (lane C): a non-Error throwable showed String(error), e.g. "[object Object]". Review r4 R4-2: a thrown string has no
  // .message, so it gets the fallback too (Xapp reads error.message; getExportStatus says 'Unknown error').
  it.each([
    ['a thrown non-empty string gets the fallback (R4-2)', 'the muxer gave up', 'Export failed. Please try again.'],
    ['a thrown object gets the fallback, not "[object Object]"', { reason: 'x' }, 'Export failed. Please try again.'],
    ['a thrown number gets the fallback', 42, 'Export failed. Please try again.'],
    ['a thrown empty string gets the fallback', '', 'Export failed. Please try again.'],
    ['a thrown null gets the fallback', null, 'Export failed. Please try again.'],
  ])('UNKNOWN: %s (review r3 R3-4)', async (_, thrown, shown) => {
    user('u-4'); await end('u-4', { status: 'failed', error: classifyExportError(thrown) });
    const p = /<p data-testid="export-error"[^>]*>([^<]*)<\/p>/.exec(dialog())?.[1];
    expect(p).toBe(shown);
  });
  // Lane R (C l.11464 yfe @41313): a thrown string is still classified by its own text; only its detail is gone (R4-2). An object's string
  // message shows for UNKNOWN only (the D26 pick); a known code shows its fixed text.
  it.each([
    ['a thrown string that matches a pattern gets that code\'s fixed text', 'the render timed out', 'TIMEOUT'],
    ['an object with a string message and no code: UNKNOWN shows the message', { message: 'worker said no' }, 'UNKNOWN'],
    ['an object with a known code and a message: the code\'s fixed text', { code: 'ENCODE_ERROR', message: 'raw encoder text' }, 'ENCODE_ERROR'],
  ])('%s (lane R, R4-2)', async (_, thrown, code) => {
    user('u-5'); await end('u-5', { status: 'failed', error: classifyExportError(thrown) });
    const m = /<p data-testid="export-error" data-code="([^"]*)"[^>]*>([^<]*)<\/p>/.exec(dialog());
    expect(m?.[1]).toBe(code);
    expect(m?.[2]).toBe(code === 'UNKNOWN' ? 'worker said no' : classifyExportError(Object.assign(new Error('x'), { code })).message);
  });
  it('a known code keeps its §12 text, not the original text', async () => {
    user('u-3'); await end('u-3', failure('ENCODE_ERROR', 'raw encoder text'));
    const t = text(dialog());
    expect(t).toContain(classifyExportError(Object.assign(new Error('x'), { code: 'ENCODE_ERROR' })).message); expect(t).not.toContain('raw encoder text');
  });
});

describe('an agent-started failure opens the same dialog (lane A, 07:58)', () => {
  it.each(['ENCODE_ERROR', 'UNRESOLVED_MEDIA', 'UNKNOWN'])('%s: the dialog with its text, no notice', async code => {
    agent(`a-${code}`); await end(`a-${code}`, failure(code, 'agent original text'));
    const html = dialog();
    expect(html).toContain(`data-code="${code}"`); expect(buttons(html)).toEqual(['Close']);
    expect(text(html)).toContain(code === 'UNKNOWN' ? 'agent original text' : classifyExportError(Object.assign(new Error('x'), { code })).message);
    expect(ui.notify).not.toHaveBeenCalled();
  });
  it('STORAGE_QUOTA with a picker and no retry: the dialog, Close only (D26 W10)', async () => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    agent('a-q'); await end('a-q', failure('STORAGE_QUOTA'));
    expect(buttons(dialog())).toEqual(['Close']); expect(ui.notify).not.toHaveBeenCalled();
  });
  it.each(['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'])('%s with a picker and the agent\'s retry (W16): "Save to a file", which closes the dialog and runs the retry', async code => {
    vi.stubGlobal('showSaveFilePicker', PICKER);
    const retry = vi.fn();
    trackExport('Agent', retry, { modal: false }).start(`a-r-${code}`); await end(`a-r-${code}`, failure(code));
    expect(buttons(dialog())).toEqual(['Close', 'Save to a file']);
    click('Save to a file');
    expect(dialog()).toBe(''); expect(retry).toHaveBeenCalledTimes(1); expect(ui.notify).not.toHaveBeenCalled();
  });
  it.each(['USER_CANCELLED', 'SUPERSEDED'])('%s: no dialog, no notice', async code => {
    agent(`a-n-${code}`); await end(`a-n-${code}`, failure(code));
    expect(dialog()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('success opens nothing, as before', async () => {
    agent('a-ok'); await end('a-ok', done('Agent.mp4', 'blob:a'));
    expect(dialog()).toBe(''); expect(success()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('over the user\'s open success modal: the modal stays and the failure dialog opens (D26 W10)', async () => {
    user('m-1'); await end('m-1', done('User.mp4', 'blob:u'));
    agent('m-a'); await end('m-a', failure('ENCODE_ERROR'));
    expect(success()).toContain('User.mp4'); expect(dialog()).toContain('data-code="ENCODE_ERROR"');
  });
  it('over the user\'s open failure dialog: the user\'s dialog and its retry stay (D26 W10, F12)', async () => {
    const retry = vi.fn();
    user('f-1', retry); await end('f-1', failure('STORAGE_QUOTA'));
    agent('f-a'); await end('f-a', failure('ENCODE_ERROR'));
    expect(dialog()).toContain('data-code="STORAGE_QUOTA"'); expect(useExportJob().failed!.retry).toBe(retry);
  });
});
