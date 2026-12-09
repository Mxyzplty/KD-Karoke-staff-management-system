// SPDX-License-Identifier: AGPL-3.0-only
// T16 export Cancel confirm (apps/web/src/editor/export-job.tsx) rendered to static HTML. awaitExport / cancelExport are controlled stubs,
// as tests/t16-job-ui.test.ts. Oracles:
//   "lane A ruling 14 Nov / RC 5.7 §3" = the top bar's Cancel opens a confirm first; "Keep exporting", Escape or a left click on the overlay
//                           keep the export going (right-click and ctrl-click are ignored); "Cancel export" aborts and resets at once (no
//                           failure dialog, no notice, no error code); no close X; Keep on the left, Cancel export (danger) on the right.
//                           The texts are typed here as literals.
// The real focus, Escape, overlay clicks and the reset are tests/ui/t16-cancel-confirm.spec.ts. useSyncExternalStore has no server
// snapshot, so React is wrapped to read the client snapshot (which also lets useExportJob be called outside a component).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { CANCEL_CONFIRM, ExportFailed, ExportJobStatus, askCancel, confirmCancel, keepExporting, onOverlayClick, trackExport, useExportJob } from '../apps/web/src/editor/export-job';

const status = () => renderToStaticMarkup(createElement(ExportJobStatus)), failedDialog = () => renderToStaticMarkup(createElement(ExportFailed));
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean);
const listeners: string[] = [];
let settle: (s: ExportStatus) => void;
const flush = () => new Promise(r => setTimeout(r, 0));
const finish = async (st: Partial<ExportStatus>) => { settle(st as ExportStatus); await flush(); };
const cancelled = { status: 'failed', error: { code: 'USER_CANCELLED', message: 'Export cancelled' } } as never;
/** The card's box in the viewport (a 360 x 200 card at (100, 100)); a click defaults to (5, 5), on the overlay outside it. */
const CARD = { left: 100, top: 100, right: 460, bottom: 300, width: 360, height: 200, x: 100, y: 100 };
const click = (over: Partial<{ target: unknown; currentTarget: unknown; button: number; ctrlKey: boolean; clientX: number; clientY: number }> = {}) => {
  const el = { getBoundingClientRect: () => CARD };
  onOverlayClick({ target: el, currentTarget: el, button: 0, ctrlKey: false, clientX: 5, clientY: 5, ...over } as never);
};
const CONFIRM = 'aria-label="Cancel the export?"';

