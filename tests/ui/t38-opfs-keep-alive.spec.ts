// SPDX-License-Identifier: AGPL-3.0-only
// T38 (D147): while Cutframe is open, one read-only lookup of the OPFS `cutframe` folder every five minutes keeps it alive.
import { test, expect, type Page } from '@playwright/test';

test.setTimeout(120_000);
const PERIOD = 300_000;

/** Records every `getDirectoryHandle('cutframe')` on the OPFS root (name '') at call entry, with its create option. The
 *  test's own seeding call is marked `seed`. A pulse is a call that is not a seed and has create not true. */
const recorder = (page: Page) => page.addInitScript(() => {
  const w = window as any, original = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
  w.__t38 = { calls: [] as { create: unknown; seed: boolean }[], seeding: false };
  FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (this: FileSystemDirectoryHandle, name: string, options?: FileSystemGetDirectoryOptions) {
    if (this.name === '' && name === 'cutframe') w.__t38.calls.push({ create: options?.create, seed: w.__t38.seeding });
    return original.call(this, name, options);
  };
});
const calls = (page: Page) => page.evaluate(() => (window as any).__t38.calls as { create: unknown; seed: boolean }[]);
const pulses = async (page: Page) => (await calls(page)).filter(c => !c.seed && c.create !== true).length;
/** An empty `cutframe` folder in this disposable context, made by the test and recorded as a seed. The flag is set and
 *  cleared around the one synchronous call, so an App call during the awaits is never marked as the seed. */
const seed = (page: Page) => page.evaluate(async () => {
  const w = window as any, root = await navigator.storage.getDirectory();
  w.__t38.seeding = true; const made = root.getDirectoryHandle('cutframe', { create: true }); w.__t38.seeding = false;
  await made;
});
/** Real waits only (page timers are faked): OPFS round trips from the page, then a short Node-side pause. */
const settle = async (page: Page) => {
  for (let i = 0; i < 3; i++) await page.evaluate(() => navigator.storage.getDirectory().then(() => undefined));
  await new Promise(resolve => setTimeout(resolve, 200));
};
const stays = async (page: Page, count: number, at: string) => { await settle(page); expect(await pulses(page), `pulses at ${at}`).toBe(count); };
const rises = async (page: Page, count: number, at: string) => {
  await expect.poll(() => pulses(page), { message: `pulses at ${at}` }).toBe(count);
  await stays(page, count, at);
};
const transition = (page: Page, type: 'pagehide' | 'pageshow', persisted: boolean) =>
  page.evaluate(([type, persisted]) => { window.dispatchEvent(new PageTransitionEvent(type, { persisted })); }, [type, persisted] as const);

