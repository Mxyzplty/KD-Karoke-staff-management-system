// SPDX-License-Identifier: AGPL-3.0-only
// T16 C1 / D47: frames 0–2 of a software H.264 export at 1080p hold the colour (warm-up priming, apps/web/src/export/prime.ts;
// the output-shape cases without a browser are in tests/t16-prime.test.ts). Oracles:
//   "D35 target" = DC l.448: a flat #ff3366 shape decodes to (255,35,88) ±1 on every scored frame, here frames 0, 1, 2 and a settled one.
//   "T16 plan §3" = the test box (T16 plan, task 203af663): 1920×1080, software forced by wrapping VideoEncoder.prototype.configure with
//                   hardwareAcceleration 'prefer-software'; a 3-frame clip passes on all 3 frames; on the same file key frames sit on the
//                   5 s grid (EX-P06), no B-frames, frame count = ceil(duration × fps), mean bitrate ≤ 1.1× the 20 Mb/s target (EX-P07).
//   "D73" = ruling 10 Nov: priming with W = 1. In S0, W = 0 read blue 86 on frames 0–2 on both machines (T16 notes), so the
//           sensitivity control (priming off) must fail the D35 target on frames 0–2.
// Priming off is done in the page only: the hook wraps VideoEncoder.prototype.encode and skips the warm-up encodes (timestamp before
// the real frame 0, which is at 0 here). The same wrapper logs every encode, so the primed runs also prove the warm-up happened.
import { test, expect } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, ff, formatOf, rectShape, runExport, setup, streams, videoFrames } from './t16a-support';

const W = 1920, H = 1080, FPS = 30, TARGET = [255, 35, 88], BITRATE = 20_000_000;
const p = (v: unknown) => ({ defaultValue: v, keyframes: [] });
/** A flat #ff3366 rectangle covering the whole 1080p frame (rectShape scaled up; position is the top-left). */
const fullShape = (ms: number) => {
  const s = rectShape('s', 'o1', { from: 0, to: ms }, '#ff3366');
  s.details = { ...s.details, path: `M 0,0 L ${W},0 L ${W},${H} L 0,${H} Z`, points: [{ anchor: { x: 0, y: 0 } }, { anchor: { x: W, y: 0 } }, { anchor: { x: W, y: H } }, { anchor: { x: 0, y: H } }], width: W, height: H };
  s.properties = { ...s.properties, positionX: p(0), positionY: p(0), width: p(W), height: p(H) };
  return s;
};
const doc = (ms: number) => ({
  schemaVersion: 4, rev: 0, groups: {}, duration: ms, fps: FPS, size: { width: W, height: H }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
  tracks: [{ id: 'o1', name: 'O1', kind: 'overlay', muted: false, solo: false, locked: false, hidden: false, volume: 1 }],
  layerOrder: [{ type: 'track', id: 'o1' }], items: [fullShape(ms)],
});
/** Forces the software encoder and logs every configure and encode; `skipWarmUp` drops the encodes before the real frame 0. */
const hook = (skipWarmUp: boolean) => `
  const proto = VideoEncoder.prototype, configure = proto.configure, encode = proto.encode, log = { configs: [], encodes: [] };
  window.__d47 = log;
  proto.configure = function (c) { const forced = { ...c, hardwareAcceleration: 'prefer-software' }; log.configs.push(forced); return configure.call(this, forced); };
  proto.encode = function (frame, options) {
    log.encodes.push({ timestamp: frame.timestamp, keyFrame: !!options?.keyFrame, skipped: ${skipWarmUp} && frame.timestamp < 0 });
    if (${skipWarmUp} && frame.timestamp < 0) return;
    return encode.call(this, frame, options);
  };
  return {};`;
