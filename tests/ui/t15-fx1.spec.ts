// SPDX-License-Identifier: AGPL-3.0-only
// T15 stacked alpha on FX-1 (160x96, 30 fps, 60 frames; stacked layout left RGB / right R=G=B=alpha, provisional P2 + P1 marker).
// Formula oracle: FX-1-stacked-alpha-truth.npz (rgba uint8, straight colour, exact per pixel) and OT-4-FX-1-description.json:
//   composite over a background = (colour x alpha + background x (255 - alpha) + 127) // 255.
// (a) ffmpeg-decoded raw RGBA of the FFV1 file (lossless, no colour conversion) through the REAL merge pool and compositor: alpha EXACT.
// (b) the file transcoded at test time to lossless full-range yuv444p (Chromium and T14 cannot decode FFV1) and decoded in real
//     Chromium: the paused stage's own preview picture (picture(…, 'preview', …)) composited over a clear backdrop has alpha EXACT
//     (R=G=B maps to U=V=128); the stage itself (opaque black backdrop since T31) is checked by colour: opaque, within 3 of that
//     composite over black, and within a MEASURED tolerance (3) of the truth over black.
// (c) the same file PLAYING: the element path's GPU merge (render/gl-merge.ts) against the same truth (our formula oracle), at (b)'s bounds,
//     each sample against truth frames n-1, n, n+1 (best match). The stage is opaque while playing too (T31), so the alpha is read from the
//     same live picture the stage's paint draws, drawn once more over a clear backdrop; the stage is checked as in (b).
//     T15 audit F3 (D115); ticket item 3 stays open pending a stored Xapp frame (lane A 19 Nov).
// (d) the same file PLAYING without the effect (320x96, the whole packed picture): four clips in a row, so four hand-offs from the decoder pool
//     to a <video>; each sample against truth frames n-1, n, n+1 (best match), so an old first element picture is seen.
// Skips with a visible reason when the store, ffmpeg or python+numpy (reads the .npz) is missing.
import { test, expect, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { NO_STORE, canvasSizeOf, crop, expectedPlayingSize, fixture, haveFile, openWithVideos, seekMs, shown, videoDoc } from './t15-support';

const MKV = fixture('prerequisites', 'FX-1-stacked-alpha.mkv'), NPZ = fixture('prerequisites', 'FX-1-stacked-alpha-truth.npz');
const W = 160, H = 96, FRAMES = 60, FPS = 30, FULL = 2 * W;
const numpy = () => spawnSync('python', ['-I', '-c', 'import numpy'], { encoding: 'utf8' }).status === 0;
test.skip(!haveFile(MKV) || !haveFile(NPZ), `FX-1 needs the fixture store (prerequisites/FX-1-stacked-alpha.*): ${NO_STORE}`);
test.skip(!ffmpegAvailable(), 'ffmpeg decodes / transcodes the FX-1 file');
test.skip(!numpy(), 'python with numpy reads the FX-1 truth .npz');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const run = (cmd: string, args: string[]) => { const r = spawnSync(cmd, args, { maxBuffer: 1 << 30 }); expect(r.status, `${cmd}: ${r.stderr?.toString().slice(-300)}`).toBe(0); return new Uint8Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.length); };
const truth = () => run('python', ['-I', '-c', "import numpy,sys; sys.stdout.buffer.write(numpy.load(sys.argv[1])['rgba'].tobytes())", NPZ]);
const rawFrames = () => run('ffmpeg', ['-v', 'error', '-i', MKV, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
const SAMPLE = [0, 1, 10, 29, 30, 33, 36, 37, 45, 59];
const slice = (all: Uint8Array, n: number, w: number) => all.subarray(n * w * H * 4, (n + 1) * w * H * 4);
const over = (c: number, a: number, bg = 0) => Math.floor((c * a + bg * (255 - a) + 127) / 255);

test('(a) FX-1 raw RGBA through the real merge pool and compositor: alpha equals the truth exactly', async ({ page }) => {
  const truthAll = truth(), raw = rawFrames();
  expect(truthAll.length).toBe(FRAMES * W * H * 4);
  expect(raw.length).toBe(FRAMES * FULL * H * 4);
  await page.goto('/');
  let colourErrors = 0, absentOpaque = 0;
  for (const n of SAMPLE) {
    const frame = Buffer.from(slice(raw, n, FULL)).toString('base64');
    const result = await page.evaluate(async ({ frame, w, h, full }) => {
      const m = '/src/render/merge-pool.ts', mod = '/src/render/model.ts', c = '/src/render/compositor.ts';
      const { mergeStackedAlpha, closeMergePool } = await import(m), { framePlan } = await import(mod), { composite } = await import(c);
      const bytes = () => { const bin = atob(frame), u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; };
      const enc = (u: Uint8ClampedArray | Uint8Array) => { let s = ''; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode(...u.subarray(k, k + 0x8000)); return btoa(s); };
      const merged = await mergeStackedAlpha(bytes(), full, h, 'data'), asBitmap = await mergeStackedAlpha(bytes(), full, h, 'bitmap');
      const doc = { size: { width: w, height: h }, fps: 30, duration: 2000, tracks: [{ id: 'v1', kind: 'video' }], layerOrder: [{ type: 'track', id: 'v1' }], groups: {},
        items: [{ id: 'fx', type: 'video', trackId: 'v1', display: { from: 0, to: 2000 }, trim: { from: 0 }, properties: {}, metadata: { assetId: 'x' }, effects: [{ id: 'e', effectId: 'stacked-alpha', enabled: true, order: 0, parameters: {} }] }] };
      const plan = framePlan(doc as never, 0, { width: w, height: h });
      const sources = [{ image: asBitmap.bitmap, width: w, height: h }], paint = (backdrop: 'black' | 'clear') => {
        const canvas = new OffscreenCanvas(w, h), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        composite(ctx, plan.draws, sources as never, { width: w, height: h }, backdrop); return enc(ctx.getImageData(0, 0, w, h).data);
      };
      const out = { width: merged.width, height: merged.height, data: enc(new Uint8Array(merged.data!)), clear: paint('clear'), black: paint('black'), stacked: plan.draws.map((d: { stackedAlpha: boolean }) => d.stackedAlpha), pending: plan.pending.length };
      closeMergePool(); return out;
    }, { frame, w: W, h: H, full: FULL });
    const t = slice(truthAll, n, W), dec = (s: string) => Uint8Array.from(Buffer.from(s, 'base64')), merged = dec(result.data), clear = dec(result.clear), black = dec(result.black);
    expect([result.width, result.height, result.stacked, result.pending], `frame ${n}`).toEqual([W, H, [true], 0]);
    // Plain loops, one assertion per measure: an expect() per pixel is far too slow for 150k pixels.
    let mergeAlpha = 0, clearAlpha = 0, notOpaque = 0, overBlack = 0;
    for (let p = 0; p < W * H; p++) {
      const a = t[p * 4 + 3];
      if (merged[p * 4 + 3] !== a) mergeAlpha++;
      if (clear[p * 4 + 3] !== a) clearAlpha++;
      if (merged[p * 4] !== t[p * 4] || merged[p * 4 + 1] !== t[p * 4 + 1] || merged[p * 4 + 2] !== t[p * 4 + 2]) colourErrors++;
      if (black[p * 4 + 3] !== 255) notOpaque++;
      for (let k = 0; k < 3; k++) overBlack = Math.max(overBlack, Math.abs(black[p * 4 + k] - over(t[p * 4 + k], a)));
    }
    expect(mergeAlpha, `frame ${n}: merge-pool alpha differs from the truth`).toBe(0);
    expect(clearAlpha, `frame ${n}: compositor alpha over a transparent backdrop differs from the truth`).toBe(0);
    expect(notOpaque, `frame ${n}: pixels not opaque over the black backdrop`).toBe(0);
    expect(overBlack, `frame ${n}: max colour error over black (levels)`).toBeLessThanOrEqual(1);
    if (n >= 30 && n <= 36) for (let p = 0; p < W * H; p++) if (t[p * 4 + 3] !== 0) absentOpaque++;
  }
  // The straight colour half is copied untouched by the merge: every RGB byte equals the truth.
  expect(colourErrors, 'merge-pool RGB bytes that differ from the truth (all sampled frames)').toBe(0);
  test.info().annotations.push({ type: 'note', description: `frames 30..36 ("absentFrameRange") pixels with alpha != 0 in the truth: ${absentOpaque}` });
});

/** Lossless, full-range, BT.709 yuv444p version of FX-1. The colour half goes RGB -> YUV 8-bit (the unavoidable quantisation); R=G=B halves stay exact. */
function transcode(codec: 'x264' | 'vp9') {
  const dir = path.join(tmpdir(), 'cutframe-t15-fx1'); mkdirSync(dir, { recursive: true });
  const out = path.join(dir, codec === 'x264' ? 'fx1-444-lossless.mp4' : 'fx1-444-lossless.webm');
  // setparams: the frames' own tags win over -color_primaries / -color_trc, and the scale filter leaves these two unknown.
  const vf = 'scale=in_range=pc:out_range=pc:out_color_matrix=bt709,format=yuv444p,setparams=color_primaries=bt709:color_trc=bt709';
  const enc = codec === 'x264' ? ['-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast'] : ['-c:v', 'libvpx-vp9', '-lossless', '1', '-deadline', 'realtime', '-cpu-used', '8'];
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-i', MKV, '-vf', vf, ...enc, '-pix_fmt', 'yuv444p', '-color_range', 'pc', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', out]);
  expect(r.status, `ffmpeg transcode: ${r.stderr?.toString().slice(-300)}`).toBe(0);
  // All four colour tags must be in the file: with one missing, Chromium's <video> drops them all and takes limited BT.601 below 720 lines.
  const probe = run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=color_range,color_space,color_transfer,color_primaries', '-of', 'json', out]);
  expect(JSON.parse(Buffer.from(probe).toString()).streams[0], `colour tags of the ${codec} file`).toEqual({ color_range: 'pc', color_space: 'bt709', color_transfer: 'bt709', color_primaries: 'bt709' });
  return out;
}
const CODEC = (process.env.T15_FX1_CODEC === 'vp9' ? 'vp9' : 'x264') as 'x264' | 'vp9';

