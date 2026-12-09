// SPDX-License-Identifier: AGPL-3.0-only
// T16 review r1, hardware path (HEAVY; skips unless CUTFRAME_HEAVY=1): one plain 1080p H.264 export in headed GPU Chromium, with no
// encoder forced, so the browser picks its hardware H.264 encoder where it has one. W15's heavy calls (headed GPU Chromium,
// --force_high_performance_gpu, Windows 11) failed 8/8 at frame 0: the hardware encoder returned the warm-up chunk's timestamp
// wrapped to unsigned 100-ns units, and the muxer refused frame 0 ("Got 0s, but largest timestamp is 1844674407370.9333s").
// prime.ts now drops the warm-up chunk by output order (tests/t16-prime-r1.test.ts). This row proves the fix on the real hardware
// path; run it with tests/ui/t16-d47-first-frames.spec.ts in the same headed GPU config (T16 gate of record).
// Oracle: the export completes; the warm-up encode happened (one encode at −1 frame, key) and the real frames follow from 0;
// the file holds ceil(duration × fps) = 90 frames, the first at pts 0 and a key frame, key frames on the 5 s grid (EX-P06), no
// B-frames; frames 0–2 decode within ±1 of the settled frame 29 (D47). D35's (255,35,88) is recorded per frame, not asserted
// (measured on the software encoder). The configure log records which acceleration Chromium was asked for (none forced).
// Not run by the author (lane rule: Playwright runs need the heavy slot).
import { test, expect } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, ff, rectShape, runExport, setup, streams, videoFrames } from './t16a-support';

test.skip(process.env.CUTFRAME_HEAVY !== '1', 'HEAVY: W15 heavy slot only (set CUTFRAME_HEAVY=1)');
test.skip(!ffmpegAvailable(), 'ffmpeg decodes the exported file');
test.use({ headless: false, launchOptions: { args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu'] } });
test.setTimeout(300_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const W = 1920, H = 1080, FPS = 30, MS = 3000, FRAMES = Math.ceil(MS / 1000 * FPS);
const flatDoc = () => {
  const p = (v: unknown) => ({ defaultValue: v, keyframes: [] }), s = rectShape('s', 'o1', { from: 0, to: MS }, '#ff3366');
  s.details = { ...s.details, path: `M 0,0 L ${W},0 L ${W},${H} L 0,${H} Z`, points: [{ anchor: { x: 0, y: 0 } }, { anchor: { x: W, y: 0 } }, { anchor: { x: W, y: H } }, { anchor: { x: 0, y: H } }], width: W, height: H };
  s.properties = { ...s.properties, positionX: p(0), positionY: p(0), width: p(W), height: p(H) };
  return { schemaVersion: 4, rev: 0, groups: {}, duration: MS, fps: FPS, size: { width: W, height: H }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
    tracks: [{ id: 'o1', name: 'O1', kind: 'overlay', muted: false, solo: false, locked: false, hidden: false, volume: 1 }], layerOrder: [{ type: 'track', id: 'o1' }], items: [s] };
};
/** Logs configure and encode only; nothing is forced. */
const hook = `
  const proto = VideoEncoder.prototype, configure = proto.configure, encode = proto.encode, log = { configs: [], encodes: [] };
  window.__gpu = log;
  proto.configure = function (c) { log.configs.push({ codec: c.codec, hardwareAcceleration: c.hardwareAcceleration ?? null }); return configure.call(this, c); };
  proto.encode = function (frame, options) { log.encodes.push({ timestamp: frame.timestamp, keyFrame: !!options?.keyFrame }); return encode.call(this, frame, options); };
  return {};`;
const centres = (file: string, count: number) => {
  const buf = ff('ffmpeg', ['-v', 'error', '-i', file, '-an', '-vsync', '0', '-frames:v', String(count), '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], 'buffer') as Buffer, size = W * H * 4, o = ((H >> 1) * W + (W >> 1)) * 4;
  const out: number[][] = [];
  for (let f = 0; f + size <= buf.length; f += size) out.push([...buf.subarray(f + o, f + o + 3)]);
  return out;
};

test('r1 hardware path: a plain 3 s 1080p H.264 export in headed GPU Chromium completes; the warm-up never reaches the file and frames 0–2 hold the settled colour', async ({ page }) => {
  const { id } = await setup(page, flatDoc(), {});
  const run = await runExport(page, id, { bitrate: 20_000_000 }, hook), r = completed(run);
  const log = await page.evaluate(() => (window as unknown as { __gpu: { configs: { codec: string; hardwareAcceleration: string | null }[]; encodes: { timestamp: number; keyFrame: boolean }[] } }).__gpu);
  test.info().annotations.push({ type: 'encoder config', description: JSON.stringify(log.configs) });
  expect(log.configs.at(-1)!.codec).toMatch(/^avc1\./);
  expect(log.encodes[0]).toEqual({ timestamp: -Math.round(1e6 / FPS), keyFrame: true });
  expect(log.encodes.slice(1).map(e => e.timestamp)).toEqual(Array.from({ length: FRAMES }, (_, k) => Math.round(k / FPS * 1e6)));
  expect(r.frames).toBe(FRAMES);
  expect(streams(run.file!).find(s => s.codec_type === 'video')).toMatchObject({ codec_name: 'h264', width: W, height: H, has_b_frames: 0 });
  const vf = videoFrames(run.file!);
  expect(vf).toHaveLength(FRAMES);
  expect(vf[0].key_frame).toBe(1);
  expect(vf[0].pts_time).toBeCloseTo(0, 6);
  expect(vf.filter(f => f.key_frame).map(f => Math.round(f.pts_time * 1000) / 1000)).toEqual([0]);
  expect(vf.some(f => f.pict_type === 'B')).toBe(false);
  const c = centres(run.file!, 30);
  for (const n of [0, 1, 2, 29]) test.info().annotations.push({ type: 'decoded RGB', description: `frame ${n}: ${c[n].join(',')} (D35 target 255,35,88)` });
  for (const n of [0, 1, 2]) expect(c[n].every((v, i) => Math.abs(v - c[29][i]) <= 1), `frame ${n}: ${c[n]} vs settled ${c[29]} ±1`).toBe(true);
});