beforeEach(() => {
  listeners.length = 0;
  vi.stubGlobal('addEventListener', (t: string) => listeners.push(`+${t}`));
  vi.stubGlobal('removeEventListener', (t: string) => listeners.push(`-${t}`));
  exportApi.awaitExport.mockReset(); exportApi.cancelExport.mockReset(); ui.notify.mockReset();
  exportApi.awaitExport.mockImplementation(() => new Promise<ExportStatus>(r => { settle = r; }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Cancel confirm (lane A ruling 14 Nov / RC 5.7 §3)', () => {
  it('a running export shows no confirm in the markup before Cancel is pressed', async () => {
    trackExport('T').start('r-1');
    expect(status()).not.toContain('<dialog'); expect(status()).not.toContain(CONFIRM);
    await finish(cancelled);
  });

  it('askCancel shows the dialog with its label, title, body, no close X, and the buttons Keep exporting then Cancel export (danger)', async () => {
    trackExport('T').start('r-2'); askCancel();
    const html = status();
    expect(html).toContain('<dialog'); expect(html).toContain(CONFIRM); expect(html).toContain('class="export-cancel-confirm"');
    expect(text(html)).toEqual(expect.arrayContaining(['Cancel the export?', 'The progress so far will be lost. To get the video you will have to start the export again.']));
    expect(CANCEL_CONFIRM).toMatchObject({ title: 'Cancel the export?', keep: 'Keep exporting', cancel: 'Cancel export' });
    const dialog = html.slice(html.indexOf('<dialog'));
    expect(dialog).not.toMatch(/×|Close/);
    expect(dialog.indexOf('>Keep exporting<')).toBeGreaterThan(-1); expect(dialog.indexOf('>Cancel export<')).toBeGreaterThan(dialog.indexOf('>Keep exporting<'));
    expect(dialog).toContain('<button class="danger">Cancel export</button>'); expect(dialog).not.toContain('<button class="danger">Keep exporting');
    expect([...dialog.matchAll(/<button/g)]).toHaveLength(2);
    await finish(cancelled);
  });

  it('askCancel and keepExporting never call cancelExport', async () => {
    trackExport('T').start('r-3'); askCancel(); expect(exportApi.cancelExport).not.toHaveBeenCalled();
    keepExporting(); expect(exportApi.cancelExport).not.toHaveBeenCalled();
    await finish(cancelled);
  });

  it('keepExporting hides the dialog, the top bar stays and the beforeunload listener is unchanged', async () => {
    trackExport('T').start('r-4'); askCancel(); expect(status()).toContain(CONFIRM);
    keepExporting();
    const html = status();
    expect(html).not.toContain(CONFIRM); expect(text(html)).toContain('Exporting 0 %'); expect(html).toContain('aria-label="Export progress"');
    expect(listeners).toEqual(['+beforeunload']);
    await finish(cancelled);
  });

  it('a left click on the overlay itself (target === currentTarget, button 0) keeps exporting', async () => {
    trackExport('T').start('r-5'); askCancel();
    click();
    expect(status()).not.toContain(CONFIRM); expect(status()).not.toBe(''); expect(exportApi.cancelExport).not.toHaveBeenCalled();
    await finish(cancelled);
  });

  it('a right-click, a ctrl-click and a click inside the card (target !== currentTarget) are ignored: the dialog stays', async () => {
    trackExport('T').start('r-6'); askCancel();
    click({ button: 2 }); expect(status()).toContain(CONFIRM);
    click({ ctrlKey: true }); expect(status()).toContain(CONFIRM);
    click({ target: {} }); expect(status()).toContain(CONFIRM);
    expect(exportApi.cancelExport).not.toHaveBeenCalled();
    await finish(cancelled);
  });

  // Review r1 F11: the <dialog> is the card, so a click on its own padding has the dialog as its target, as an overlay click does.
  it.each([
    ['the top padding, above the heading', 280, 108], ['the gap left of the buttons', 110, 290], ['the top-left corner of the box', 100, 100], ['the bottom-right corner of the box', 460, 300],
  ])('a left click on the card itself (target === currentTarget) at %s (%i, %i) is not an overlay click: the dialog stays', async (_where, clientX, clientY) => {
    trackExport('T').start(`r-pad-${clientX}-${clientY}`); askCancel();
    click({ clientX, clientY }); expect(status()).toContain(CONFIRM); expect(useExportJob().confirming).toBe(true);
    expect(exportApi.cancelExport).not.toHaveBeenCalled();
    await finish(cancelled);
  });
  it.each([['left of the card', 99, 200], ['right of the card', 461, 200], ['above the card', 280, 99], ['below the card', 280, 301]])('a left click just %s (%i, %i) is an overlay click: keeps exporting', async (_where, clientX, clientY) => {
    trackExport('T').start(`r-out-${clientX}-${clientY}`); askCancel();
    click({ clientX, clientY }); expect(status()).not.toContain(CONFIRM); expect(exportApi.cancelExport).not.toHaveBeenCalled();
    await finish(cancelled);
  });

  it('confirmCancel calls cancelExport once with the id and the top bar is gone at once, with the leave warning removed', async () => {
    trackExport('T').start('r-7'); askCancel();
    confirmCancel();
    expect(exportApi.cancelExport).toHaveBeenCalledTimes(1); expect(exportApi.cancelExport).toHaveBeenCalledWith('r-7');
    expect(status()).toBe(''); expect(listeners).toEqual(['+beforeunload', '-beforeunload']);
    await finish(cancelled);
  });

  it('after confirmCancel a late STORAGE_QUOTA failure (with a retry) opens no ExportFailed and no notice', async () => {
    const retry = vi.fn();
    trackExport('T', retry).start('r-8'); askCancel(); confirmCancel();
    await finish({ status: 'failed', error: { code: 'STORAGE_QUOTA', message: 'full' } as never });
    expect(failedDialog()).toBe(''); expect(status()).toBe(''); expect(ui.notify).not.toHaveBeenCalled();
    expect(listeners).toEqual(['+beforeunload', '-beforeunload']); // not removed a second time
  });

  it('a next export after a confirmed cancel shows "Exporting 0 %" and no confirm (confirming was reset)', async () => {
    trackExport('One').start('r-9'); const settleOne = settle; askCancel(); confirmCancel();
    trackExport('U').start('r-2');
    const html = status();
    expect(text(html)).toContain('Exporting 0 %'); expect(html).not.toContain(CONFIRM); expect(useExportJob().confirming).toBe(false);
    settleOne(cancelled); await flush(); expect(status()).not.toBe(''); // the dropped job's end changes nothing
    await finish(cancelled);
  });

  it('askCancel with no running job does nothing', () => {
    askCancel();
    expect(useExportJob().confirming).toBe(false); expect(status()).toBe(''); expect(exportApi.cancelExport).not.toHaveBeenCalled();
  });

  it('a job that ends while the confirm is open closes the confirm', async () => {
    trackExport('T').start('r-10'); askCancel(); expect(useExportJob().confirming).toBe(true);
    await finish({ status: 'failed', error: { code: 'ENCODE_ERROR', message: 'bad' } as never });
    expect(useExportJob().confirming).toBe(false); expect(status()).toBe(''); expect(exportApi.cancelExport).not.toHaveBeenCalled();
  });
});
