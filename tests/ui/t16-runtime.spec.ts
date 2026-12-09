// SPDX-License-Identifier: AGPL-3.0-only
// T16 W5 export job in real Chromium (apps/web/src/editor/export-job.tsx, export/job.ts, library.tsx ExportsList). WRITTEN, NOT RUN: listed only
// (`playwright test --list`). Each test starts with its plan row id (t16-plan §4 rows B6, B7, B8, B10, A12; §5 R1). Oracles:
//   "written-spec oracle" = a string or rule in part 3 §45.6 l.322 (top bar), §44.8 l.258 (success modal), findings §7 l.120 (steps),
//                           ticket l.177-187, typed here as a literal
//   "formula oracle"      = a number computed here by hand (frames = ceil(duration x fps); MiB = bytes / 2^20), not read back from the code
//   "provisional"         = a T16 choice that is not Xapp parity (the Export notes list, the Library row layout)
// The pure texts are tests/t16-job.test.ts; the markup is tests/t16-job-ui.test.ts. This file is wiring.
// Fixtures: textDoc(ms) is a text-only 1920x1080 30 fps timeline (no media asset to read), so the real export runs. The long ones (120 s,
// 3600 frames) are for tests that must catch the job mid-run and then cancel it; if the runner finishes one before the assertions, look there first.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { clip, guard, intents, openEditor, richDoc, skipTour, stored, watchIntents } from './t02-support';
import { OPUS_MESSAGE, makeAudioClip, mkDoc, runExport, setup } from './t16a-support';
import { confirmCancel } from './t16-cancel-support';

test.beforeEach(async ({ page }) => { await skipTour(page); });

const TITLE = 'Runtime Reel';
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const successOf = (page: Page) => page.getByRole('dialog', { name: 'Rendering Success!' });
const barOf = (page: Page) => page.getByRole('status', { name: 'Export progress' });
const stepsOf = (page: Page) => barOf(page).getByRole('list', { name: 'Export steps' }).getByRole('listitem');
const percentOf = async (page: Page) => Number(/^Exporting (\d+) %$/.exec(await page.getByTestId('export-progress').innerText())?.[1] ?? NaN);
const textDoc = (ms: number) => richDoc({ duration: ms, items: richDoc().items.filter(i => i.id === 'title').map(i => ({ ...i, display: { from: 0, to: ms }, trim: { from: 0, to: ms } })), markers: [] });
/** True while a leave-page handler asks to cancel the unload. */
const leaveGuarded = (page: Page) => page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
/** Opens the dialog and presses its Export button (the dialog closes at once). */
async function startFromDialog(page: Page, filename?: string) {
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  if (filename) await dialogOf(page).getByRole('textbox', { name: 'Filename', exact: true }).fill(filename);
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toHaveCount(0);
}
/** Waits for the top bar to show the job past 0 %, so the job is certainly running. */
const running = async (page: Page) => { await expect(barOf(page)).toBeVisible(); await expect.poll(() => percentOf(page), { timeout: 60_000 }).toBeGreaterThan(0); };