test(`(b) FX-1 transcoded to lossless yuv444p (${CODEC}) in real Chromium: alpha exact, colour within the measured tolerance`, async ({ page }) => {
  const truthAll = truth(), file = transcode(CODEC);
  // Use Proxy is off (resolver.ts usesProxy): the subject is the lossless decode, and the upload's preparation job writes a lossy
  // proxy (≤ 1280 x 720; H.264 in MP4, else VP9 / VP8 in WebM) seconds after upload. With the switch on, mediaKey turns ':proxy' once
  // the store holds it, and the stage (its asset rows reload every 1.5 s / 4 s and repaint the same frame) and the read below would
  // both decode the proxy. Off, both resolve the original whatever the store holds. So (b) covers the original-media path only;
  // the proxy preview path is not this test's subject.
  const doc = videoDoc([{ id: 'fx', from: 0, to: 2000, sourceDuration: 2000, details: { useProxy: false }, effects: [{ id: 'e', effectId: 'stacked-alpha', enabled: true, order: 0, parameters: {} }] }], { size: { width: W, height: H }, duration: 2000 });
  await openWithVideos(page, doc, { fx: { path: file, type: CODEC === 'x264' ? 'video/mp4' : 'video/webm' } }, 'FX-1 stacked alpha');
  let alphaWrong = 0, maxStraight = 0, maxOver = 0, notOpaque = 0, maxStageVsClear = 0, incomplete = 0;
  const kinds = new Set<string>(), proxiedAt: number[] = [];
  for (const n of SAMPLE) {
    await seekMs(page, n / FPS * 1000); await shown(page, n);
    // T31: the stage run is filled opaque black (the export's fill), so its alpha is 255 everywhere and the decoded alpha is read
    // from the same preview picture (sources.picture, role 'preview', the call preview-stage.tsx makes for the paused frame)
    // through the real compositor over a transparent backdrop, exactly as test (a) reads the compositor's alpha.
    // With Use Proxy off the read's mediaKey is ':original' like the stage's; kinds records the source the read decoded (asserted
    // 'original'), proxied whether the store held a proxy by then (logged).
    const live = await page.evaluate(async ms => {
      const m = '/src/render/model.ts', k = '/src/render/compositor.ts', s = '/src/render/sources.ts', d = '/src/store/database.ts', e = '/src/editor.tsx';
      const { framePlan, projectSize, snapTime, fpsOf } = await import(m), { complete, composite } = await import(k), { picture, readyMedia } = await import(s), { projectStore } = await import(d), { activeSession } = await import(e);
      const doc = activeSession.document, size = projectSize(doc), plan = framePlan(doc, snapTime(ms, fpsOf(doc)), size);
      const rows = (await projectStore.library()).assets as { id: string; proxy?: unknown }[], proxied = rows.filter(a => a.proxy).length;
      const assets = new Map(rows.map(a => [a.id, a]));
      const sources = await Promise.all(plan.draws.map((x: any) => picture(projectStore, x, assets.get(String(x.item.metadata?.assetId)), 'preview', (id: string) => assets.get(id))));
      const kinds = plan.draws.map((x: any) => readyMedia(x.item, assets.get(String(x.item.metadata?.assetId)))?.kind ?? 'none');
      const out = new OffscreenCanvas(size.width, size.height), ctx = out.getContext('2d')!;
      composite(ctx as any, plan.draws, sources, size, 'clear');
      const data = ctx.getImageData(0, 0, size.width, size.height).data; let b = '';
      for (let i = 0; i < data.length; i += 0x8000) b += String.fromCharCode(...data.subarray(i, i + 0x8000));
      return { b64: btoa(b), incomplete: sources.filter((x: unknown, i: number) => !complete(x, plan.draws[i])).length, kinds, proxied };
    }, n / FPS * 1000);
    const c = await crop(page, 0, 0, W, H), clear = Uint8Array.from(Buffer.from(live.b64, 'base64')), t = slice(truthAll, n, W);
    incomplete += live.incomplete; kinds.add(live.kinds.join()); if (live.proxied) proxiedAt.push(n);
    for (let p = 0; p < W * H; p++) {
      const a = t[p * 4 + 3];
      if (clear[p * 4 + 3] !== a) alphaWrong++;
      if (c[p * 4 + 3] !== 255) notOpaque++;
      for (let k = 0; k < 3; k++) {
        // The stage pixel is the colour as seen over black (opaque, so over(c, 255) = c): the same comparison as before T31.
        maxOver = Math.max(maxOver, Math.abs(over(c[p * 4 + k], c[p * 4 + 3]) - over(t[p * 4 + k], a)));
        // The clear composite is the stage's picture: over black it gives the stage pixel.
        maxStageVsClear = Math.max(maxStageVsClear, Math.abs(over(clear[p * 4 + k], clear[p * 4 + 3]) - c[p * 4 + k]));
        if (a === 255) maxStraight = Math.max(maxStraight, Math.abs(clear[p * 4 + k] - t[p * 4 + k]));
      }
    }
  }
  test.info().annotations.push({ type: 'measured', description: `FX-1 yuv444p lossless (${CODEC}) in Chromium: alpha mismatches ${alphaWrong}; max colour error over black ${maxOver}; max straight-colour error where alpha = 255: ${maxStraight}; stage vs clear composite over black ${maxStageVsClear} (8-bit levels)` });
  console.log(`T15 FX-1 (b) measured: alpha mismatches ${alphaWrong}, max colour error over black ${maxOver}, max straight colour error at alpha 255 ${maxStraight}, stage vs clear ${maxStageVsClear}; clear-read source ${[...kinds].join(' | ')}; proxy in the store at frames ${JSON.stringify(proxiedAt)}`);
  expect([...kinds], 'the clear read decodes the original (lossless) source').toEqual(['original']);
  expect(incomplete, 'every preview picture is the exact decoded frame').toBe(0);
  expect(alphaWrong, 'alpha differs from the truth').toBe(0);
  expect(notOpaque, 'stage pixels not opaque over the black backdrop (T31)').toBe(0);
  expect(maxOver, 'colour error over black (levels)').toBeLessThanOrEqual(3);
  expect(maxStageVsClear, 'the clear composite over black differs from the stage (levels)').toBeLessThanOrEqual(3);
});

