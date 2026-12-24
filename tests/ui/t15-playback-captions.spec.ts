// SPDX-License-Identifier: AGPL-3.0-only
// T31 Acceptance 7: captions while playing get no new frame budget. Tests A and B are gated: set T15_LONG=1 (and have the fixture store).
// Written-spec oracle (findings §5, part 5 §53.8.3), the bounds of t15-playback-60s.spec.ts unchanged: no frame skipped, no draw
// without a picture, no failed picture, no dropped video frame, the frame rate within +-2 of the project's 30 fps, no resync and
// maxDriftMs under one frame (1000 / FPS). Implementation-contract oracle (T15 notes, mount-stall diagnosis): every clip shares one S1
// asset, so lateMounts is 0. Counters are playbackStats (render/playback.ts).
// Timeline: exactly the 60 s spec's: six consecutive 10 s copies of S1 on V1 and six on V2 (two simultaneous 1080 x 1920 sources), so
// the run spans Chromium's ~30 s silent-sink swap and 12 clip-start handoffs. Test A has no caption; test B adds a caption track
// above V2 whose 30 captions of 2 s tile [0, 60 s), every second one blendMode multiply. A and B are pass / fail under the 60 s
// bounds. Neither counter sees a caption draw (painted++ runs before the paint), so a wrapped fillText counts the glyph draws on the
// run canvases while playing (captions/draw.ts paints each word with fillText on the run context; a caption with no filter takes
// the direct path, render/model.ts): B draws on every playing paint but the end frame at t = duration, A draws none, and no page
// error is thrown in either. B - A of maxRafGapMs and maxDriftMs is information only.
// Test C is the measured cost, not gated: the per-frame cost of the playing paint path (the real framePlan and composite at the
// playing canvas size, backdrop 'black', null video sources) over test B's document with and without the caption track, the two
// arms interleaved frame by frame. No budget exists for it, so it reports the median and mean per frame and asserts only that they
// are finite (mean > 0, median >= 0: the page is not cross-origin isolated, so performance.now is coarsened to about 0.1 ms).
// Seek F (open defect T15-D1) is not involved.
// Tests A and B each run in their own browser: A here, B in t15-playback-captions-b.spec.ts; the timeline and play() are in
// t15-captions-support.ts. Narrowed: no 60 s caption play runs in a browser older than 115 s, so these tests say nothing about
// playback after that age. Reason (T31 revision 4): about 120 s after its start Chromium starts a helper process that reads DirectX
// information, and one frame is late whatever the page draws. play() fails before Play if the play could cross that age.
import { expect } from '@playwright/test';
import { openEditor, skipTour } from './t02-support';
import { NO_STORE, S1, haveFile } from './t15-support';
import { play, test, timeline } from './t15-captions-support';

test.use({ captionPlay: 'A' }); // a new worker, so a new browser
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

test.describe('60 s playback of two 1080p tracks, without captions (gated)', () => {
  test.skip(process.env.T15_LONG !== '1', 'set T15_LONG=1 to run the 60 s caption playback checks (about 90 s wall time each)');
  test.skip(!haveFile(S1()), `S1 needs the fixture store: ${NO_STORE}`);
  test('A, baseline: no caption; skipped, notReady, failed, droppedVideoFrames, resyncs and lateMounts are 0, fps within 2 of 30, drift under a frame', async ({ page }) => {
    await play(page, false, 'A no captions');
  });
});

test('C, measurement: per-frame cost of the playing paint path over test B\'s document, with and without the caption track', async ({ page }) => {
  await openEditor(page, timeline(true), 'T31 paint cost');
  await expect(page.locator('canvas.run').first()).toBeVisible();
  const ms = await page.evaluate(async () => {
    const m = '/src/render/model.ts', c = '/src/render/compositor.ts', v = '/src/editor/view.ts', e = '/src/editor.tsx', f = '/src/text/fonts.ts', cf = '/src/captions/fonts.ts';
    const { framePlan, drawTracks, canvasSize, projectSize } = await import(m), { composite } = await import(c), { view } = await import(v), { activeSession } = await import(e);
    const { loadTextFonts } = await import(f), { loadCaptionFonts } = await import(cf);
    const doc = activeSession.document;
    await loadTextFonts(doc);
    await loadCaptionFonts(doc);
    const r = (document.querySelector('canvas.run') as HTMLCanvasElement).getBoundingClientRect(), project = projectSize(doc);
    const size = canvasSize(project, true, view().quality, { width: r.width, height: r.height }, devicePixelRatio || 1);
    const canvas = new OffscreenCanvas(size.width, size.height), ctx = canvas.getContext('2d')!;
    const all = drawTracks(doc) as string[], arms = { with: all, without: all.filter(id => id !== 'c1') };
    // The timer step: spin to two changes of performance.now and take the second (bounded by about two quanta).
    let n1: number, n2: number;
    const n0 = performance.now();
    while ((n1 = performance.now()) === n0);
    while ((n2 = performance.now()) === n1);
    const step = n2 - n1;
    const frame = (trackIds: string[], tMs: number) => {
      const plan = framePlan(doc, tMs, size, trackIds, { cssScale: size.width / project.width });
      composite(ctx, plan.draws, plan.draws.map(() => null), size, 'black');
    };
    const times: Record<'with' | 'without', number[]> = { with: [], without: [] };
    for (let k = -5; k < 60; k++) { // 5 warm-up frames, then 60 measured frames spread over the 60 s; both arms in each frame, the order alternating by frame parity
      const tMs = Math.max(0, k) * (60000 / 60);
      for (const arm of (k % 2 ? ['with', 'without'] : ['without', 'with']) as ('with' | 'without')[]) {
        const t0 = performance.now();
        frame(arms[arm], tMs);
        if (k >= 0) times[arm].push(performance.now() - t0);
      }
    }
    const summary = (list: number[]) => ({ median: [...list].sort((a, b) => a - b)[list.length >> 1], mean: list.reduce((s, x) => s + x, 0) / list.length });
    return { size, isolated: crossOriginIsolated, step: Number.isFinite(step) ? step : null, withCaptions: summary(times.with), withoutCaptions: summary(times.without) };
  });
  const text = `paint path at ${ms.size.width} x ${ms.size.height} (crossOriginIsolated ${ms.isolated}, timer step ~${ms.step} ms), 60 frames interleaved: with captions median ${ms.withCaptions.median.toFixed(3)} ms, mean ${ms.withCaptions.mean.toFixed(3)} ms; without median ${ms.withoutCaptions.median.toFixed(3)} ms, mean ${ms.withoutCaptions.mean.toFixed(3)} ms`;
  console.log(`T31 ${text}`);
  test.info().annotations.push({ type: 'measured', description: text });
  const arms = [ms.withCaptions, ms.withoutCaptions];
  expect(arms.every(a => Number.isFinite(a.mean) && a.mean > 0 && Number.isFinite(a.median) && a.median >= 0), JSON.stringify(ms)).toBe(true);
});
