// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 A: MISSING_LOCAL_FILES opens the relink dialog in place of the failure dialog (apps/web/src/editor/export-job.tsx
// RelinkDialog), one missing file at a time, built on media/ingest relinkOriginal and media-ui useFilePick (both stubbed here). The
// dialog is rendered to static HTML; its buttons' onClick handlers are run from the element tree. Oracles:
//   "lane A (08:21)" = lane R's stored client (C l.11464 ufr @187575, IWe @189324): the dialog names the current file, shows i of n, says
//                      the local original is missing, asks for the same original and says its size is checked; Locate and Skip; one file
//                      at a time. Opened on EVERY MISSING_LOCAL_FILES failure, one dialog at a time, never twice (Xapp opens it only the
//                      first time per mounted panel: a deliberate difference, so no failure is silent). Own words (clean room).
//   "lane R (a5)"    = Skip moves to the next file, or closes after the last; after the last file nothing retries the export.
//   "D26 (W10)"      = a failure without the precheck's data (assetIds) keeps the failure dialog; a mismatch shows its error and stays on
//                      the file; a cancelled pick stays on the file.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));
const media = vi.hoisted(() => ({ relinkOriginal: vi.fn(), pick: vi.fn(), store: { tag: 'projectStore' } }));
vi.mock('../apps/web/src/media/ingest', () => ({ relinkOriginal: media.relinkOriginal }));
vi.mock('../apps/web/src/media-ui', () => ({ useFilePick: () => ({ pick: media.pick, element: null }) }));
vi.mock('../apps/web/src/store/database', () => ({ projectStore: media.store }));

import { ExportFailed, trackExport, useExportJob } from '../apps/web/src/editor/export-job';
import { ExportError, classifyExportError } from '../apps/web/src/export/errors';
import { mediaError } from '../apps/web/src/media/codes';

const ENTITIES: Record<string, string> = { '&#x27;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean).map(s => s.replace(/&#x27;|&quot;|&lt;|&gt;|&amp;/g, e => ENTITIES[e]));
const html = () => renderToStaticMarkup(createElement(ExportFailed));
const relinkOf = (h: string) => /<dialog aria-label="Relink missing file"/.test(h);
const failedOf = (h: string) => /<dialog aria-label="Export failed"/.test(h);
const flush = () => new Promise(r => setTimeout(r, 0));
const settles = new Map<string, (s: ExportStatus) => void>();
const end = async (id: string, st: Partial<ExportStatus>) => { settles.get(id)!(st as ExportStatus); await flush(); };
/** The failure as prep.ts throws it and index.ts stores it. */
const missing = (ids: string[], names: string[]) => ({ status: 'failed', error: classifyExportError(new ExportError('MISSING_LOCAL_FILES', `MISSING_LOCAL_FILES: ${names.join(', ')} aren't on this device — re-add them and export again.`, { assetIds: ids, names })) }) as never;
const file = (name: string) => new File([new Uint8Array(3)], name);

type El = { type?: unknown; props?: { children?: unknown; onClick?: () => void; disabled?: boolean } };
/** Runs a dialog button's onClick: the rendered tree is walked without calling Dialog (its children are its props). */
function click(label: string) {
  const find = (n: unknown): El | undefined => {
    if (!n || typeof n !== 'object') return undefined;
    if (Array.isArray(n)) { for (const c of n) { const f = find(c); if (f) return f; } return undefined; }
    const e = n as El;
    if (e.type === 'button' && e.props?.children === label) return e;
    if (typeof e.type === 'function' && e.type !== ExportFailed && (e.type as { name?: string }).name !== 'Dialog') return find((e.type as (p: unknown) => unknown)(e.props));
    return find(e.props?.children);
  };
  const b = find(ExportFailed());
  if (!b) throw new Error(`no button ${label}`);
  b.props!.onClick!();
}
const user = (id: string, retry: () => void = () => undefined) => trackExport('User', retry).start(id);

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify, media.relinkOriginal, media.pick]) f.mockReset();
  exportApi.awaitExport.mockImplementation((id: string) => new Promise<ExportStatus>(r => { settles.set(id, r); }));
  media.relinkOriginal.mockResolvedValue({});
});
afterEach(async () => {
  // Close what a row left open: Skip through any relink dialog, then a UI start clears a failure dialog.
  for (let i = 0; i < 5 && useExportJob().relink; i++) click('Skip');
  user('reset'); await end('reset', { status: 'failed', error: classifyExportError(new ExportError('USER_CANCELLED', 'x')) });
  vi.unstubAllGlobals();
});