test('B6 pressing Export closes the dialog, the top bar reads "Exporting N %" with Cancel, and the leave-page warning is armed (written-spec oracle: part 3 §45.6 l.322)', async ({ page }) => {
  const leaks = guard(page); await openEditor(page, textDoc(120_000), TITLE);
  expect(await leaveGuarded(page)).toBe(false); // baseline: nothing else in the editor asks before leaving
  await startFromDialog(page);
  await expect(barOf(page)).toBeVisible(); await expect(page.getByTestId('export-progress')).toHaveText(/^Exporting \d+ %$/);
  await expect(barOf(page).getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  await running(page); await expect(dialogOf(page)).toHaveCount(0); expect(await leaveGuarded(page)).toBe(true);
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
  expect(await leaveGuarded(page)).toBe(false); // not armed once the job has ended
  expect(leaks).toEqual([]); // no billing, proxy or provider request
});

test('B6 the editor stays usable during the export: an edit made mid-job is applied and saved (written-spec oracle: part 3 §45.6 l.322 "not modal")', async ({ page }) => {
  const id = await openEditor(page, textDoc(120_000), TITLE); await watchIntents(page);
  await startFromDialog(page); await running(page);
  await clip(page, 'title').click(); await page.keyboard.press('m'); // M adds a marker at the playhead (t02-keys), a document edit
  expect((await intents(page)).map(l => l.intent.type)).toEqual(['addMarker']);
  expect((await intents(page))[0].outcome).toEqual({ ok: true });
  await expect.poll(async () => JSON.parse((await stored(page, id)).live).markers.length).toBe(1);
  await expect(barOf(page)).toBeVisible(); // still exporting
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
});

/** The job's own end, read from export/index.ts (the top bar has already dropped the job after a confirmed cancel, so the UI can't show it). */
const jobEnd = (page: Page, renderId: string) => page.evaluate(async id => {
  const e = '/src/export/index.ts', ex = await import(e), st = await ex.awaitExport(id);
  return { status: st.status as string, code: (st.error?.code ?? null) as string | null, downloadUrl: (st.downloadUrl ?? null) as string | null };
}, renderId);
/** The agent's getExportStatus row for a job (agent/export.ts exportStatus) and the Library → Exports records. */
const agentRow = (page: Page, renderId: string) => page.evaluate(async id => { const a = '/src/agent/export.ts'; return (await import(a)).exportStatus({ renderId: id }); }, renderId);
const libraryCount = (page: Page) => page.evaluate(async () => { const s = '/src/store/database.ts', j = '/src/export/job.ts'; const { projectStore } = await import(s), { listExports } = await import(j); return (await listExports(projectStore)).length as number; });
const renderIdOf = async (page: Page) => { const id = await barOf(page).getAttribute('data-render-id'); expect(id).toBeTruthy(); return id!; };

test('B6 Cancel ends the job with no success modal, no leave-page warning and no Library record (written-spec oracle: part 3 §45.6 l.322)', async ({ page }) => {
  await openEditor(page, textDoc(120_000), TITLE); await startFromDialog(page); await running(page);
  const renderId = await renderIdOf(page);
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page);
  await expect(barOf(page)).toHaveCount(0); await expect(successOf(page)).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0); expect(await leaveGuarded(page)).toBe(false);
  // Review r1 F2: wait for the job's real end, not a fixed time (the UI already dropped it, so a late completion would not show).
  expect(await jobEnd(page, renderId)).toEqual({ status: 'failed', code: 'USER_CANCELLED', downloadUrl: null });
  await expect(successOf(page)).toHaveCount(0); expect(await libraryCount(page)).toBe(0);
  await page.getByRole('button', { name: 'Back to home' }).click(); await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Exports', exact: true }).click(); await expect(page.getByRole('heading', { name: 'No exports yet' })).toBeVisible();
});

// Review r1 F2: a cancel confirmed while the file is finished. The OPFS export file's writable holds its close() until the test lets it
// go, so the job sits in its finish step ("Exporting 100 %") while Cancel → "Cancel export" is pressed; then the close goes through.
// No picker (showSaveFilePicker removed), so the file goes to OPFS whatever the free space.
test('B6 a cancel confirmed during finalize ends the job: USER_CANCELLED, no Library record, the agent row "Export cancelled", no OPFS file left (review r1 F2; lane A ruling 14 Nov / RC 5.7 §3)', async ({ page }) => {
  await page.addInitScript(() => {
    delete (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker;
    const w = window as unknown as { __closing: boolean; __releaseClose: () => void };
    w.__closing = false;
    const released = new Promise<void>(r => { w.__releaseClose = r; });
    const orig = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function (this: FileSystemFileHandle, x?: FileSystemCreateWritableOptions) {
      const real = await orig.call(this, x);
      if (!this.name.startsWith('export-')) return real;
      return new WritableStream({
        write: c => real.write(c as never),
        close: async () => { w.__closing = true; await released; await real.close(); },
        abort: r => real.abort(r),
      }) as unknown as FileSystemWritableFileStream;
    };
  });
  await openEditor(page, textDoc(2000), TITLE); await startFromDialog(page);
  await expect(barOf(page)).toBeVisible(); const renderId = await renderIdOf(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __closing: boolean }).__closing), { timeout: 90_000 }).toBe(true);
  await expect(barOf(page)).toBeVisible(); // the job is in its finish step, still running
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page);
  await expect(barOf(page)).toHaveCount(0);
  await page.evaluate(() => (window as unknown as { __releaseClose: () => void }).__releaseClose());
  expect(await jobEnd(page, renderId)).toEqual({ status: 'failed', code: 'USER_CANCELLED', downloadUrl: null });
  expect(await agentRow(page, renderId)).toMatchObject({ success: true, status: 'failed', downloadUrl: null, error: 'Export cancelled' });
  expect(await libraryCount(page)).toBe(0);
  await expect(successOf(page)).toHaveCount(0); await expect(page.getByRole('dialog', { name: 'Export failed' })).toHaveCount(0);
  const left = await page.evaluate(async () => {
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
    const n: string[] = []; for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) n.push(name);
    return n.filter(x => /^export-.*\.mp4$/.test(x));
  });
  expect(left).toEqual([]);
});

