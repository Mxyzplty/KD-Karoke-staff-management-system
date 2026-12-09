// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 F: STORAGE_QUOTA and OUTPUT_STREAM_FAILED add storage advice to the failure dialog: the export's estimated size and twice it
// (apps/web/src/editor/export-job.tsx storageEstimate, sizeText, storageAdvice). The dialog is rendered to static HTML. Oracles:
//   "lane A (08:3x)" = (b) ruling, from lane R's stored client (RC 12.1 at 6462012): estimate = round((bitrate / 8) × (durationMs / 1000))
//                      bytes; at 1 GB and up it is GB to 1 decimal, below that rounded MB with a 1 MB minimum; with no valid estimate the
//                      advice is generic. Our own words, Xapp's numbers and formatting (clean room).
//   "lane R (s1–s3)" = Xapp's sizes (C l.11464 QEe @44990, mxr @45090, catch @68777), replacing D26 W10 (e)–(g): binary units labelled
//                      GB / MB (GB when bytes / 1024^3 ≥ 1, unrounded; else max(1, round(bytes / 1024^2)) MB), twice the estimate formatted
//                      from 2 × bytes; the duration is always the whole timeline (doc.duration, before the leading-gap shift), a range
//                      export too; a falsy bitrate or a 0 / absent duration gives the generic text; agent exports get the sized text (W16
//                      passes storageEstimate's value through the agent path).
//   "D26 (W10)"      = the advice is its own line under the §12 text, which stays as it is.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ExportStatus } from '../apps/web/src/export';

vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useSyncExternalStore: (_s: unknown, get: () => unknown) => get() }));
const exportApi = vi.hoisted(() => ({ awaitExport: vi.fn(), cancelExport: vi.fn(), startExport: vi.fn() }));
vi.mock('../apps/web/src/export', () => exportApi);
vi.mock('../apps/web/src/export/output', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/output')>()), chooseOutput: async () => ({ abandoned: false, handle: null }) }));

import { ExportFailed, launchExport, sizeText, storageAdvice, storageEstimate, trackExport } from '../apps/web/src/editor/export-job';
import { ExportError, classifyExportError } from '../apps/web/src/export/errors';

const ENTITIES: Record<string, string> = { '&#x27;': "'", '&quot;': '"', '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const text = (html: string) => html.replace(/<[^>]*>/g, '\u0001').split('\u0001').filter(Boolean).map(s => s.replace(/&#x27;|&quot;|&lt;|&gt;|&amp;/g, e => ENTITIES[e]));
const html = () => renderToStaticMarkup(createElement(ExportFailed));
const advice = () => /data-testid="export-storage-advice"[^>]*>([^<]*)</.exec(html())?.[1].replace(/&#x27;/g, "'") ?? null;
const flush = () => new Promise(r => setTimeout(r, 0));
const settles = new Map<string, (s: ExportStatus) => void>();
const end = async (id: string, code: string) => { settles.get(id)!({ status: 'failed', error: classifyExportError(new ExportError(code, `${code}: x`)) } as ExportStatus); await flush(); };
const WITH = (e: string, twice: string) => `This video needs about ${e}. Free at least ${twice} of disk space, then export again.`;
const GENERIC = 'Free some disk space, then export again.';

beforeEach(() => {
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  for (const f of Object.values(exportApi)) f.mockReset();
  exportApi.awaitExport.mockImplementation((id: string) => new Promise<ExportStatus>(r => { settles.set(id, r); }));
});
afterEach(async () => {
  trackExport('reset').start('reset'); await end('reset', 'USER_CANCELLED');
  vi.unstubAllGlobals();
});

describe('the estimate (lane A 08:3x)', () => {
  it('round((bitrate / 8) × (durationMs / 1000)) bytes', () => {
    expect(storageEstimate(8_000_000, 10_000)).toBe(10_000_000);
    expect(storageEstimate(1000, 1500)).toBe(188); // 187.5 rounds up
    expect(storageEstimate(5_000_000, 2500)).toBe(1_562_500);
  });
  it('no valid estimate without a positive, finite bitrate and duration', () => {
    for (const [b, d] of [[undefined, 1000], [0, 1000], [-1, 1000], [NaN, 1000], [Infinity, 1000], [8e6, 0], [8e6, -5], [8e6, NaN], [8e6, undefined]] as const) expect(storageEstimate(b, d), `${b}, ${d}`).toBeNull();
  });
});
const MiB = 1024 ** 2, GiB = 1024 ** 3;
describe('the sizes (lane A 08:3x; lane R s1: binary units)', () => {
  it('at 1 GiB and up (unrounded): GB to 1 decimal', () => {
    expect(sizeText(GiB)).toBe('1.0 GB'); expect(sizeText(1.24 * GiB)).toBe('1.2 GB'); expect(sizeText(12.96 * GiB)).toBe('13.0 GB');
    expect(sizeText(1_000_000_000)).toBe('954 MB'); // 10^9 bytes is under 1 GiB
  });
  it('below 1 GiB: rounded MiB, 1 MB at least', () => {
    expect(sizeText(2.6 * MiB)).toBe('3 MB'); expect(sizeText(0.4 * MiB)).toBe('1 MB'); expect(sizeText(1)).toBe('1 MB'); expect(sizeText(999.4 * MiB)).toBe('999 MB');
  });
  it('the edge: 1023.6 MiB is "1024 MB", not "1.0 GB"', () => { expect(sizeText(Math.round(1023.6 * MiB))).toBe('1024 MB'); });
  it('twice the estimate is formatted from 2 × bytes: 0.6 GiB gives "614 MB" and "1.2 GB"', () => {
    const e = Math.round(0.6 * GiB);
    expect(storageAdvice(e)).toBe(WITH('614 MB', '1.2 GB'));
  });
});
describe('the failure dialog adds the advice (lane A 08:3x)', () => {
  for (const code of ['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED']) {
    it(`${code}: the estimate and twice it, under the §12 text`, async () => {
      trackExport('User', () => undefined, { estimate: 600_000_000 }).start(`s-${code}`); await end(`s-${code}`, code);
      expect(advice()).toBe(WITH('572 MB', '1.1 GB'));
      expect(text(html())).toContain(classifyExportError(new ExportError(code, 'x')).message);
    });
    it(`${code}: generic advice with no valid estimate`, async () => {
      trackExport('Agent', undefined, { modal: false }).start(`g-${code}`); await end(`g-${code}`, code);
      expect(advice()).toBe(GENERIC);
    });
  }
  it('other codes get no storage advice', async () => {
    trackExport('User', () => undefined, { estimate: 600_000_000 }).start('o-1'); await end('o-1', 'ENCODE_ERROR');
    expect(html()).toContain('Export failed'); expect(advice()).toBeNull();
  });
  const launch = async (id: string, code: string, o: object) => {
    exportApi.startExport.mockReturnValueOnce(id);
    await launchExport({ store: {} as never, doc: { duration: 10_000 } as never, title: 'User', ...o }, { estimate: 0, suggestedName: 'x.mp4' });
    await end(id, code);
  };
  it('a UI export passes its own estimate: the whole timeline (doc.duration) and its bitrate', async () => {
    await launch('l-1', 'STORAGE_QUOTA', { bitrate: 8_000_000 }); expect(advice()).toBe(WITH('10 MB', '19 MB'));
  });
  it('a range export still uses the whole timeline, not end − start (lane R s2)', async () => {
    await launch('l-2', 'OUTPUT_STREAM_FAILED', { bitrate: 8_000_000, range: { startS: 1, endS: 3.5 } }); expect(advice()).toBe(WITH('10 MB', '19 MB'));
  });
  it('a falsy bitrate gives the generic text, with no default bitrate (lane R s2)', async () => {
    await launch('l-3', 'STORAGE_QUOTA', {}); expect(advice()).toBe(GENERIC);
    await launch('l-4', 'STORAGE_QUOTA', { bitrate: 0 }); expect(advice()).toBe(GENERIC);
  });
  it('a 0 or absent duration gives the generic text, with no 8000 ms fallback (lane R s2)', async () => {
    await launch('l-5', 'STORAGE_QUOTA', { bitrate: 8_000_000, doc: { duration: 0 } }); expect(advice()).toBe(GENERIC);
    await launch('l-6', 'STORAGE_QUOTA', { bitrate: 8_000_000, doc: {} }); expect(advice()).toBe(GENERIC);
  });
  it('an agent export with the estimate passed gets the sized text (lane R s3; W16 passes it)', async () => {
    trackExport('Agent', undefined, { modal: false, estimate: storageEstimate(8_000_000, 10_000) }).start('a-1'); await end('a-1', 'STORAGE_QUOTA');
    expect(advice()).toBe(WITH('10 MB', '19 MB'));
  });
});