describe('MISSING_LOCAL_FILES opens the relink dialog (lane A, 08:21)', () => {
  it('in place of the failure dialog: the first file, 1 of 2, the missing original, the same original asked for, the size check', async () => {
    user('m-1'); await end('m-1', missing(['a1', 'a2'], ['Intro.mp4', 'B-roll.mov']));
    const h = html(), t = text(h);
    expect(relinkOf(h)).toBe(true); expect(failedOf(h)).toBe(false);
    expect(t).toContain('Intro.mp4'); expect(t).not.toContain('B-roll.mov'); expect(t).toContain('File 1 of 2');
    expect(t).toContain("The original file isn't on this device."); expect(t).toContain('Choose the same original file. Its size is checked before it is linked again.');
    expect(h).toMatch(/<button[^>]*>Skip<\/button>/); expect(h).toMatch(/<button class="primary"[^>]*>Locate file<\/button>/);
    expect(ui.notify).not.toHaveBeenCalled();
  });
  it('Locate: the picked file is relinked to the current asset (relinkOriginal), then the next file shows', async () => {
    user('m-2'); await end('m-2', missing(['a1', 'a2'], ['Intro.mp4', 'B-roll.mov']));
    const f = file('Intro.mp4'); media.pick.mockResolvedValueOnce(f);
    click('Locate file'); await flush();
    expect(media.pick).toHaveBeenCalledTimes(1); expect(media.relinkOriginal).toHaveBeenCalledExactlyOnceWith(media.store, 'a1', f);
    const t = text(html()); expect(t).toContain('B-roll.mov'); expect(t).toContain('File 2 of 2');
  });
  it('a cancelled pick stays on the file and relinks nothing (D26 W10)', async () => {
    user('m-3'); await end('m-3', missing(['a1'], ['Intro.mp4']));
    media.pick.mockResolvedValueOnce(null);
    click('Locate file'); await flush();
    expect(media.relinkOriginal).not.toHaveBeenCalled(); expect(text(html())).toContain('File 1 of 1');
  });
  it('a different file (WORKSPACE_ORIGINAL_MISMATCH): its error shows and the dialog stays on the file (D26 W10)', async () => {
    user('m-4'); await end('m-4', missing(['a1', 'a2'], ['Intro.mp4', 'B-roll.mov']));
    media.pick.mockResolvedValueOnce(file('other.mp4')); media.relinkOriginal.mockRejectedValueOnce(mediaError('WORKSPACE_ORIGINAL_MISMATCH'));
    click('Locate file'); await flush();
    const t = text(html());
    expect(t).toContain('Intro.mp4'); expect(t).toContain('File 1 of 2'); expect(t).toContain(mediaError('WORKSPACE_ORIGINAL_MISMATCH').message);
  });
  it('Skip moves to the next file and closes after the last; nothing retries the export (lane R a5)', async () => {
    const retry = vi.fn();
    user('m-5', retry); await end('m-5', missing(['a1', 'a2'], ['Intro.mp4', 'B-roll.mov']));
    click('Skip'); expect(text(html())).toContain('File 2 of 2');
    click('Skip'); expect(html()).toBe('');
    await flush(); expect(retry).not.toHaveBeenCalled(); expect(exportApi.startExport).not.toHaveBeenCalled(); expect(media.relinkOriginal).not.toHaveBeenCalled();
  });
  it('after the last file is relinked the dialog closes and nothing retries the export (lane R a5)', async () => {
    const retry = vi.fn();
    user('m-6', retry); await end('m-6', missing(['a1'], ['Intro.mp4']));
    media.pick.mockResolvedValueOnce(file('Intro.mp4'));
    click('Locate file'); await flush();
    expect(html()).toBe(''); expect(retry).not.toHaveBeenCalled(); expect(exportApi.startExport).not.toHaveBeenCalled();
  });
  it('one dialog at a time: a second MISSING_LOCAL_FILES while it is open changes nothing (no duplicate)', async () => {
    user('m-7'); await end('m-7', missing(['a1', 'a2'], ['Intro.mp4', 'B-roll.mov']));
    click('Skip');
    trackExport('Agent', undefined, { modal: false }).start('m-7b'); await end('m-7b', missing(['z9'], ['Other.mp4']));
    const h = html(), t = text(h);
    expect(h.match(/aria-label="Relink missing file"/g)).toHaveLength(1); expect(failedOf(h)).toBe(false);
    expect(t).toContain('B-roll.mov'); expect(t).toContain('File 2 of 2'); expect(t).not.toContain('Other.mp4');
  });
  it('every failure opens it: once closed, the next MISSING_LOCAL_FILES opens it again (a deliberate difference from Xapp)', async () => {
    user('m-8'); await end('m-8', missing(['a1'], ['Intro.mp4']));
    click('Skip'); expect(html()).toBe('');
    user('m-9'); await end('m-9', missing(['a1'], ['Intro.mp4']));
    expect(relinkOf(html())).toBe(true); expect(text(html())).toContain('File 1 of 1');
  });
  it('an agent-started failure opens it too', async () => {
    trackExport('Agent', vi.fn(), { modal: false }).start('m-a'); await end('m-a', missing(['a1'], ['Intro.mp4']));
    expect(relinkOf(html())).toBe(true); expect(ui.notify).not.toHaveBeenCalled();
  });
  it('a MISSING_LOCAL_FILES without the precheck\'s data keeps the failure dialog (D26 W10)', async () => {
    user('m-d'); await end('m-d', { status: 'failed', error: classifyExportError(Object.assign(new Error("MISSING_LOCAL_FILES: a.mp4 isn't on this device — re-add it and export again."), { code: 'MISSING_LOCAL_FILES' })) });
    const h = html(); expect(failedOf(h)).toBe(true); expect(relinkOf(h)).toBe(false);
  });
});