test('B8 the steps run in Xapp\'s order with no "Upload to cloud", and the percent only goes up (written-spec oracle: findings §7 l.120; ticket l.184)', async ({ page }) => {
  await openEditor(page, textDoc(120_000), TITLE);
  await page.evaluate(() => { // sample the label as it changes
    const w = window as unknown as { __pct: number[] }; w.__pct = [];
    new MutationObserver(() => { const m = /^Exporting (\d+) %$/.exec(document.querySelector('[data-testid="export-progress"]')?.textContent ?? ''); if (m) w.__pct.push(Number(m[1])); })
      .observe(document.body, { subtree: true, childList: true, characterData: true });
  });
  await startFromDialog(page); await running(page);
  await expect(stepsOf(page)).toHaveText(['Load fonts', 'Download assets', 'Render motion graphics', 'Mix audio', 'Encode video']);
  await expect(barOf(page).getByText('Upload to cloud')).toHaveCount(0);
  const step = (name: string) => stepsOf(page).filter({ hasText: name });
  await expect(step('Load fonts')).toHaveAttribute('data-state', 'done'); await expect(step('Download assets')).toHaveAttribute('data-state', 'done');
  for (const s of ['Render motion graphics', 'Mix audio', 'Encode video']) await expect(step(s)).toHaveAttribute('data-state', 'active');
  await expect.poll(() => page.evaluate(() => (window as unknown as { __pct: number[] }).__pct.length)).toBeGreaterThan(2);
  await barOf(page).getByRole('button', { name: 'Cancel', exact: true }).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
  const seen = await page.evaluate(() => (window as unknown as { __pct: number[] }).__pct);
  expect(seen).toEqual([...seen].sort((a, b) => a - b)); // never goes back
});

test('B8 progress arrives through onProgress every 5 frames, then once at the last frame, then finalize (formula oracle: 2 s x 30 fps = 60 frames; ticket l.182)', async ({ page }) => {
  const id = await openEditor(page, textDoc(2000), TITLE);
  const run = await runExport(page, id, {}, undefined, false);
  expect(run.status, `${run.error?.code}: ${run.error?.message}`).toBe('completed');
  const render = run.samples.filter(p => p.phase === 'render');
  expect(render.map(p => p.frame)).toEqual([5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60]);
  for (const p of render) { expect(p.frames).toBe(60); expect(p.etaMs).not.toBeNull(); }
  expect(run.samples[run.samples.length - 1]).toMatchObject({ phase: 'finalize', frame: 60, frames: 60, percent: 100 });
});