/** (b)'s measures of one playing sample against truth frame `t`: alpha mismatches of the clear picture `clear`, stage pixels of `c` that
 *  are not opaque, max colour error over black of the stage against the truth, and of the clear picture against the stage. */
function measure(c: Uint8Array, clear: Uint8Array, t: Uint8Array) {
  let alphaWrong = 0, notOpaque = 0, maxOver = 0, maxStageVsClear = 0;
  for (let p = 0; p < W * H; p++) {
    const a = t[p * 4 + 3];
    if (clear[p * 4 + 3] !== a) alphaWrong++;
    if (c[p * 4 + 3] !== 255) notOpaque++;
    for (let k = 0; k < 3; k++) {
      maxOver = Math.max(maxOver, Math.abs(over(c[p * 4 + k], c[p * 4 + 3]) - over(t[p * 4 + k], a)));
      maxStageVsClear = Math.max(maxStageVsClear, Math.abs(over(clear[p * 4 + k], clear[p * 4 + 3]) - c[p * 4 + k]));
    }
  }
  return { alphaWrong, notOpaque, maxOver, maxStageVsClear };
}

/** (c) and (d): plays the open project from 0 at Full and samples the stage, whose canvas must be w x h, until playback ends. */
async function playAndSample(page: Page, w: number, h: number, clearCopy: boolean) {
  // The element path needs the prepared asset (as t15-playback-60s); P26 previews the original for a stacked-alpha item, never a proxy.
  await expect.poll(() => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.library()).assets.every((a: { processing_status: string }) => a.processing_status === 'ready' || a.processing_status === 'failed'); }), { timeout: 120_000 }).toBe(true);
  await page.waitForTimeout(1500);
  await page.evaluate(async () => { const p = '/src/editor/view.ts'; (await import(p)).setQuality('full'); });
  await page.evaluate(async () => { const p = '/src/render/playback.ts'; (await import(p)).resetPlaybackStats(); });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  // At Full a project this small (160 x 96, 320 x 96) plays at the project size (render/model.ts canvasSize, display clamped to 1); any other size makes the comparison meaningless.
  await expect.poll(async () => JSON.stringify([await expectedPlayingSize(page), await canvasSizeOf(page)]), { timeout: 10000, intervals: [100], message: `the playing canvas is ${w} x ${h} (no rescaled comparison)` })
    .toBe(JSON.stringify([{ width: w, height: h }, { width: w, height: h }]));
  // One sample per new playing paint (data-exact "false"): data-frame, the canvas, the clear picture and the drift log's last path are read in one task, so they belong together.
  // T31: the stage is filled opaque black, so the alpha is read from the picture its paint draws. The compositor draws a stacked-alpha video
  // with one ctx.drawImage per paint (render/compositor.ts content); while sampling, the stage's context has an own drawImage that first
  // draws the same arguments on a clear canvas. A second livePicture call would be another picture, and would add to the drift log.
  // Not for (d) (clearCopy false): its drawImage draws the <video> itself, and a second draw would ask the element for its picture once more.
  // Cost: each new VideoFrame(<video>) made meanwhile is timed (a print, no assertion).
  return page.evaluate(async ({ w, h, clearCopy }) => {
    const p = '/src/render/playback.ts', { driftLog, playbackStats, usePlayback } = await import(p);
    const c = document.querySelector('canvas.run[data-run="0"]') as HTMLCanvasElement, ctx = c.getContext('2d')!;
    const clear = new OffscreenCanvas(w, h), clearCtx = clear.getContext('2d')!, draw = ctx.drawImage;
    if (clearCopy) ctx.drawImage = (...args: any[]) => {
      clearCtx.setTransform(ctx.getTransform()); clearCtx.globalAlpha = ctx.globalAlpha;
      (clearCtx as any).drawImage(...args); (draw as any).apply(ctx, args);
    };
    const enc = (u: Uint8ClampedArray) => { let s = ''; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode(...u.subarray(k, k + 0x8000)); return btoa(s); };
    const out: { frame: number; path: string | null; width: number; height: number; rgba: string; clear: string }[] = [];
    let last = c.dataset.exact === 'false' ? c.dataset.frame : undefined; // painted before the own drawImage: no clear picture of it
    const asks: number[] = [], RealFrame = globalThis.VideoFrame;
    globalThis.VideoFrame = new Proxy(RealFrame, { construct(target, args) {
      const from = performance.now(), made = Reflect.construct(target, args);
      if (args[0] instanceof HTMLVideoElement) asks.push(performance.now() - from);
      return made;
    } });
    const t0 = performance.now();
    await new Promise<void>(done => {
      const tick = () => {
        if (!usePlayback.getState().playing || performance.now() - t0 > 10_000) return done(); // it pauses itself at the end
        if (c.dataset.exact === 'false' && c.dataset.frame !== last) {
          last = c.dataset.frame;
          out.push({ frame: Number(last), path: driftLog.at(-1)?.path ?? null, width: c.width, height: c.height, rgba: enc(ctx.getImageData(0, 0, c.width, c.height).data), clear: enc(clearCtx.getImageData(0, 0, w, h).data) });
        }
        clearCtx.resetTransform(); clearCtx.clearRect(0, 0, w, h); // a paint without a picture leaves it empty: counted as wrong
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const playedS = (performance.now() - t0) / 1000;
    globalThis.VideoFrame = RealFrame;
    delete (ctx as any).drawImage; // the prototype's again
    const mean = asks.length ? asks.reduce((x, y) => x + y, 0) / asks.length : 0;
    return { samples: out, handoffs: playbackStats.handoffs as number, cost: `new VideoFrame(<video>): ${asks.length} calls, mean ${mean.toFixed(3)} ms, longest ${Math.max(0, ...asks).toFixed(3)} ms, ${(asks.length / playedS).toFixed(1)} calls per second of playing` };
  }, { w, h, clearCopy });
}

type Sample = Awaited<ReturnType<typeof playAndSample>>['samples'][number];
/** (c) and (d), a print only: how many frames old each sampled picture is, against the truth frames frame - 12 to frame + 1 (fewest wrong
 *  alpha pixels, then the smallest colour error, then the nearest frame). `against` gives a sample's measure of one truth frame. */
function printLate(row: string, samples: Sample[], truthAll: Uint8Array, against: (s: Sample) => (t: Uint8Array) => { alphaWrong: number; maxOver: number }) {
  const nearestFirst = [0, 1, -1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], counts = new Map<number, number>();
  const list = samples.filter(s => s.frame < FRAMES).map(s => {
    const of = against(s); let best = { late: NaN, alphaWrong: Infinity, maxOver: Infinity };
    for (const late of nearestFirst) {
      const n = s.frame - late;
      if (n < 0 || n >= FRAMES) continue;
      const m = of(slice(truthAll, n, W));
      if (m.alphaWrong < best.alphaWrong || (m.alphaWrong === best.alphaWrong && m.maxOver < best.maxOver)) best = { late, alphaWrong: m.alphaWrong, maxOver: m.maxOver };
    }
    if (s.path === 'element') counts.set(best.late, (counts.get(best.late) ?? 0) + 1);
    return `${s.frame}:${s.path}:${best.late}`;
  });
  console.log(`T15 FX-1 (${row}) late (frame:path:late): ${list.join(' ')}; element: ${[...counts].sort((a, b) => a[0] - b[0]).map(([late, n]) => `${late} x ${n}`).join(', ')}`);
}
/** (d)'s measures of one sample of the packed picture against truth frame `t`: the right half's R = G = B against the alpha, the left half
 *  against the straight RGB. */
function measurePacked(c: Uint8Array, t: Uint8Array) {
  let alphaWrong = 0, notOpaque = 0, maxOver = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const p = (y * W + x) * 4, left = (y * FULL + x) * 4, right = left + W * 4, a = t[p + 3];
    if (c[right] !== a || c[right + 1] !== a || c[right + 2] !== a) alphaWrong++;
    if (c[left + 3] !== 255 || c[right + 3] !== 255) notOpaque++;
    for (let k = 0; k < 3; k++) maxOver = Math.max(maxOver, Math.abs(c[left + k] - t[p + k]));
  }
  return { alphaWrong, notOpaque, maxOver };
}

test(`(c) FX-1 playing (${CODEC}): the element path's GPU merge, alpha exact, colour within the measured tolerance`, async ({ page }) => {
  const truthAll = truth(), file = transcode(CODEC);
  const doc = videoDoc([{ id: 'fx', from: 0, to: 2000, sourceDuration: 2000, effects: [{ id: 'e', effectId: 'stacked-alpha', enabled: true, order: 0, parameters: {} }] }], { size: { width: W, height: H }, duration: 2000 });
  await openWithVideos(page, doc, { fx: { path: file, type: CODEC === 'x264' ? 'video/mp4' : 'video/webm' } }, 'FX-1 stacked alpha playing');
  const { samples, handoffs, cost } = await playAndSample(page, W, H, true);
  expect([...new Set(samples.map(s => `${s.width}x${s.height}`))], 'every sampled playing canvas is 160 x 96').toEqual([`${W}x${H}`]);
  // Frame 60 is the end of the timeline (2000 ms): the clip has ended and the canvas is blank, so there is no truth frame for it.
  const rows = samples.filter(s => s.frame < FRAMES).map(s => {
    const c = Uint8Array.from(Buffer.from(s.rgba, 'base64')), clear = Uint8Array.from(Buffer.from(s.clear, 'base64'));
    let best = { n: -1, alphaWrong: Infinity, notOpaque: Infinity, maxOver: Infinity, maxStageVsClear: Infinity };
    for (const n of [s.frame - 1, s.frame, s.frame + 1]) {
      if (n < 0 || n >= FRAMES) continue;
      const m = measure(c, clear, slice(truthAll, n, W));
      if (m.alphaWrong < best.alphaWrong || (m.alphaWrong === best.alphaWrong && m.maxOver < best.maxOver)) best = { n, ...m };
    }
    return { frame: s.frame, path: s.path, ...best };
  });
  const of = (path: string) => rows.filter(r => r.path === path), element = of('element'), pool = of('pool');
  const sum = (r: typeof rows) => r.reduce((x, y) => x + y.alphaWrong, 0), max = (r: typeof rows) => r.reduce((x, y) => Math.max(x, y.maxOver), 0);
  const notOpaque = (r: typeof rows) => r.reduce((x, y) => x + y.notOpaque, 0), stageVsClear = (r: typeof rows) => r.reduce((x, y) => Math.max(x, y.maxStageVsClear), 0);
  const worst = rows.reduce<(typeof rows)[number] | undefined>((w, r) => !w || r.alphaWrong > w.alphaWrong || (r.alphaWrong === w.alphaWrong && r.maxOver > w.maxOver) ? r : w, undefined);
  const line = `T15 FX-1 (c) playing: element samples ${element.length}, pool samples ${pool.length}, alpha mismatches ${sum(rows)}, stage pixels not opaque ${notOpaque(rows)}, max colour error over black ${max(rows)}, stage vs clear ${stageVsClear(rows)}; worst: frame ${worst?.frame} (truth ${worst?.n}) path ${worst?.path}`;
  test.info().annotations.push({ type: 'measured', description: line });
  console.log(line);
  console.log(`T15 FX-1 (c) samples (frame:path:truth:alphaWrong:notOpaque:maxOver:stageVsClear): ${rows.map(r => `${r.frame}:${r.path}:${r.n}:${r.alphaWrong}:${r.notOpaque}:${r.maxOver}:${r.maxStageVsClear}`).join(' ')}`);
  console.log(`T15 FX-1 (c) handoffs ${handoffs}; ${cost}`);
  printLate('c', samples, truthAll, s => { const c = Uint8Array.from(Buffer.from(s.rgba, 'base64')), clear = Uint8Array.from(Buffer.from(s.clear, 'base64')); return t => measure(c, clear, t); });
  expect(element.length, 'element-path samples (the GPU merge drew)').toBeGreaterThanOrEqual(10);
  expect(sum(element), 'element path: alpha differs from the truth').toBe(0);
  expect(notOpaque(element), 'element path: stage pixels not opaque over the black backdrop (T31)').toBe(0);
  expect(max(element), 'element path: colour error over black (levels)').toBeLessThanOrEqual(3);
  expect(stageVsClear(element), 'element path: the clear picture over black differs from the stage (levels)').toBeLessThanOrEqual(3);
  expect(sum(pool), 'pool path: alpha differs from the truth').toBe(0);
  expect(notOpaque(pool), 'pool path: stage pixels not opaque over the black backdrop (T31)').toBe(0);
  expect(max(pool), 'pool path: colour error over black (levels)').toBeLessThanOrEqual(3);
  expect(stageVsClear(pool), 'pool path: the clear picture over black differs from the stage (levels)').toBeLessThanOrEqual(3);
});

test(`(d) FX-1 playing (${CODEC}) without the effect: four hand-offs to the <video>, each picture is the paint's own (alpha half exact)`, async ({ page }) => {
  const truthAll = truth(), file = transcode(CODEC), type = CODEC === 'x264' ? 'video/mp4' : 'video/webm', ids = ['c0', 'c1', 'c2', 'c3'];
  // Each clip shows the part of the file at its own time, so timeline frame = source frame. Use Proxy off: only a stacked item is kept from the lossy proxy (P26).
  const doc = videoDoc(ids.map((id, i) => ({ id, from: i * 500, to: (i + 1) * 500, trim: i * 500, sourceDuration: 2000, details: { useProxy: false } })), { size: { width: FULL, height: H }, duration: 2000 });
  await openWithVideos(page, doc, Object.fromEntries(ids.map(id => [id, { path: file, type }])), 'FX-1 plain playing');
  const { samples, handoffs, cost } = await playAndSample(page, FULL, H, false);
  expect([...new Set(samples.map(s => `${s.width}x${s.height}`))], 'every sampled playing canvas is 320 x 96').toEqual([`${FULL}x${H}`]);
  // Frame 60 is left out as in (c). Left half: the truth's straight RGB; right half: R = G = B = the truth's alpha.
  const rows = samples.filter(s => s.frame < FRAMES).map(s => {
    const c = Uint8Array.from(Buffer.from(s.rgba, 'base64'));
    let best = { n: -1, alphaWrong: Infinity, notOpaque: Infinity, maxOver: Infinity };
    for (const n of [s.frame - 1, s.frame, s.frame + 1]) {
      if (n < 0 || n >= FRAMES) continue;
      const m = measurePacked(c, slice(truthAll, n, W));
      if (m.alphaWrong < best.alphaWrong || (m.alphaWrong === best.alphaWrong && m.maxOver < best.maxOver)) best = { n, ...m };
    }
    return { frame: s.frame, path: s.path, ...best };
  });
  const element = rows.filter(r => r.path === 'element'), pool = rows.filter(r => r.path === 'pool');
  const sum = (r: typeof rows) => r.reduce((x, y) => x + y.alphaWrong, 0), max = (r: typeof rows) => r.reduce((x, y) => Math.max(x, y.maxOver), 0);
  const line = `T15 FX-1 (d) playing: element samples ${element.length}, pool samples ${pool.length}, alpha mismatches ${sum(rows)}, max colour error ${max(rows)}; handoffs ${handoffs}; ${cost}`;
  test.info().annotations.push({ type: 'measured', description: line });
  console.log(line);
  console.log(`T15 FX-1 (d) samples (frame:path:truth:alphaWrong:notOpaque:maxOver): ${rows.map(r => `${r.frame}:${r.path}:${r.n}:${r.alphaWrong}:${r.notOpaque}:${r.maxOver}`).join(' ')}`);
  printLate('d', samples, truthAll, s => { const c = Uint8Array.from(Buffer.from(s.rgba, 'base64')); return t => measurePacked(c, t); });
  expect(element.length, 'element-path samples').toBeGreaterThanOrEqual(10);
  expect(sum(element), 'element path: the alpha half differs from the truth').toBe(0);
  expect(max(element), 'element path: colour error (levels)').toBeLessThanOrEqual(3);
  expect(sum(pool), 'pool path: the alpha half differs from the truth').toBe(0);
  expect(max(pool), 'pool path: colour error (levels)').toBeLessThanOrEqual(3);
});
