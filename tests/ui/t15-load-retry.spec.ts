// SPDX-License-Identifier: AGPL-3.0-only
// T15 decoder pool, a worker whose script does not load (apps/web/src/render/decoder-pool.ts, D115-DW2). PROVISIONAL, not Xapp parity.
// The page asks the pool for one paused frame. The script load of worker 0 is aborted (an error event with no message), and so is the
// load of its replacement, worker n (n = decoderCount()). Both, because with only the first one aborted the replacement answers and the
// row is green without DW2 too. DW2 sends the one retry to a sibling, so the frame is drawn.
// Expected red without DW2: the check on every finished draw. The retry goes to worker n and fails, so the first draw of the frame has
// data-exact "false" and is grey #374151. The editor's next asset reload then draws the frame again, so a later look can find it right.
// Picture oracle: ffmpeg's frame n of the clip, as in t15-decode-retry.
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { crop, makeClip, meanAbsDiff, openWithVideos, runCanvas, seekMs, shown, videoDoc } from './t15-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the clip and the oracle frames');
test.setTimeout(120_000);

const SECONDS = 4, FPS = 30, W = 320, H = 180, FROM = 1000; // the clip starts at 1000 ms: at playhead 0 nothing asks the pool
type Log = { created: number; answered: number[]; draws: { frame: string; changes: number; exact: string; centre: number[] }[] };

test('a decoder worker and its replacement both fail to load: a sibling draws the paused frame, exact, nothing grey, no page error', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', e => errors.push(e.message));
  await skipTour(page);
  // Each decoder worker gets its creation number k in its URL and is noted when it answers; every other worker is unchanged.
  await page.addInitScript(() => {
    const Real = window.Worker, log: Log = { created: 0, answered: [], draws: [] };
    (window as unknown as { __dw2: Log }).__dw2 = log;
    window.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        const decoder = String(url).includes('decoder.worker'), k = log.created;
        super(decoder ? `${url}&slot=${k}` : url, options); // the dev server's worker URL has a query already
        if (!decoder) return;
        log.created++;
        this.addEventListener('message', e => { if (e.data?.ok === true) log.answered.push(k); });
      }
    };
  });
  const clip = makeClip(SECONDS, W, H);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', clip, '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { maxBuffer: 1 << 30 });
  expect(r.status).toBe(0);
  const size = W * H * 3, all = new Uint8Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length);
  expect(all.length).toBe(size * SECONDS * FPS);
  const end = FROM + SECONDS * 1000;
  await openWithVideos(page, videoDoc([{ id: 'vid', from: FROM, to: end, sourceDuration: SECONDS * 1000 }], { size: { width: W, height: H }, duration: end }), { vid: { path: clip } }, 'T15 load retry');
  await shown(page, 0); // the empty frame at playhead 0 is drawn
  const state = () => page.evaluate(async () => {
    const p = '/src/render/decoder-pool.ts', { decoderCount, decoderStats } = await import(p), log = (window as unknown as { __dw2: Log }).__dw2;
    return { n: decoderCount() as number, workers: decoderStats.workers as number, requests: decoderStats.requests as number, timeouts: decoderStats.timeouts as number, created: log.created, answered: log.answered, draws: log.draws };
  });
  const before = await state(), n = before.n;
  expect([before.workers, before.created], 'the pool has not started').toEqual([0, 0]);
  // Notes each finished draw: the stage sets data-frame and data-exact in one step, and this microtask runs before any later draw.
  await runCanvas(page).evaluate((c: HTMLCanvasElement) => {
    const { draws } = (window as unknown as { __dw2: Log }).__dw2;
    new MutationObserver(records => {
      const px = c.getContext('2d')!.getImageData(c.width / 2, c.height / 2, 1, 1).data;
      draws.push({ frame: c.dataset.frame!, changes: records.length, exact: c.dataset.exact!, centre: [px[0], px[1], px[2]] });
    }).observe(c, { attributes: true, attributeFilter: ['data-frame'] });
  });

  const aborted: number[] = [];
  await page.route(url => url.pathname.endsWith('/decoder.worker.ts') && url.searchParams.has('slot'), route => {
    const k = Number(new URL(route.request().url()).searchParams.get('slot'));
    if (k !== 0 && k !== n) return route.continue();
    aborted.push(k); return route.abort();
  });
  const N = 60, frame = N + FROM * FPS / 1000; // the clip's frame 60 is timeline frame 90
  await seekMs(page, frame * 1000 / FPS);

  // True with and without DW2.
  await expect.poll(() => aborted, { message: "the route reached the worker's own script load", timeout: 15000 }).toEqual([0, n]);
  await expect(runCanvas(page)).toHaveAttribute('data-frame', String(frame), { timeout: 15000 }); // drawn (data-exact is set with it)
  const exact = await runCanvas(page).getAttribute('data-exact'), px = await crop(page, W / 2, H / 2, 1, 1), { requests, timeouts, answered, draws } = await state();
  console.log(`DW2 row ${JSON.stringify({ aborted, answered, requests, timeouts, exact, centre: [px[0], px[1], px[2]], draws })}`);
  expect([requests, timeouts], 'requests (the first try and one retry) and timeouts').toEqual([2, 0]);
  const drawn = draws.filter(x => x.frame === String(frame));
  expect(drawn.length, 'a finished draw of the frame was noted').toBeGreaterThanOrEqual(1);

  // These need DW2.
  expect(drawn.filter(x => x.exact !== 'true' || x.changes !== 1 || String(x.centre) === '55,65,81'), 'every finished draw of the frame is exact, none is grey').toEqual([]);
  await expect(runCanvas(page)).toHaveAttribute('data-exact', 'true');
  const canvas = await crop(page, 0, 0, W, H), d = (m: number) => meanAbsDiff(canvas, all.subarray(m * size, (m + 1) * size));
  expect(d(N), `canvas vs ffmpeg frame ${N}`).toBeLessThan(Math.min(d(N - 1), d(N + 1)));
  const answers = (await state()).answered;
  expect(answers, 'one worker answered').toHaveLength(1);
  expect(answers[0], 'a sibling: not worker 0').toBeGreaterThanOrEqual(1);
  expect(answers[0], 'a sibling: not the replacement').toBeLessThan(n);
  expect(errors).toEqual([]);
});