test('A12 / B7 / R1 the success modal: "Rendering Success!", file name, duration m:ss.d, size N.N MB, Download Video link that downloads (written-spec oracle: part 3 §44.8 l.258; formula oracle for the size)', async ({ page }) => {
  const leaks = guard(page); await openEditor(page, textDoc(2000), TITLE); await startFromDialog(page, 'Reel One');
  const modal = successOf(page); await expect(modal).toBeVisible({ timeout: 90_000 });
  await expect(barOf(page)).toHaveCount(0); expect(await leaveGuarded(page)).toBe(false);
  await expect(modal.getByRole('heading', { name: 'Rendering Success!' })).toBeVisible();
  await expect(modal.getByTestId('export-filename')).toHaveText('Reel One.mp4');
  await expect(modal.getByTestId('export-duration')).toHaveText('0:02.0'); // 60 frames / 30 fps
  const bytes = await page.evaluate(async () => { const s = '/src/store/database.ts', j = '/src/export/job.ts'; const { projectStore } = await import(s), { listExports } = await import(j); return (await listExports(projectStore))[0].bytes as number; });
  await expect(modal.getByTestId('export-size')).toHaveText(`${(bytes / 1048576).toFixed(1)} MB`);
  await expect(modal.getByTestId('export-size')).toHaveText(/^\d+\.\d MB$/);
  await expect(modal.getByText('Saved to Library → Exports.')).toBeVisible();
  const link = modal.getByRole('link', { name: 'Download Video' }); await expect(link).toHaveAttribute('href', /^blob:/); await expect(link).toHaveAttribute('download', 'Reel One.mp4');
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  expect(download.suggestedFilename()).toBe('Reel One.mp4');
  await modal.getByRole('button', { name: 'Close', exact: true }).click(); await expect(modal).toHaveCount(0);
  expect(leaks).toEqual([]);
});

test('B7 / R1 after success Library → Exports has a row with the file name and size, and its Download link downloads (written-spec oracle: ticket l.185; provisional: row layout)', async ({ page }) => {
  await openEditor(page, textDoc(2000), TITLE); await startFromDialog(page, 'Reel Two');
  await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  const modalSize = await successOf(page).getByTestId('export-size').innerText();
  await successOf(page).getByRole('button', { name: 'Close', exact: true }).click(); await expect(successOf(page)).toHaveCount(0);
  // Client-side navigation: the download link lives as long as this tab's job (a reload would show "File not kept in this tab").
  await page.getByRole('button', { name: 'Back to home' }).click(); await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Exports', exact: true }).click();
  const row = page.getByRole('region', { name: 'Exports' }).or(page.locator('[aria-label="Exports"]')).locator('article').filter({ hasText: 'Reel Two.mp4' });
  await expect(row).toHaveCount(1); await expect(row).toContainText(modalSize); await expect(row).toContainText('1920×1080'); await expect(row).toContainText('0:02.0');
  const [download] = await Promise.all([page.waitForEvent('download'), row.getByRole('link', { name: 'Download', exact: true }).click()]);
  expect(download.suggestedFilename()).toBe('Reel Two.mp4');
});

