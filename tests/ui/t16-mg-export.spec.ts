// SPDX-License-Identifier: AGPL-3.0-only
// T16 R21 (light, W9): a motion graphic that fails in the export is retried, then fails as a named error. Oracle: written-spec
// oracle, T08 notes "Requests" (T16 row: T08 retries a failed graphic once; the export loop retries the frame once at reduced
// concurrency, then fails the export with that error; render with 'capture' so MG_WATCHDOG gets its retry) and master plan §1b
// (MG frame cache ≤ 64 MB). The fault is the test hook graphicFaults.watchdog (export/graphic.ts): each count fails one render
// attempt with MG_WATCHDOG inside T08's retry, so 1 = T08's own retry recovers, 2 = the first pass fails and the frame retry
// recovers, 4 = both passes fail. Every export runs the real route (startExport / awaitExport).
import { expect, test } from '@playwright/test';
import { createProject, skipTour } from './t02-support';
import { completed, runExport } from './t16a-support';

const SIZE = 64, FPS = 10, FRAMES = 10, p = (v: number) => ({ defaultValue: v, keyframes: [] });
const CODE = `export const G = () => <div style={{width:${SIZE},height:${SIZE},background:'#e0402a'}} />;`;
const doc = {
  schemaVersion: 4, rev: 0, groups: {}, duration: 1000, fps: FPS, size: { width: SIZE, height: SIZE }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
  tracks: [{ id: 'o1', name: 'O1', kind: 'overlay', muted: false, solo: false, locked: false, hidden: false, volume: 1 }], layerOrder: [{ type: 'track', id: 'o1' }],
  items: [{
    id: 'g1', type: 'motionGraphic', trackId: 'o1', display: { from: 0, to: 1000 }, trim: { from: 0, to: 1000 }, sourceDuration: 1000, playbackRate: 1,
    details: { name: 'Retry graphic', code: CODE }, metadata: {}, effects: [], masks: [],
    properties: { positionX: p(0), positionY: p(0), width: p(SIZE), height: p(SIZE), scale: p(1) },
  }],
};
/** runExport hook body: arms graphicFaults.watchdog before the export starts. */
const fault = (n: number) => `const g = '/src/export/graphic.ts'; (await import(g)).graphicFaults.watchdog = ${n};`;
const faultsLeft = (page: import('@playwright/test').Page) => page.evaluate(async () => { const g = '/src/export/graphic.ts'; return (await import(g)).graphicFaults.watchdog as number; });

test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

test('R21: one MG_WATCHDOG is absorbed by T08\'s capture retry: the export completes with no frame retry (written-spec oracle: T08 notes Requests, round 2 m3)', async ({ page }) => {
  const id = await createProject(page, doc, 'T16 R21 capture retry');
  const r = completed(await runExport(page, id, {}, fault(1), false));
  expect(r.frames).toBe(FRAMES);
  expect(r.stats.graphicRetries).toBe(0);
  expect(await faultsLeft(page)).toBe(0);
});

test('R21: a frame whose graphic fails both T08 attempts is drawn once more at reduced concurrency and the export completes (written-spec oracle: T08 notes Requests, round 1 M2)', async ({ page }) => {
  const id = await createProject(page, doc, 'T16 R21 frame retry');
  const r = completed(await runExport(page, id, {}, fault(2), false));
  expect(r.frames).toBe(FRAMES);
  expect(r.stats.graphicRetries).toBe(1);
  expect(await faultsLeft(page)).toBe(0);
});

test('R21: a graphic that also fails the frame retry fails the export as MG_RENDER_FAILED naming the graphic (written-spec oracle: T08 notes Requests; error codes MG_RENDER_FAILED)', async ({ page }) => {
  const id = await createProject(page, doc, 'T16 R21 named failure');
  const run = await runExport(page, id, {}, fault(4), false);
  expect(run.status).toBe('failed');
  expect(run.error?.code).toBe('MG_RENDER_FAILED');
  expect(`${run.error?.message} ${run.error?.detail ?? ''}`).toContain('g1');
  expect(await faultsLeft(page)).toBe(0);
});

test('A18 (MG cache, light): stats.mgCachePeakBytes is counted and stays within 64 MiB (written-spec oracle: master plan §1b MG frame cache ≤ 64 MB)', async ({ page }) => {
  const id = await createProject(page, doc, 'T16 A18 MG cache');
  const r = completed(await runExport(page, id, {}, undefined, false));
  test.info().annotations.push({ type: 'mgCachePeakBytes', description: String(r.stats.mgCachePeakBytes) });
  expect(r.stats.mgCachePeakBytes).toBeGreaterThan(0);
  expect(r.stats.mgCachePeakBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
});
