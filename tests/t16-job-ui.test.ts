// SPDX-License-Identifier: AGPL-3.0-only
// T16 W5 job UI markup (apps/web/src/editor/export-job.tsx) rendered to static HTML. awaitExport / cancelExport are controlled stubs,
// so the module store is driven through trackExport exactly as the dialog drives it. Oracles:
//   "written-spec oracle" = part 3 §45.6 (top bar "Exporting N %" + Cancel), §44.8 ("Rendering Success!", Download Video), findings §7 l.120 (steps),
//                           typed here as literals
//   "provisional"         = the "Export notes" list for fallback messages and the "Saved to Library → Exports." line
// The real clicks, the beforeunload guard and the download are tests/ui/t16-runtime.spec.ts. useSyncExternalStore has no server snapshot,
// so React is wrapped to read the client snapshot.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';
import type { Progress } from '../apps/web/src/export/pipeline';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);

import { ExportJobStatus, ExportSuccess, trackExport } from '../apps/web/src/editor/export-job';

const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean);
const status = () => renderToStaticMarkup(createElement(ExportJobStatus)), success = () => renderToStaticMarkup(createElement(ExportSuccess));
const progress = (phase: Progress['phase'], percent: number, etaMs: number | null = null): Progress => ({ phase, frame: 1, frames: 10, percent, elapsedMs: 1000, etaMs, fps: 30 });
const listeners: string[] = [];
let settle: (s: ExportStatus) => void;
const flush = () => new Promise(r => setTimeout(r, 0));
const resultOf = (messages: string[] = []) => ({ blob: new Blob([new Uint8Array(5_000_000)]), filename: 'Summer Cut.mp4', frames: 63, fps: 30, messages });
const finish = async (st: Partial<ExportStatus>) => { settle(st as ExportStatus); await flush(); };

beforeEach(() => {
  listeners.length = 0;
  vi.stubGlobal('addEventListener', (t: string) => listeners.push(`+${t}`));
  vi.stubGlobal('removeEventListener', (t: string) => listeners.push(`-${t}`));
  exportApi.awaitExport.mockReset(); exportApi.cancelExport.mockReset();
  exportApi.awaitExport.mockImplementation(() => new Promise<ExportStatus>(r => { settle = r; }));
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('B6 / B8 top bar while an export runs (written-spec oracle: part 3 §45.6, findings §7 l.120)', () => {
  it('shows "Exporting 0 %", Cancel and the five steps with only Load fonts active before the first progress', async () => {
    trackExport('T').start('r-a');
    const html = status();
    expect(text(html)).toEqual(['Exporting 0 %', 'Cancel', 'Load fonts', 'Download assets', 'Render motion graphics', 'Mix audio', 'Encode video']);
    expect(html).not.toContain('Upload to cloud');
    expect(html).toContain('data-state="active">Load fonts'); expect(html).toContain('data-state="pending">Download assets');
    await finish({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'x' } as never });
  });
  it('progress before start() is kept and shown at once; later progress replaces it (floored)', async () => {
    const job = trackExport('T');
    job.progress(progress('render', 12.7, 61_000)); job.start('r-b');
    expect(text(status())).toContain('Exporting 12 %'); expect(text(status())).toContain('1:01 left');
    job.progress(progress('render', 55.5, 2_000));
    expect(text(status())).toContain('Exporting 55 %'); expect(text(status())).toContain('0:02 left');
    expect(status()).toContain('data-state="done">Load fonts'); expect(status()).toContain('data-state="active">Encode video');
    await finish({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'x' } as never });
  });
  it('arms the leave-page warning on start and removes it when the job ends', async () => {
    trackExport('T').start('r-c');
    expect(listeners).toEqual(['+beforeunload']);
    await finish({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'x' } as never });
    expect(listeners).toEqual(['+beforeunload', '-beforeunload']);
  });
  it('a cancelled job closes the top bar and opens no success modal', async () => {
    trackExport('T').start('r-d');
    expect(status()).not.toBe('');
    await finish({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'cancelled' } as never });
    expect(status()).toBe(''); expect(success()).toBe('');
  });
});

describe('A12 / B10 success modal (written-spec oracle: part 3 §44.8; provisional: notes list)', () => {
  it('"Rendering Success!" with the file name, duration m:ss.d, size N.N MB and the Download Video link', async () => {
    trackExport('T').start('r-e');
    await finish({ status: 'completed', result: resultOf(), downloadUrl: 'blob:abc' } as never);
    const html = success(), t = text(html);
    expect(status()).toBe('');
    expect(t).toContain('Rendering Success!'); expect(t).toContain('Summer Cut.mp4');
    expect(t).toContain('0:02.1'); expect(t).toContain('4.8 MB'); // 63 frames ÷ 30 fps = 2.1 s; 5,000,000 B = 4.768 MiB
    expect(t).toContain('Download Video');
    expect(html).toContain('href="blob:abc"'); expect(html).toContain('download="Summer Cut.mp4"');
    expect(html).not.toContain('Export notes');
  });
  it('codec fallback messages are listed under "Export notes"', async () => {
    const note = 'AAC-LC 48 kHz stereo is not supported by this browser, so the audio is Opus 48 kHz stereo in the MP4.';
    trackExport('T').start('r-f');
    await finish({ status: 'completed', result: resultOf([note]), downloadUrl: 'blob:abc' } as never);
    const html = success();
    expect(html).toContain('aria-label="Export notes"'); expect(text(html)).toContain(note);
  });
  it('sink lines are left out: the notes list shows exactly the two fallback notes (provisional: lane C ruling)', async () => {
    const h264 = 'H.264 High is not supported by this browser at 1920×1080, 30 fps, 20 Mb/s; trying the next profile.';
    const opus = 'AAC-LC 48 kHz stereo is not supported by this browser, so the audio is Opus 48 kHz stereo in the MP4.';
    trackExport('T').start('r-s');
    await finish({ status: 'completed', result: resultOf(['Writing to browser storage (export-1794614989529.mp4).', h264, opus]), downloadUrl: 'blob:abc' } as never);
    const html = success(), items = [...html.matchAll(/<li>(.*?)<\/li>/g)].map(m => m[1]);
    expect(items).toEqual([h264, opus]); expect(html).not.toMatch(/browser storage|in memory|Writing to/);
  });
  it('only sink lines: no "Export notes" list at all', async () => {
    trackExport('T').start('r-t');
    await finish({ status: 'completed', result: resultOf(['Building the file in memory.']), downloadUrl: 'blob:abc' } as never);
    expect(success()).not.toContain('Export notes');
  });
  it('a failed job closes the top bar and opens no success modal', async () => {
    trackExport('T').start('r-g');
    await finish({ status: 'failed', error: { code: 'ENCODE_ERROR', message: 'bad' } as never });
    expect(success()).toBe(''); expect(status()).toBe('');
  });
});

describe('B6 a newer export replaces the tracked one', () => {
  it('the older job ending later changes nothing', async () => {
    trackExport('One').start('r-1'); const settleOne = settle;
    trackExport('Two').start('r-2');
    settleOne({ status: 'completed', result: resultOf(), downloadUrl: 'blob:old' } as never); await flush();
    expect(success()).toBe(''); expect(status()).not.toBe('');
    await finish({ status: 'failed', error: { code: 'USER_CANCELLED', message: 'x' } as never });
  });
});