// Review r2 N2: Library → Exports follows releases (export/index.ts watchExports), and a click on a link that went stale before the
// list re-rendered is cancelled (library.tsx ExportsList onClick re-reads getExportStatus). The stale click is made in the same task as
// the release, so the list cannot have re-rendered in between; a window listener (after React's root listener) reads defaultPrevented.
test('B7 / N2 two exports of one project: Library → Exports shows the newer with a live link, the older "File not kept in this tab" without the revoked URL, and a click on a link released under the list is cancelled with no download (review r2 N2; D26 lane C, F9)', async ({ page }) => {
  await openEditor(page, textDoc(2000), TITLE);
  const exportAs = async (name: string) => {
    await startFromDialog(page, name); await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
    const href = await successOf(page).getByRole('link', { name: 'Download Video' }).getAttribute('href'); expect(href).toMatch(/^blob:/);
    await successOf(page).getByRole('button', { name: 'Close', exact: true }).click(); await expect(successOf(page)).toHaveCount(0);
    return href!;
  };
  const oldUrl = await exportAs('Hold One'), newUrl = await exportAs('Hold Two');
  const ids = await page.evaluate(async () => { const s = '/src/store/database.ts', j = '/src/export/job.ts'; const { projectStore } = await import(s), { listExports } = await import(j);
    return Object.fromEntries((await listExports(projectStore)).map((r: { filename: string; renderId: string }) => [r.filename, r.renderId])) as Record<string, string>; });
  expect(Object.keys(ids).sort()).toEqual(['Hold One.mp4', 'Hold Two.mp4']);
  // F9: the second completion released the first (same project), and the agent row agrees.
  expect(await agentRow(page, ids['Hold One.mp4'])).toMatchObject({ status: 'completed', downloadUrl: null });
  expect(await agentRow(page, ids['Hold Two.mp4'])).toMatchObject({ status: 'completed', downloadUrl: newUrl });

  await page.getByRole('button', { name: 'Back to home' }).click(); await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Library' }).click();
  await page.getByRole('tab', { name: 'Exports', exact: true }).click();
  const list = page.locator('[aria-label="Exports"]'), rowOf = (name: string) => list.locator('article').filter({ hasText: name });
  await expect(rowOf('Hold One.mp4')).toContainText('File not kept in this tab'); await expect(rowOf('Hold One.mp4').getByRole('link')).toHaveCount(0);
  await expect(page.locator(`a[href="${oldUrl}"]`)).toHaveCount(0); // the revoked URL is offered nowhere
  const live = rowOf('Hold Two.mp4').getByRole('link', { name: 'Download', exact: true });
  await expect(live).toHaveAttribute('href', newUrl);
  let downloads = 0; page.on('download', () => { downloads++; });
  const [download] = await Promise.all([page.waitForEvent('download'), live.click()]);
  expect(download.suggestedFilename()).toBe('Hold Two.mp4'); expect(downloads).toBe(1);

  // Release the live export and click its link in the same task: the rendered href is now revoked.
  const stale = await page.evaluate(async id => {
    const e = '/src/export/index.ts', ex = await import(e);
    const a = [...document.querySelectorAll<HTMLAnchorElement>('[aria-label="Exports"] a.export-download')].find(x => x.download === 'Hold Two.mp4')!;
    let prevented: boolean | null = null;
    const seen = (ev: MouseEvent) => { prevented = ev.defaultPrevented; ev.preventDefault(); }; // after React's handler; never navigates
    window.addEventListener('click', seen);
    const href = a.href; ex.releaseExport(id); a.click();
    window.removeEventListener('click', seen);
    return { href, prevented, url: (ex.getExportStatus(id).downloadUrl ?? null) as string | null };
  }, ids['Hold Two.mp4']);
  expect(stale).toEqual({ href: newUrl, prevented: true, url: null }); // the click was cancelled by the page itself
  await page.waitForTimeout(1500); expect(downloads).toBe(1); // no "No file" download started
  // The list then follows the release: the row shows "File not kept in this tab" without a reload.
  await expect(rowOf('Hold Two.mp4')).toContainText('File not kept in this tab'); await expect(rowOf('Hold Two.mp4').getByRole('link')).toHaveCount(0);
});

test.describe('B10 forced codec fallback', () => {
  test.skip(!ffmpegAvailable(), 'ffmpeg makes the audio source media');
  test.setTimeout(180_000);
  test('B10 with AAC-LC forced off, the success modal lists the Opus message under "Export notes" (written-spec oracle: coordinator ruling Q-F, the exact OPUS_MESSAGE text)', async ({ page }) => {
    // exportFaults.noAac (decoders.ts) is the t16a hook that makes the pipeline's AAC probe say no, so negotiateAudio falls back to Opus.
    const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 3000 }], { fps: 30, size: { width: 320, height: 180 } }), { vid: makeAudioClip(3) }, TITLE);
    await page.evaluate(async () => { const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.noAac = true; });
    await startFromDialog(page, 'Fallback');
    const modal = successOf(page); await expect(modal).toBeVisible({ timeout: 120_000 });
    const notes = modal.getByRole('list', { name: 'Export notes' }); await expect(notes).toBeVisible(); await expect(notes.getByRole('listitem').filter({ hasText: OPUS_MESSAGE })).toHaveCount(1);
    // The sink's destination line (an internal storage name) is not a user note (lane C ruling).
    await expect(notes.getByRole('listitem').filter({ hasText: /browser storage|in memory|^Writing to / })).toHaveCount(0);
    expect(id).toBeTruthy();
  });
  test('B10 without the fault, an export with no fallback shows no "Export notes" list (provisional: the list is only drawn when there are messages)', async ({ page }) => {
    await openEditor(page, textDoc(2000), TITLE); await startFromDialog(page);
    await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
    await expect(successOf(page).getByRole('list', { name: 'Export notes' })).toHaveCount(0);
  });
});
