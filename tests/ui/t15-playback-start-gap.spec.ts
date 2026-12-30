// SPDX-License-Identifier: AGPL-3.0-only
// T15: a clip of another source, the film's first one with sound, starts while the clock runs. That must not hold up the page. Gated like
// t15-playback-mount.spec.ts (set T15_LONG=1, and have the fixture store: S1 and S2), and the same film: S1 (no sound) at [0, 10) and [10, 20)
// on V1, S2 (with a tone) at [14 s, 20 s) on V2.
// Written-spec oracle (findings §5, part 5 §53.8.3): one paint per frame index at 30 fps, so a picture lasts 33.3 ms, and a longer gap between
// two animation frames can skip one. Rules, fixed before any run, for two windows of the film clock: 0 to 1 s, and from S2's mount (PREROLL_MS
// before its start) to 300 ms after its handoff (from the decoder pool to its element), never ending before 14.3 s:
// 1. no gap between two animation frames that touches a window is 34 ms or longer;
// 2. no two paints that touch a window are more than 68 ms apart (twice that limit): a held clock keeps the animation frames coming, but
//    nothing is painted, and no frame index is skipped either;
// 3. the first paint comes before 34 ms of the film clock: gaps count from the first paint on, so a stall across the clock's start would
//    otherwise lose the first pictures unseen.
// The first window is there because a page that starts its sound output early may move the gap to the first pictures.
// Red on 446c7130 and 82922caf, 5 of 5 runs: one gap of 46 to 58 ms at 14.10 to 14.14 s; in 2 of the 5 runs a picture was skipped.
// How it is measured: a loop of its own reads performance.now() in every animation frame, as frame() in render/playback.ts does. That loop
// starts before Play, so it runs before playback's callback in each animation frame, and it finds what one frame did in the next one: a new
// driftLog entry is a paint, with the clock reading t of that paint. A frame without a paint gets the clock of the frame before plus the gap.
// A gap ends at the clock of the frame that ends it and starts its own length before that. Gaps count from the first paint on.
import { test, expect } from '@playwright/test';
import { skipTour } from './t02-support';
import { NO_STORE, S1, fixture, haveFile, openWithVideos, videoDoc } from './t15-support';

const S2 = () => fixture('synthetic', 'S2-framecount-tone-1920x1080-30fps-10s.mp4');
test.skip(process.env.T15_LONG !== '1', 'set T15_LONG=1 to run the clip start gap check (about 40 s wall time)');
test.skip(!haveFile(S1()) || !haveFile(S2()), `S1 and S2 need the fixture store: ${NO_STORE}`);
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const SECONDS = 20, S2_FROM = 14_000, S2_MOUNT = S2_FROM - 1500, START_END = 1000, AFTER_MS = 300;
const LIMIT_MS = 34, PAINTS_MS = 2 * LIMIT_MS;
/** Every gap of PRINT_MS or more of the whole film is listed; only those that touch a window are judged. */
const PRINT_MS = 25;
/** One animation frame: performance.now(), the time the browser gives the callback, the clock reading of its paint (null: it painted
 *  nothing), and whether a clip was handed to its element in it. */
type Frame = { now: number; browser: number; t: number | null; handoff: boolean };
/** ms by performance.now(), browser by the browser's frame times; from and to on the film clock (ms). */
type Gap = { ms: number; browser: number; from: number; to: number };

