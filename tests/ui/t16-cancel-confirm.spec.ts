// SPDX-License-Identifier: AGPL-3.0-only
// T16 export Cancel confirm in real Chromium (apps/web/src/editor/export-job.tsx CancelConfirm). WRITTEN, NOT RUN. Oracle:
//   "lane A ruling 14 Nov / RC 5.7 §3" = the top bar's Cancel opens a confirm; "Keep exporting", Escape or a left click on the overlay keep the
//                           export going (right-click and ctrl-click are ignored); "Cancel export" aborts and resets at once (top bar gone,
//                           no failure dialog, no leave-page warning); focus opens on "Keep exporting"; no close X. Typed here as literals.
// The markup is tests/t16-cancel-confirm.test.ts. Fixture: a 120 s text-only timeline (3600 frames) so the job is still running while the
// confirm is open (as t16-runtime.spec.ts); if the runner finishes it first, look there.
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { openEditor, richDoc, skipTour } from './t02-support';
import { confirmCancel, confirmOf } from './t16-cancel-support';

test.beforeEach(async ({ page }) => { await skipTour(page); });

const TITLE = 'Cancel Reel';
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const barOf = (page: Page) => page.getByRole('status', { name: 'Export progress' });
const barCancel = (page: Page) => barOf(page).getByRole('button', { name: 'Cancel', exact: true });
const percentOf = async (page: Page) => Number(/^Exporting (\d+) %$/.exec(await page.getByTestId('export-progress').innerText())?.[1] ?? NaN);
const textDoc = (ms: number) => richDoc({ duration: ms, items: richDoc().items.filter(i => i.id === 'title').map(i => ({ ...i, display: { from: 0, to: ms }, trim: { from: 0, to: ms } })), markers: [] });
/** True while a leave-page handler asks to cancel the unload. */
const leaveGuarded = (page: Page) => page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
async function startFromDialog(page: Page) {
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toHaveCount(0);
}
const running = async (page: Page) => { await expect(barOf(page)).toBeVisible(); await expect.poll(() => percentOf(page), { timeout: 60_000 }).toBeGreaterThan(0); };
/** Starts a long export, waits until it runs, and opens the confirm. */
async function openConfirm(page: Page) {
  await openEditor(page, textDoc(120_000), TITLE); await startFromDialog(page); await running(page);
  await barCancel(page).click(); await expect(confirmOf(page)).toBeVisible();
}
/** A point on the overlay: the viewport's top-left corner, outside the 360 px centred card. */
async function overlayPoint(page: Page) {
  const box = await confirmOf(page).boundingBox(); expect(box).not.toBeNull();
  expect(box!.x).toBeGreaterThan(5); expect(box!.y).toBeGreaterThan(5); // the card does not cover (5, 5)
  return { x: 5, y: 5 };
}
/** The export is still going: the bar is there, the guard is armed and the percent moves past where it was. */
async function stillExporting(page: Page) {
  await expect(barOf(page)).toBeVisible(); expect(await leaveGuarded(page)).toBe(true);
  const before = await percentOf(page); await expect.poll(() => percentOf(page), { timeout: 30_000 }).toBeGreaterThan(before);
}
/** A point on the card's own top padding (base dialog padding 1.5rem, style.css l.14): centred, 8 px below the border, so the target
 *  is the <dialog> itself, as for an overlay click, but the point is inside its box (review r1 F11). */
async function paddingPoint(page: Page) {
  const box = (await confirmOf(page).boundingBox())!;
  const p = { x: box.x + box.width / 2, y: box.y + 8 };
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('dialog.export-cancel-confirm') ?? false, p)).toBe(true);
  return p;
}

test('Cancel confirm (a): the top bar Cancel opens the confirm and the export keeps running; focus is on "Keep exporting" (lane A ruling 14 Nov)', async ({ page }) => {
  await openConfirm(page);
  await expect(confirmOf(page).getByRole('heading', { name: 'Cancel the export?' })).toBeVisible();
  await expect(confirmOf(page).getByRole('button', { name: 'Keep exporting', exact: true })).toBeFocused();
  await expect(barOf(page)).toBeVisible(); expect(await percentOf(page)).toBeGreaterThan(0); expect(await leaveGuarded(page)).toBe(true);
  const buttons = confirmOf(page).getByRole('button'); await expect(buttons).toHaveText(['Keep exporting', 'Cancel export']); // Keep left, Cancel export right
});

test('Cancel confirm (b): "Keep exporting" closes it and the export goes on', async ({ page }) => {
  await openConfirm(page);
  await confirmOf(page).getByRole('button', { name: 'Keep exporting', exact: true }).click();
  await expect(confirmOf(page)).toHaveCount(0); await stillExporting(page);
  await barCancel(page).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0); // leave no job behind
});

test('Cancel confirm (c): Escape closes it and the export goes on', async ({ page }) => {
  await openConfirm(page);
  await page.keyboard.press('Escape');
  await expect(confirmOf(page)).toHaveCount(0); await stillExporting(page);
  await barCancel(page).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
});

test('Cancel confirm (d): a left click on the card\'s own padding is not an overlay click; a left click on the overlay keeps exporting; a right-click and a ctrl-click on it are ignored (review r1 F11)', async ({ page }) => {
  await openConfirm(page);
  const pad = await paddingPoint(page);
  await page.mouse.click(pad.x, pad.y); await expect(confirmOf(page)).toBeVisible();
  await page.waitForTimeout(300); await expect(confirmOf(page)).toBeVisible(); // nothing closes it a moment later either
  const { x, y } = await overlayPoint(page);
  await page.mouse.click(x, y, { button: 'right' }); await expect(confirmOf(page)).toBeVisible();
  await page.keyboard.down('Control'); await page.mouse.click(x, y); await page.keyboard.up('Control'); await expect(confirmOf(page)).toBeVisible();
  await page.mouse.click(x, y); // plain left click
  await expect(confirmOf(page)).toHaveCount(0); await stillExporting(page);
  await barCancel(page).click(); await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
});

test('Cancel confirm (e): "Cancel export" resets at once: no bar, no dialog, no failure dialog, no leave-page warning, the Export button is back', async ({ page }) => {
  await openConfirm(page);
  await confirmCancel(page);
  await expect(barOf(page)).toHaveCount(0); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Export failed' })).toHaveCount(0);
  expect(await leaveGuarded(page)).toBe(false);
  await expect(page.getByRole('button', { name: 'Export', exact: true })).toBeVisible();
  await page.waitForTimeout(1000); // a late end of the aborted job must open nothing
  await expect(barOf(page)).toHaveCount(0); await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Export failed' })).toHaveCount(0); await expect(page.getByRole('dialog', { name: 'Rendering Success!' })).toHaveCount(0);
});

test('Cancel confirm (f): there is no close X in the confirm', async ({ page }) => {
  await openConfirm(page);
  await expect(confirmOf(page).getByRole('button')).toHaveCount(2);
  await expect(confirmOf(page).getByRole('button', { name: /close|×/i })).toHaveCount(0);
  await expect(confirmOf(page)).not.toContainText('×');
  await confirmCancel(page); await expect(barOf(page)).toHaveCount(0);
});
