// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b, review r1 F12: an agent export that starts or ends while the user's success or failure dialog is open leaves that dialog
// alone (apps/web/src/editor/export-job.tsx trackExport). Rendered to static HTML; awaitExport is a stub per job. Oracles:
//   "lane C ruling (W10b)" = an agent start must not close the user's open success or failure dialog; a UI start still replaces it
//                            (the user asked for a new export from the dialog).
//   "D26"                  = an agent export opens no success modal (T16 W16).
//   "lane A (07:58)"       = an agent failure opens the failure dialog, no notice; it leaves an open failure dialog alone (D26 W10).
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
const ui = vi.hoisted(() => ({ notify: vi.fn() }));
vi.mock('../apps/web/src/ui', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/ui')>()), notify: ui.notify }));

import { ExportFailed, ExportSuccess, trackExport, useExportJob } from '../apps/web/src/editor/export-job';
import { classifyExportError } from '../apps/web/src/export/errors';

const flush = () => new Promise(r => setTimeout(r, 0));
const success = () => renderToStaticMarkup(createElement(ExportSuccess)), failed = () => renderToStaticMarkup(createElement(ExportFailed));
const settles = new Map<string, (s: ExportStatus) => void>();
const end = async (id: string, st: Partial<ExportStatus>) => { settles.get(id)!(st as ExportStatus); await flush(); };
const result = (filename: string) => ({ filename, frames: 60, fps: 30, blob: new Blob([new Uint8Array(10)]), messages: [] });
const done = (filename: string, url: string) => ({ status: 'completed', result: result(filename), downloadUrl: url }) as never;
const failure = (code: string) => ({ status: 'failed', error: classifyExportError(Object.assign(new Error(code), { code })) }) as never;
const agent = (id: string) => trackExport('Agent', undefined, { modal: false }).start(id);

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of [...Object.values(exportApi), ui.notify]) f.mockReset();
  exportApi.awaitExport.mockImplementation((id: string) => new Promise<ExportStatus>(r => { settles.set(id, r); }));
});
// The store is module state: every row starts with a UI job, whose start clears what the row before left open.
afterEach(() => { vi.unstubAllGlobals(); });

describe('an agent export over the user\'s open success modal (review r1 F12)', () => {
  it('the agent start keeps the modal and its Download Video link; the agent\'s end opens no modal and keeps the user\'s', async () => {
    trackExport('User', () => undefined).start('u-1'); await end('u-1', done('User.mp4', 'blob:user'));
    expect(success()).toContain('User.mp4'); expect(success()).toContain('href="blob:user"');
    agent('a-1');
    expect(success()).toContain('User.mp4'); expect(success()).toContain('href="blob:user"'); expect(useExportJob().running?.id).toBe('a-1');
    await end('a-1', done('Agent.mp4', 'blob:agent'));
    expect(success()).toContain('User.mp4'); expect(success()).not.toContain('Agent.mp4'); expect(useExportJob().running).toBeNull();
  });
  it('an agent failure keeps the modal and opens the failure dialog, with no notice', async () => {
    trackExport('User', () => undefined).start('u-2'); await end('u-2', done('Two.mp4', 'blob:two'));
    agent('a-2'); await end('a-2', failure('ENCODE_ERROR'));
    expect(success()).toContain('Two.mp4'); expect(failed()).toContain('data-code="ENCODE_ERROR"');
    expect(failed()).toContain(classifyExportError(Object.assign(new Error('x'), { code: 'ENCODE_ERROR' })).message);
    expect(ui.notify).not.toHaveBeenCalled();
  });
  it('a UI start still replaces the modal (the user started a new export)', async () => {
    trackExport('User', () => undefined).start('u-3'); await end('u-3', done('Three.mp4', 'blob:three'));
    trackExport('User', () => undefined).start('u-4');
    expect(success()).toBe('');
    await end('u-4', failure('USER_CANCELLED'));
  });
});

describe('an agent export over the user\'s open failure dialog (review r1 F12)', () => {
  it('the agent start and its success keep the "Save to a file" dialog and its retry', async () => {
    const retry = vi.fn();
    trackExport('User', retry).start('u-5'); await end('u-5', failure('STORAGE_QUOTA'));
    expect(failed()).toContain('data-code="STORAGE_QUOTA"');
    agent('a-5');
    expect(failed()).toContain('data-code="STORAGE_QUOTA"'); expect(useExportJob().failed?.retry).toBe(retry);
    await end('a-5', done('Agent.mp4', 'blob:a5'));
    expect(failed()).toContain('data-code="STORAGE_QUOTA"'); expect(success()).toBe('');
  });
  it('a UI start still closes the failure dialog', async () => {
    trackExport('User', () => undefined).start('u-6'); await end('u-6', failure('ENCODE_ERROR'));
    expect(failed()).not.toBe('');
    trackExport('User', () => undefined).start('u-7');
    expect(failed()).toBe('');
    await end('u-7', failure('USER_CANCELLED'));
  });
});
