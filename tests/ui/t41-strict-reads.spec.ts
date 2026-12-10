// SPDX-License-Identifier: AGPL-3.0-only
// T41 in Chromium: StrictMode runs the Settings Profile effect twice in development, so each stored value is read twice. Every
// read is held, then answered in a set order: the live run's answer opens the control, the user changes it, and the stale run's
// answer lands after. The change stays and is what is saved, for the Name and for Reference behaviour.
import { test, expect, type Page } from '@playwright/test';
import { guard, skipTour } from './t02-support';

test.use({ viewport: { width: 1400, height: 900 } });
const leaks = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => { leaks.set(page, guard(page)); await skipTour(page); });
test.afterEach(async ({ page }) => { expect(leaks.get(page), 'requests that left localhost').toEqual([]); });

type Key = 'profile' | 'parity-mode';
type Held = { r: IDBRequest; answered: boolean; done: boolean };
type Hold = { calls: Record<Key, number>; held: Record<Key, Held[]>; release: (key: Key, i: number) => void };
const row = (page: Page, store: string, id: string) => page.evaluate(async ({ store, id }) => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return projectStore.row(store, id); }, { store, id });
/** Holds the first 2 reads of the profile and parity rows (the double run), in call order; later reads, the test's own, pass.
 *  An entry is ready once its answer is in and its transaction is over, so a released answer reaches the page in microtasks only. */
const hold = (page: Page) => page.addInitScript(() => {
  const get = IDBObjectStore.prototype.get, calls: Hold['calls'] = { profile: 0, 'parity-mode': 0 }, held: Hold['held'] = { profile: [], 'parity-mode': [] };
  (window as unknown as { __t41: Hold }).__t41 = { calls, held, release: (key, i) => { held[key][i].r.dispatchEvent(new Event('success')); } };
  IDBObjectStore.prototype.get = function (key) {
    const r = get.call(this, key);
    if (this.name === 'settings' && (key === 'profile' || key === 'parity-mode') && ++calls[key] <= 2) {
      const h: Held = { r, answered: false, done: false };
      held[key].push(h);
      r.addEventListener('success', e => { if (e.isTrusted) { e.stopImmediatePropagation(); h.answered = true; } });
      r.transaction!.addEventListener('complete', () => { h.done = true; });
    }
    return r;
  };
});
const reads = (page: Page) => page.evaluate(() => {
  const { calls, held } = (window as unknown as { __t41: Hold }).__t41;
  return { calls: [calls.profile, calls['parity-mode']], ready: [held.profile, held['parity-mode']].map(l => l.filter(h => h.answered && h.done).length) };
});
const release = (page: Page, key: Key, i: number) => page.evaluate(({ key, i }) => (window as unknown as { __t41: Hold }).__t41.release(key, i), { key, i });

test('T41: a Name typed after the control opens stays and is saved when the stale StrictMode read answers later', async ({ page }) => {
  await page.goto('/settings');
  await page.evaluate(async () => { const s = '/src/store/database.ts'; const { projectStore } = await import(s); await projectStore.putRow('settings', { id: 'profile', name: 'Grace Hopper' }); });
  await hold(page);
  await page.reload();
  const name = page.getByRole('textbox', { name: 'Name', exact: true }), toggle = page.getByRole('switch', { name: 'Reference behaviour' });
  await expect.poll(() => reads(page), 'StrictMode reads each stored value twice').toEqual({ calls: [2, 2], ready: [2, 2] });
  await expect(name).toBeDisabled(); await expect(toggle).toBeDisabled();
  await release(page, 'profile', 1); // the live run's answer opens the Name
  await expect(name).toBeEnabled(); await expect(name).toHaveValue('Grace Hopper');
  await name.fill('Ada Lovelace');
  // The stale answer, then in a later call the switch's live answer: the stale update is queued before the switch's, so the
  // render that opens the switch has handled the stale answer too.
  await release(page, 'profile', 0);
  await release(page, 'parity-mode', 1);
  await expect(toggle).toBeEnabled();
  await expect(name).toHaveValue('Ada Lovelace');
  await name.blur();
  await expect.poll(() => row(page, 'settings', 'profile')).toMatchObject({ name: 'Ada Lovelace' });
});

test('T41: Reference behaviour changed after it opens stays when the stale StrictMode read answers later', async ({ page }) => {
  await page.goto('/settings');
  await hold(page);
  await page.reload();
  const name = page.getByRole('textbox', { name: 'Name', exact: true }), toggle = page.getByRole('switch', { name: 'Reference behaviour' });
  await expect.poll(() => reads(page), 'StrictMode reads each stored value twice').toEqual({ calls: [2, 2], ready: [2, 2] });
  await expect(name).toBeDisabled(); await expect(toggle).toBeDisabled();
  await release(page, 'parity-mode', 1); // the live run's answer opens the switch
  await expect(toggle).toBeEnabled(); await expect(toggle).not.toBeChecked();
  await toggle.check();
  await expect.poll(() => row(page, 'settings', 'parity-mode')).toMatchObject({ enabled: true });
  // The stale answer, then in a later call the Name's live answer: the render that opens the Name has handled the stale answer too.
  await release(page, 'parity-mode', 0);
  await release(page, 'profile', 1);
  await expect(name).toBeEnabled();
  await expect(toggle).toBeChecked();
  expect(await row(page, 'settings', 'parity-mode')).toMatchObject({ enabled: true });
});