type Log = { configs: { hardwareAcceleration?: string }[]; encodes: { timestamp: number; keyFrame: boolean; skipped: boolean }[] };
const encoderLog = (page: import('@playwright/test').Page): Promise<Log> => page.evaluate(() => (window as any).__d47);
/** The first `count` frames as RGBA (ffmpeg, the stream's own BT.709 limited tags), so a long 1080p file is never decoded in full. */
const firstFrames = (file: string, count: number) => {
  const buf = ff('ffmpeg', ['-v', 'error', '-i', file, '-an', '-vsync', '0', '-frames:v', String(count), '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], 'buffer') as Buffer, size = W * H * 4, out: Buffer[] = [];
  for (let o = 0; o + size <= buf.length; o += size) out.push(buf.subarray(o, o + size));
  return out;
};
const centre = (frame: Buffer) => { const o = ((H >> 1) * W + (W >> 1)) * 4; return [...frame.subarray(o, o + 3)]; };
const holds = (rgb: number[]) => rgb.every((v, i) => Math.abs(v - TARGET[i]) <= 1);
const record = (label: string, rgb: number[]) => test.info().annotations.push({ type: 'decoded RGB', description: `${label}: ${rgb.join(',')}` });
/** The primed run's encoder log: software forced, one warm-up encode at −1 frame (key), then the real frames from 0 with frame 0 key. */
const expectPrimed = (log: Log, frames: number) => {
  expect(log.configs.length).toBeGreaterThan(0);
  expect(log.configs.every(c => c.hardwareAcceleration === 'prefer-software')).toBe(true);
  expect(log.encodes[0]).toEqual({ timestamp: -Math.round(1e6 / FPS), keyFrame: true, skipped: false });
  expect(log.encodes.slice(1).map(e => e.timestamp)).toEqual(Array.from({ length: frames }, (_, k) => Math.round(k / FPS * 1e6)));
  expect(log.encodes[1].keyFrame).toBe(true);
};

test.skip(!ffmpegAvailable(), 'ffmpeg decodes the exported file');
test.setTimeout(300_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

test('C1 D47: a 6 s software export at 1080p holds (255,35,88) ±1 on frames 0, 1, 2 and 29; same file keeps the 5 s key grid, no B-frames, ceil(dur × fps) frames, EX-P07 bitrate', async ({ page }) => {
  const ms = 6000, frames = Math.ceil(ms / 1000 * FPS);
  const { id } = await setup(page, doc(ms), {});
  const run = await runExport(page, id, { bitrate: BITRATE }, hook(false)), r = completed(run);
  expectPrimed(await encoderLog(page), frames);
  expect(r.frames).toBe(frames);
  const decoded = firstFrames(run.file!, 30);
  for (const n of [0, 1, 2, 29]) { const rgb = centre(decoded[n]); record(`frame ${n}`, rgb); expect(holds(rgb), `frame ${n}: ${rgb} vs ${TARGET} ±1`).toBe(true); }
  const vf = videoFrames(run.file!);
  expect(vf).toHaveLength(frames);
  expect(vf.filter(f => f.key_frame).map(f => Math.round(f.pts_time * 1000) / 1000)).toEqual([0, 5]);
  expect(vf.some(f => f.pict_type === 'B')).toBe(false);
  expect(streams(run.file!).find(s => s.codec_type === 'video')?.has_b_frames).toBe(0);
  expect(Number(formatOf(run.file!).bit_rate)).toBeLessThanOrEqual(1.1 * BITRATE);
});

test('C1 D47: a 3-frame software export at 1080p holds (255,35,88) ±1 on all 3 frames', async ({ page }) => {
  const ms = 100, frames = 3;
  const { id } = await setup(page, doc(ms), {});
  const run = await runExport(page, id, { bitrate: BITRATE }, hook(false)), r = completed(run);
  expectPrimed(await encoderLog(page), frames);
  expect(r.frames).toBe(frames);
  const decoded = firstFrames(run.file!, frames);
  expect(decoded).toHaveLength(frames);
  decoded.forEach((f, n) => { const rgb = centre(f); record(`frame ${n}`, rgb); expect(holds(rgb), `frame ${n}: ${rgb} vs ${TARGET} ±1`).toBe(true); });
});

test('C1 sensitivity control: with the warm-up encode skipped, software frames 0–2 at 1080p miss (255,35,88) ±1 (S0: blue 86), so the test can see the defect', async ({ page }) => {
  const ms = 1000, frames = 30;
  const { id } = await setup(page, doc(ms), {});
  const run = await runExport(page, id, { bitrate: BITRATE }, hook(true)), r = completed(run);
  const log = await encoderLog(page);
  expect(log.encodes.filter(e => e.skipped)).toEqual([{ timestamp: -Math.round(1e6 / FPS), keyFrame: true, skipped: true }]);
  expect(r.frames).toBe(frames);
  const decoded = firstFrames(run.file!, 3);
  for (const n of [0, 1, 2]) { const rgb = centre(decoded[n]); record(`control frame ${n}`, rgb); expect(holds(rgb), `control frame ${n}: ${rgb} should miss ${TARGET} ±1`).toBe(false); }
});
