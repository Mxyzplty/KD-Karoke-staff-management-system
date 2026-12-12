// SPDX-License-Identifier: AGPL-3.0-only
// T35 (D119, T15 row P21): a seek while playing pauses and shows the exact frame at the new time; no hold, no restart. Needs ffmpeg for a 10 s clip.
// This replaces T15's "three seeks while playing S2" spec (T15_LONG=1, fixture store), which pinned the old P21: the seek restarted like Play (the clock
// ran again after each seek, the pool drew after each seek, seeks were never skips). Its runs are history in the T15 notes ("Seek while playing",
// "Open defect T15-D1") and in the T13 notes' "T15 A/B" seek column. These cases are short and deterministic, so they run in the normal UI suite.
// Written-spec oracle (tickets T35 acceptance 2): after a seek during playback the player is paused, the playhead is at the new time, and the stage shows
// that time's exact frame: data-frame = round(t x fps) with data-exact "true", and the same pixels (SHA-256) as a paused seek to that time.
// No restart: over a fixed WATCH_MS window after that, playing stays false, the playhead stays, and playbackStats.painted / starts do not move.
// Red first (D115): each case asserts playing === false first. On the landed code a seek restarts playback, so playing stays exactly true for the whole
// poll; TARGET_MS and PAUSED_MS keep the old code far from the timeline end (at most 3 s + 1 s start wait + 3 s = 7 s < 10 s), so the end pause can't
// turn it false inside the poll.
// Two seek moments: once the clock runs (setView({ playheadMs }), as a timeline click or a frame step does), and during the start wait (T35 Q4: Play has
// set playing, the clock does not run yet). The second seek is made by a usePlayback listener at the moment play() sets playing, so it always lands
// inside the wait, before start() looks at the playhead.
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { canvasHash, makeClip, openWithVideos, runCanvas, seekMs, shown, videoDoc } from './t15-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the 10 s H.264 clip that plays');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const SECONDS = 10, FPS = 30, TARGET_MS = 3000, TARGET_FRAME = TARGET_MS * FPS / 1000;
/** Timeouts (T35 R1): the proxy step becomes final, the clock runs, the seek turns playing false, then the fixed no-restart window. */
const PROXY_MS = 60_000, RUNS_MS = 10_000, PAUSED_MS = 3000, WATCH_MS = 1500;

const playButton = (page: Page) => page.getByRole('button', { name: 'Play', exact: true });
const pauseButton = (page: Page) => page.getByRole('button', { name: 'Pause', exact: true });
const playhead = (page: Page) => page.evaluate(async () => { const p = '/src/editor/view.ts'; return (await import(p)).view().playheadMs as number; });
const isPlaying = (page: Page) => page.evaluate(async () => { const p = '/src/render/playback.ts'; return (await import(p)).usePlayback.getState().playing as boolean; });
const counts = (page: Page) => page.evaluate(async () => { const p = '/src/render/playback.ts', { playbackStats: s } = await import(p); return { painted: s.painted as number, starts: s.starts as number }; });

/** A 10 s clip on V1; waits until T14's proxy step is final (a proxy landing later would switch the paused frame's source and its pixels, as in
 *  t15-quality.spec.ts) and the paused frame 0 is shown. */
async function open(page: Page) {
  await openWithVideos(page, videoDoc([{ id: 'vid', to: SECONDS * 1000, sourceDuration: SECONDS * 1000 }], { duration: SECONDS * 1000 }), { vid: { path: makeClip(SECONDS) } }, 'T35 seek while playing');
  const proxyFinal = () => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.library()).assets.every((a: { processing_steps?: Record<string, string> }) => ['complete', 'unavailable', 'failed'].includes(a.processing_steps?.proxy ?? '')); });
  await expect.poll(proxyFinal, { timeout: PROXY_MS, message: 'the proxy step is final' }).toBe(true);
  await shown(page, 0);
}

/** Acceptance 2 after a seek to TARGET_MS while playing. */
async function expectPausedOnTheExactFrame(page: Page) {
  await expect.poll(() => isPlaying(page), { timeout: PAUSED_MS, message: 'a seek while playing pauses' }).toBe(false);
  await expect(playButton(page)).toBeVisible();
  expect(await playhead(page), 'the playhead is at the new time').toBe(TARGET_MS);
  await shown(page, TARGET_FRAME);
  const seeked = await canvasHash(page);
  // No restart, over a fixed window.
  const before = await counts(page);
  await page.waitForTimeout(WATCH_MS);
  expect(await isPlaying(page), `still paused after ${WATCH_MS} ms`).toBe(false);
  expect(await playhead(page), `the playhead stays at the new time for ${WATCH_MS} ms`).toBe(TARGET_MS);
  expect(await counts(page), `no playing paint and no new start in ${WATCH_MS} ms`).toEqual(before);
  await expect(runCanvas(page)).toHaveAttribute('data-frame', String(TARGET_FRAME));
  // The exact frame: the same pixels as a paused seek to the same time (away first, so it is a fresh render).
  await seekMs(page, 0); await shown(page, 0);
  await seekMs(page, TARGET_MS); await shown(page, TARGET_FRAME);
  expect(await canvasHash(page), 'the frame shown after the seek while playing is the paused seek frame').toBe(seeked);
}

test('P21: a seek once the clock runs pauses at the new time and shows its exact frame; nothing restarts', async ({ page }) => {
  await open(page);
  await playButton(page).click(); await expect(pauseButton(page)).toBeVisible();
  await expect.poll(() => playhead(page), { timeout: RUNS_MS, message: 'the clock runs' }).toBeGreaterThanOrEqual(1000);
  await seekMs(page, TARGET_MS);
  await expectPausedOnTheExactFrame(page);
});

test('P21 (T35 Q4): a seek during the start wait pauses at once at the new time and shows its exact frame; no frame is painted while playing', async ({ page }) => {
  await open(page);
  await page.evaluate(async target => {
    const pb = '/src/render/playback.ts', v = '/src/editor/view.ts', { usePlayback, resetPlaybackStats } = await import(pb), { setView } = await import(v);
    resetPlaybackStats();
    // play() sets playing before its start wait begins; the seek lands then, synchronously.
    const off = usePlayback.subscribe((s: { playing: boolean; running: boolean }) => { if (s.playing && !s.running) { off(); setView({ playheadMs: target }); } });
  }, TARGET_MS);
  await playButton(page).click();
  await expectPausedOnTheExactFrame(page);
  expect((await counts(page)).painted, 'no frame painted while playing').toBe(0);
});