test('T38: App looks up the folder read-only every 5 min, hidden too; pagehide stops it, a persisted pageshow re-arms once', async ({ page }) => {
  await recorder(page);
  // Precedent t18a-link row 4: pauseAt before the first goto, so App mounts, and its interval starts, under a paused clock.
  await page.clock.install({ time: new Date('2026-12-01T10:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-01T11:00:00Z'));
  await page.goto('/');
  await expect(page.getByRole('navigation', { name: 'Main navigation' })).toBeVisible();
  await seed(page);
  expect((await calls(page)).filter(c => c.seed), 'the recorder sees the seed on the OPFS root').toEqual([{ create: true, seed: true }]);
  await stays(page, 0, 'mount');

  await page.clock.runFor(PERIOD - 1);
  await stays(page, 0, '+299,999 ms');
  await page.clock.runFor(1);
  await rises(page, 1, '+300,000 ms');

  // Hidden partway through the second period: the schedule carries on.
  await page.clock.runFor(100_000);
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(PERIOD - 100_000 - 1);
  await stays(page, 1, '+599,999 ms (hidden)');
  await page.clock.runFor(1);
  await rises(page, 2, '+600,000 ms (hidden)');

  // Leaving into the back-forward cache stops the schedule.
  await transition(page, 'pagehide', true);
  await page.clock.runFor(PERIOD);
  await stays(page, 2, 'one period after a persisted pagehide');
  await page.clock.runFor(PERIOD);
  await stays(page, 2, 'two periods after a persisted pagehide');

  // Restored twice: exactly one interval, first due one period later.
  await transition(page, 'pageshow', true);
  await transition(page, 'pageshow', true);
  await page.clock.runFor(PERIOD - 1);
  await stays(page, 2, '299,999 ms after a persisted pageshow');
  await page.clock.runFor(1);
  await rises(page, 3, '300,000 ms after a persisted pageshow');

  // A final leave stops it for good.
  await transition(page, 'pagehide', false);
  await page.clock.runFor(PERIOD);
  await stays(page, 3, 'one period after the final pagehide');
  await page.clock.runFor(PERIOD);
  await stays(page, 3, 'two periods after the final pagehide');

  const created = (await calls(page)).filter(c => !c.seed && c.create !== true).map(c => c.create);
  expect(created, 'three pulses in all').toHaveLength(3);
  for (const create of created) expect([undefined, false], 'every pulse has creation disabled').toContain(create);
});

test('T38: the binder\'s disposer ends it for good, and a tick whose interval stopped never makes its lookup', async ({ page }) => {
  await recorder(page);
  // A truly App-free same-origin document: Vite dev answers unknown paths with the App's index.html, whose own binder would
  // answer the pageshow below.
  await page.route('**/t38-blank.html', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>T38</title>' }));
  await page.clock.install({ time: new Date('2026-12-01T10:00:00Z') });
  await page.clock.pauseAt(new Date('2026-12-01T11:00:00Z'));
  await page.goto('/t38-blank.html');
  await seed(page);
  // `hold()` makes the next root requests wait until `release()`. settle() asks for the root too, so it runs only when released.
  await page.evaluate(async () => {
    const w = window as any, storage = navigator.storage, getDirectory = storage.getDirectory.bind(storage);
    w.__t38.hold = () => { w.__t38.held = 0; w.__t38.gate = new Promise<void>(resolve => { w.__t38.release = () => { w.__t38.gate = undefined; resolve(); }; }); };
    storage.getDirectory = async () => { if (w.__t38.gate) { w.__t38.held++; await w.__t38.gate; } return getDirectory(); };
    const p = '/src/store/media.ts', { bindOpfsKeepAlive } = await import(p);
    w.__t38.dispose = bindOpfsKeepAlive();
  });
  const held = () => page.evaluate(() => (window as any).__t38.held as number);
  await page.clock.runFor(PERIOD);
  await rises(page, 1, 'the first tick');

  // A tick waits for the root; leaving and a back-forward restore arm a new interval; the old tick must not look up.
  await page.evaluate(() => (window as any).__t38.hold());
  await page.clock.runFor(PERIOD);
  await expect.poll(held, { message: 'the second tick asks for the root' }).toBe(1);
  await transition(page, 'pagehide', true);
  await transition(page, 'pageshow', true);
  await page.evaluate(() => (window as any).__t38.release());
  await stays(page, 1, 'the root arrives after pagehide and pageshow');

  // The re-armed interval's tick waits for the root; the exact disposer the binder returned runs; then the root arrives.
  await page.evaluate(() => (window as any).__t38.hold());
  await page.clock.runFor(PERIOD);
  await expect.poll(held, { message: 'the re-armed interval\'s tick asks for the root' }).toBe(1);
  await page.evaluate(() => (window as any).__t38.dispose());
  await page.evaluate(() => (window as any).__t38.release());
  await stays(page, 1, 'the root arrives after dispose');

  await page.clock.runFor(2 * PERIOD);
  await stays(page, 1, 'two periods after dispose');
  await transition(page, 'pageshow', true);
  await page.clock.runFor(PERIOD);
  await stays(page, 1, 'one period after a persisted pageshow that followed dispose');
});
