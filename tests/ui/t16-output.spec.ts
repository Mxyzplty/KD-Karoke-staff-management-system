// SPDX-License-Identifier: AGPL-3.0-only
// T16 W4 two-step output in real Chromium (apps/web/src/export/output.ts, sinks.ts, editor/export-job.tsx launchExport / ExportFailed).
// WRITTEN, NOT RUN: listed only (`playwright test --list`). Each test starts with its plan row id (t16-plan §4 row B1, §5 row R40). Oracles:
//   "written-spec oracle" = findings §7 step 2 (i) and (ii), ticket l.182, D30 Q-G (decisions l.374), and RC 5.7 §1 (Author, 14 Nov 21:5x):
//                           the picker is asked when free < 2.5 × the estimate; the sink has no room test (OPFS whenever it opens), typed here as literals
//   "provisional"         = a W4 choice that is not from spec (D26 default): the "Export failed" title, a cancel leaves the dialog
//                           open, the "WebM video" picker description
// The pure decision is tests/t16-output.test.ts; the sweep is tests/t16-sinks.test.ts. This file is wiring: which sink each flow used.
// Hooks run before the app loads (addInitScript): showSaveFilePicker is replaced by a stub that records its calls and returns an
// in-page handle (or rejects), and navigator.storage.estimate reports the free space the test wants. The sink used is read from the
// stubs: handle writes counted in window.__w4, OPFS files listed in cutframe/exports, neither = memory.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openEditor, richDoc, skipTour } from './t02-support';

test.beforeEach(async ({ page }) => { await skipTour(page); });

const TITLE = 'Output Reel';
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const successOf = (page: Page) => page.getByRole('dialog', { name: 'Rendering Success!' });
const failedOf = (page: Page) => page.getByRole('dialog', { name: 'Export failed' });
const barOf = (page: Page) => page.getByRole('status', { name: 'Export progress' });
const textDoc = (ms: number) => richDoc({ duration: ms, items: richDoc().items.filter(i => i.id === 'title').map(i => ({ ...i, display: { from: 0, to: ms }, trim: { from: 0, to: ms } })), markers: [] });
const ROOM = 50 * 2 ** 30, NO_ROOM = 1; // free bytes reported by the stubbed estimate (a 2 s 20 Mbps export: estimate 5_552_800 bytes, 2.5 × = 13_882_000)

type Picker = 'handle' | 'abort' | 'security' | 'none';
type WriteFault = 'none' | 'quota' | 'other';
/** Stubs the picker and the storage estimate; optionally makes the OPFS export file's writes fail (findings §12 classes). */
async function hooks(page: Page, o: { picker: Picker; free: number; opfsFault?: WriteFault }) {
  await page.addInitScript(({ picker, free, opfsFault }) => {
    const w4 = { pickerCalls: [] as unknown[], writes: 0 };
    (window as unknown as { __w4: typeof w4 }).__w4 = w4;
    navigator.storage.estimate = async () => ({ quota: free + 1000, usage: 1000 });
    if (picker === 'none') delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    else (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = async (opts: { suggestedName: string }) => {
      w4.pickerCalls.push(JSON.parse(JSON.stringify(opts)));
      if (picker === 'abort') throw new DOMException('The user aborted a request.', 'AbortError');
      if (picker === 'security') throw new DOMException('Must be handling a user gesture.', 'SecurityError');
      // An in-page handle that keeps every chunk at its position, so the integrity check can read the file back.
      const parts: { position: number; data: Uint8Array }[] = [];
      return {
        name: opts.suggestedName,
        getFile: async () => {
          const size = parts.reduce((m, p) => Math.max(m, p.position + p.data.byteLength), 0), bytes = new Uint8Array(size);
          for (const p of parts) bytes.set(p.data, p.position);
          return new File([bytes], opts.suggestedName, { type: 'video/mp4' });
        },
        createWritable: async () => new WritableStream({ write(c: { position: number; data: Uint8Array }) { w4.writes++; parts.push({ position: c.position, data: c.data.slice() }); } }),
      };
    };
    if (opfsFault && opfsFault !== 'none') {
      const orig = FileSystemFileHandle.prototype.createWritable;
      FileSystemFileHandle.prototype.createWritable = async function (this: FileSystemFileHandle, x?: FileSystemCreateWritableOptions) {
        const w = await orig.call(this, x);
        if (!this.name.startsWith('export-')) return w;
        const error = opfsFault === 'quota' ? new DOMException('The quota has been exceeded.', 'QuotaExceededError') : new Error('disk exploded');
        return new WritableStream({ write() { w.abort().catch(() => undefined); throw error; }, close: () => w.close(), abort: r => w.abort(r) }) as unknown as FileSystemWritableFileStream;
      };
    }
  }, { picker: o.picker, free: o.free, opfsFault: o.opfsFault ?? 'none' });
}
const w4 = (page: Page) => page.evaluate(() => (window as unknown as { __w4: { pickerCalls: { suggestedName: string; types: unknown }[]; writes: number } }).__w4);
const opfsExports = (page: Page) => page.evaluate(async () => {
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
  const n: string[] = []; for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) n.push(name);
  return n.filter(x => /^export-.*\.mp4$/.test(x));
});
async function pressExport(page: Page) {
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
}
const MP4_ONLY = [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }];

