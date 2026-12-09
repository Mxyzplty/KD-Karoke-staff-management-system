// SPDX-License-Identifier: AGPL-3.0-only
// T16 post-encode integrity check (apps/web/src/export/integrity.ts) in Chromium; the byte-level cases are in tests/t16-integrity.test.ts.
// Oracle: "ticket oracle" = T16 / stored G-03: a damaged output is reported as a failure (ENCODE_ERROR) and no file is offered.
// The damage is stubbed: a file handle whose finished file is cut to 60 % of its bytes (the index at the end is lost). The control run
// keeps every byte and must complete. Every export goes through startExport / getExportStatus (L12).
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, imageDoc, runExport, setup } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source media');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const imageProject = (page: Page) => setup(page, imageDoc(2000, 30), { img: media('pattern.png') });
/** A handle that keeps what is written (by position) and hands back the first `keep` share of the bytes as the finished file. */
const handleHook = (keep: number) => `
  const parts = [];
  const handle = { name: 'cut.mp4', createWritable: async () => new WritableStream({ write(c) { parts.push({ at: c.position, data: c.data.slice() }); } }),
    getFile: async () => { const end = Math.max(0, ...parts.map(p => p.at + p.data.byteLength)), all = new Uint8Array(end); for (const p of parts) all.set(p.data, p.at); return new File([all.subarray(0, Math.floor(end * ${keep}))], 'cut.mp4'); } };
  return { handle };`;

test('a truncated output file fails the export as ENCODE_ERROR and no file is offered (handle stubbed to cut the file)', async ({ page }) => {
  const { id } = await imageProject(page);
  const run = await runExport(page, id, {}, handleHook(0.6), false);
  expect(run.status, 'the export should have failed').toBe('failed');
  expect(run.error, JSON.stringify(run.error)).toMatchObject({ code: 'ENCODE_ERROR' });
  expect(run.error!.detail ?? '').toMatch(/integrity check/);
  expect(run.result, 'no result is offered').toBeUndefined();
  const offered = await page.evaluate(async renderId => {
    const e = '/src/export/index.ts', { getExportStatus } = await import(e), s = getExportStatus(renderId);
    return { downloadUrl: s.downloadUrl ?? null, result: s.result ?? null };
  }, run.renderId);
  expect(offered).toEqual({ downloadUrl: null, result: null });
});
test('control: the same export with every byte kept passes the check and completes', async ({ page }) => {
  const { id } = await imageProject(page);
  const r = completed(await runExport(page, id, {}, handleHook(1), false));
  expect(r.frames).toBe(60);
});