test('a different source with sound starting mid-play (S2 at 14 s over S1): no gap between two animation frames of 34 ms or longer from its mount to its handoff, nor in the first second', async ({ page }) => {
  const clips = [
    { id: 'a', track: 'v1', from: 0, to: 10000, sourceDuration: 10000 },
    { id: 'b', track: 'v1', from: 10000, to: 20000, sourceDuration: 10000 },
    { id: 'c', track: 'v2', from: S2_FROM, to: 20000, sourceDuration: 10000 },
  ];
  await openWithVideos(page, videoDoc(clips, { duration: SECONDS * 1000 }), { a: { path: S1() }, b: { path: S1() }, c: { path: S2() } }, 'T15 clip start gap');
  await expect.poll(() => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.library()).assets.every((a: { processing_status: string }) => a.processing_status === 'ready' || a.processing_status === 'failed'); }), { timeout: 120_000 }).toBe(true);
  await page.waitForTimeout(1500);
  await page.evaluate(async () => {
    const p = '/src/render/playback.ts', playback = await import(p); playback.resetPlaybackStats();
    const driftLog = playback.driftLog as { t: number }[], stats = playback.playbackStats as { handoffs: number }, frames: Frame[] = [];
    (window as unknown as { startGapFrames: Frame[] }).startGapFrames = frames;
    let last: { t: number } | undefined, handoffs = 0;
    const tick = (browser: number) => {
      requestAnimationFrame(tick);
      const now = performance.now(), entry = driftLog.at(-1), before = frames.at(-1);
      if (before && entry && entry !== last) { last = entry; before.t = entry.t; }
      if (before && stats.handoffs > handoffs) { handoffs = stats.handoffs; before.handoff = true; }
      frames.push({ now, browser, t: null, handoff: false });
    };
    requestAnimationFrame(tick);
  });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: (SECONDS + 30) * 1000 }); // it pauses itself at the end
  const frames = await page.evaluate(() => (window as unknown as { startGapFrames: Frame[] }).startGapFrames);

  const gaps: Gap[] = [], paints: Gap[] = []; // paints: from one paint to the next
  let clock = NaN, first = NaN, end = NaN, handoff = NaN, before: Frame | null = null, painted: Frame | null = null;
  for (const f of frames) {
    const ms: number = before ? f.now - before.now : 0, to: number = f.t ?? clock + ms; // NaN before the first paint
    if (before && !Number.isNaN(clock)) gaps.push({ ms, browser: f.browser - before.browser, from: to - ms, to });
    if (f.t !== null) {
      if (painted) paints.push({ ms: f.now - painted.now, browser: f.browser - painted.browser, from: painted.t!, to: f.t }); else first = f.t;
      painted = f; end = f.t;
    }
    if (f.handoff && to >= S2_MOUNT && Number.isNaN(handoff)) handoff = to; // S1's two handoffs are at about 0.3 and 10.3 s
    clock = to; before = f;
  }
  const windows = [[0, START_END], [S2_MOUNT, Math.max(S2_FROM, handoff) + AFTER_MS]];
  const inWindow = (g: Gap) => windows.some(([from, to]) => g.to >= from && g.from <= to);
  const text = (g: Gap) => `${g.ms.toFixed(1)} ms at ${(g.to / 1000).toFixed(3)} s (browser: ${g.browser.toFixed(1)})`;
  const listed = gaps.filter(g => g.ms >= PRINT_MS).map(text).join(', ') || 'none';
  test.info().annotations.push({ type: 'measured', description: `first paint at ${first} ms, S2's handoff at ${handoff.toFixed(1)} ms; gaps of ${PRINT_MS} ms or more in the whole film: ${listed}` });

  expect(first, 'the first picture came late: the film clock at the first paint (ms)').toBeLessThan(LIMIT_MS);
  expect(handoff, `S2 did not start, or it was not handed to its element: no handoff from ${S2_MOUNT} ms of the film clock on`).toBeGreaterThanOrEqual(S2_MOUNT);
  expect(end, `the record ends less than ${AFTER_MS} ms after S2's handoff at ${handoff.toFixed(1)} ms: its last paint (ms)`).toBeGreaterThanOrEqual(windows[1][1]);
  expect(gaps.filter(g => g.ms >= LIMIT_MS && inWindow(g)).map(text), `gaps between two animation frames of ${LIMIT_MS} ms or longer that touch ${windows.map(w => w.map(ms => (ms / 1000).toFixed(2)).join(' to ')).join(' or ')} s; all gaps of ${PRINT_MS} ms or more in the film: ${listed}`).toEqual([]);
  expect(paints.filter(g => g.ms > PAINTS_MS && inWindow(g)).map(text), `more than ${PAINTS_MS} ms between two paints in a window, without a gap in the animation frames: the clock was held`).toEqual([]);
});