test('B1 OPFS has room: no picker, the file goes to OPFS (written-spec oracle: findings §7 step 2 (i) and (ii))', async ({ page }) => {
  await hooks(page, { picker: 'handle', free: ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  const s = await w4(page);
  expect(s.pickerCalls).toEqual([]); expect(s.writes).toBe(0);
  expect((await opfsExports(page)).length).toBe(1);
});

test('B1 OPFS has no room and the picker exists: the picker opens with "<title>.mp4", MP4 only, and the file goes to the chosen handle (written-spec oracle: findings §7 step 2 (i); provisional: the "MP4 video" description)', async ({ page }) => {
  await hooks(page, { picker: 'handle', free: NO_ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  const s = await w4(page);
  expect(s.pickerCalls).toEqual([{ suggestedName: `${TITLE}.mp4`, types: MP4_ONLY }]);
  expect(s.writes).toBeGreaterThan(0);
  expect(await opfsExports(page)).toEqual([]);
});

test('B1 picker cancel abandons the export: nothing starts, no file written (written-spec oracle: findings §7 step 2 (i); provisional: the dialog stays open)', async ({ page }) => {
  await hooks(page, { picker: 'abort', free: NO_ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page);
  await expect.poll(async () => (await w4(page)).pickerCalls.length).toBe(1);
  await page.waitForTimeout(1000);
  await expect(barOf(page)).toHaveCount(0); await expect(successOf(page)).toHaveCount(0);
  await expect(dialogOf(page)).toBeVisible();
  expect(await opfsExports(page)).toEqual([]);
});

test('B1 any other picker failure continues without a handle: the sink has no room test, so OPFS takes the file (written-spec oracle: findings §7 step 2 (i), (ii); RC 5.7 §1)', async ({ page }) => {
  await hooks(page, { picker: 'security', free: NO_ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  const s = await w4(page);
  expect(s.pickerCalls.length).toBe(1); expect(s.writes).toBe(0);
  expect((await opfsExports(page)).length).toBe(1);
});

test('B1 picker unavailable: no ask, and the sink has no room test, so OPFS takes the file (written-spec oracle: findings §7 step 2 (i) "only if the browser has showSaveFilePicker"; RC 5.7 §1)', async ({ page }) => {
  await hooks(page, { picker: 'none', free: NO_ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  expect((await opfsExports(page)).length).toBe(1);
});

test('B1 the picker is asked when free is just under 2.5 × the estimate (13_881_999), not at 13_882_001 (written-spec oracle: RC 5.7 §1 (Author, 14 Nov 21:5x))', async ({ page }) => {
  // Estimate for a 2 s doc at the default 20 Mbps: (20e6 + 192000) / 8 × 2 × 1.1 = 5_552_800; 2.5 × = 13_882_000. The estimate is a float
  // product (13_882_000.000000002 or so), so the "no ask" side is one byte over the round figure.
  await hooks(page, { picker: 'abort', free: 13_881_999 }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page);
  await expect.poll(async () => (await w4(page)).pickerCalls.length).toBe(1);
  expect(await opfsExports(page)).toEqual([]);
});
test('B1 free just over 2.5 × the estimate (13_882_001): no picker, the file goes to OPFS (written-spec oracle: RC 5.7 §1 (Author, 14 Nov 21:5x))', async ({ page }) => {
  await hooks(page, { picker: 'handle', free: 13_882_001 }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  expect((await w4(page)).pickerCalls).toEqual([]);
  expect((await opfsExports(page)).length).toBe(1);
});

test('B1 WebM chosen and no room: the picker opens with "<title>.webm" and the WebM type only (written-spec oracle: findings §7 step 2 (i); provisional: the "WebM video" description)', async ({ page }) => {
  await hooks(page, { picker: 'abort', free: NO_ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  await dialogOf(page).getByLabel('Format').selectOption('webm');
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
  await expect.poll(async () => (await w4(page)).pickerCalls.length).toBe(1);
  expect((await w4(page)).pickerCalls).toEqual([{ suggestedName: `${TITLE}.webm`, types: [{ description: 'WebM video', accept: { 'video/webm': ['.webm'] } }] }]);
});

for (const [fault, code] of [['quota', 'STORAGE_QUOTA'], ['other', 'OUTPUT_STREAM_FAILED']] as const) {
  test(`B1 ${code} on the OPFS write: the failure dialog offers "Save to a file", which forces the picker and the retry writes to the handle (written-spec oracle: findings §7 step 2, ticket l.182; provisional: the "Export failed" title)`, async ({ page }) => {
    await hooks(page, { picker: 'handle', free: ROOM, opfsFault: fault }); await openEditor(page, textDoc(2000), TITLE);
    await pressExport(page);
    const failed = failedOf(page); await expect(failed).toBeVisible({ timeout: 90_000 });
    await expect(failed.getByTestId('export-error')).toHaveAttribute('data-code', code);
    // W10 F (lane A 08:3x): the estimate and twice it, under the §12 text
    await expect(failed.getByTestId('export-storage-advice')).toHaveText(/^This video needs about \d+ MB\. Free at least \d+ MB of disk space, then export again\.$/);
    expect((await w4(page)).pickerCalls).toEqual([]); // the first run had room: no ask
    await failed.getByRole('button', { name: 'Save to a file', exact: true }).click();
    await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
    const s = await w4(page);
    expect(s.pickerCalls).toEqual([{ suggestedName: `${TITLE}.mp4`, types: MP4_ONLY }]); // forced, although OPFS has room
    expect(s.writes).toBeGreaterThan(0);
  });
}

test('B1 STORAGE_QUOTA with no picker: the failure dialog without a "Save to a file" offer (written-spec oracle: findings §7 step 2 "and the picker exists"; T16 W10: error codes §12 l.39, l.315)', async ({ page }) => {
  await hooks(page, { picker: 'none', free: ROOM, opfsFault: 'quota' }); await openEditor(page, textDoc(2000), TITLE);
  await pressExport(page);
  const failed = failedOf(page); await expect(failed).toBeVisible({ timeout: 90_000 });
  await expect(failed.getByTestId('export-error')).toHaveAttribute('data-code', 'STORAGE_QUOTA');
  await expect(failed.getByRole('button', { name: 'Save to a file', exact: true })).toHaveCount(0);
  await expect(failed.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0); // lane A: no "Try again"
  await expect(failed.getByRole('button', { name: 'Close', exact: true })).toBeVisible();
  await expect(page.getByText(/^Export failed: /)).toHaveCount(0);
});

test('R40 the stale sweep skips an export whose download link is live; another export-*.mp4 older than 2 min is deleted (written-spec oracle: D30 Q-G, findings §7 "older than 2 min")', async ({ page }) => {
  await hooks(page, { picker: 'handle', free: ROOM }); await openEditor(page, textDoc(2000), TITLE);
  await page.evaluate(async () => {
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
    const w = await (await dir.getFileHandle('export-1.mp4', { create: true })).createWritable(); await w.write('x'); await w.close();
  });
  await pressExport(page); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  const live = (await opfsExports(page)).filter(n => n !== 'export-1.mp4');
  expect(live.length).toBe(1);
  const removed = await page.evaluate(async () => { const s = '/src/export/sinks.ts', { cleanStaleExports } = await import(s); return cleanStaleExports(Date.now() + 180_000); });
  expect(removed).toEqual(['export-1.mp4']);
  expect(await opfsExports(page)).toEqual(live);
  // The live file still downloads through the success modal's link.
  const download = page.waitForEvent('download');
  await successOf(page).getByRole('link', { name: 'Download Video' }).click();
  expect((await download).suggestedFilename()).toBe(`${TITLE}.mp4`);
});
