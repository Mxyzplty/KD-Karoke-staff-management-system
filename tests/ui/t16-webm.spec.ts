// SPDX-License-Identifier: AGPL-3.0-only
// T16 B9: the WebM export (apps/web/src/export/webm.ts; Mediabunny WebM output, VP9 then AV1, Opus audio). Oracles:
//   "CR"          = Author, 14 Nov 23:16: WebM is a real extra, a documented difference from Xapp; lane C's round spec: VP9 then AV1
//                   (no VP8), Opus 192 kb/s stereo 48 kHz; lane A, 14 Nov: no WebM size or bitrate limit (MP4's resolutions and caps).
//   "VP9 table"   = the VP9 level (WebM project, https://www.webmproject.org/vp9/levels/) at lane C's three points, 30 fps:
//                   1080×1920 at 20 Mb/s → 41, 3840×2160 at 20 Mb/s → 50, 720×1280 at ≤ 12 Mb/s → 31.
//   "RC 5.9"      = Xapp's AV1 row (lane R via lane A): 1080×1920 at 20 Mb/s = av01.0.08H.08.
//   "F §7 step 3" = findings §7 codec negotiation: fallbacks per container, final fallback H.264/MP4, each fallback a message.
//   ffprobe of the finished file is the ground truth for container, codec, size and audio; the encoder's isConfigSupported and
//   configure calls (logged in the page) are the ground truth for the codec string and the bitrate the export asked for (a 1 s
//   still image never reaches its target bitrate).
// Not run by the author (lane rule: Playwright runs need lane A's heavy slot).
import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, formatOf, imageDoc, makeAudioClip, mkDoc, runExport, setup, streams } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source media and ffprobe reads the exported file');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

/** Logs every VideoEncoder isConfigSupported and configure; `refuse` makes isConfigSupported answer false for codecs that start with it. */
const encoderLog = (refuse: string[] = []) => `
  const configure = VideoEncoder.prototype.configure, isSupported = VideoEncoder.isConfigSupported.bind(VideoEncoder);
  window.__webm = { probes: [], configs: [] };
  VideoEncoder.prototype.configure = function (c) { window.__webm.configs.push(c); return configure.call(this, c); };
  VideoEncoder.isConfigSupported = async c => { window.__webm.probes.push(c.codec); return ${JSON.stringify(refuse)}.some(p => c.codec.startsWith(p)) ? { supported: false, config: c } : isSupported(c); };
  return {};
`;
type Log = { probes: string[]; configs: VideoEncoderConfig[] };
const log = (page: Page) => page.evaluate(() => (window as unknown as { __webm: Log }).__webm);
const video = (file: string) => streams(file).find(s => s.codec_type === 'video');
const clampText = /at most 1080p|WebM exports use/;

test('B9 container and codec: format webm writes a WebM file with VP9 (AV1 allowed), named .webm, typed video/webm (CR; ffprobe)', async ({ page }) => {
  const { id } = await setup(page, imageDoc(1000, 30), { img: media('pattern.png') });
  const run = await runExport(page, id, { format: 'webm', filename: 'clip' }, encoderLog());
  const r = completed(run);
  expect(formatOf(run.file!).format_name).toContain('webm');
  expect(['vp9', 'av1']).toContain(video(run.file!).codec_name);
  expect(r).toMatchObject({ filename: 'clip.webm', blobType: 'video/webm', frames: 30 });
  expect(r.stats.path).toBe('encode');
  expect((await log(page)).probes[0]).toMatch(/^vp09\.00\.\d+\.08$/); // CR: VP9 is tried first
});

test('B9 AV1 fallback: when VP9 cannot be encoded the file is AV1 in WebM, with the fallback message (CR, F §7 step 3)', async ({ page }) => {
  const { id } = await setup(page, imageDoc(1000, 30), { img: media('pattern.png') });
  const run = await runExport(page, id, { format: 'webm' }, encoderLog(['vp09']));
  const r = completed(run);
  expect(formatOf(run.file!).format_name).toContain('webm');
  expect(video(run.file!).codec_name).toBe('av1');
  expect(r.profile).toBe('AV1');
  expect((await log(page)).configs.at(-1)!.codec).toMatch(/^av01\.0\.\d\d[MH]\.08$/);
  expect(r.messages.some((m: string) => m.startsWith('VP9 is not supported by this browser'))).toBe(true);
});

test('B9 final fallback: with neither VP9 nor AV1 the export is H.264 in MP4, named .mp4, with a message for each step (F §7 step 3)', async ({ page }) => {
  const { id } = await setup(page, imageDoc(1000, 30), { img: media('pattern.png') });
  const run = await runExport(page, id, { format: 'webm', filename: 'clip' }, encoderLog(['vp09', 'av01']));
  const r = completed(run), messages: string[] = r.messages;
  expect(formatOf(run.file!).format_name).toContain('mp4');
  expect(video(run.file!).codec_name).toBe('h264');
  expect(r).toMatchObject({ filename: 'clip.mp4', blobType: 'video/mp4' });
  expect(messages.some(m => m.startsWith('VP9 is not supported by this browser'))).toBe(true);
  expect(messages.some(m => m.startsWith('AV1 is not supported by this browser'))).toBe(true);
  expect(messages).toContain('This browser cannot encode WebM video, so the export is H.264 in an MP4 file.');
});

test('B9 VP9 levels: the three points give vp09.00.41.08, vp09.00.50.08 and vp09.00.31.08 in the probe and the configure call (VP9 table; ffprobe size)', async ({ page }) => {
  const points: [{ width: number; height: number }, number, string][] = [
    [{ width: 1080, height: 1920 }, 20_000_000, 'vp09.00.41.08'],
    [{ width: 3840, height: 2160 }, 20_000_000, 'vp09.00.50.08'],
    [{ width: 720, height: 1280 }, 12_000_000, 'vp09.00.31.08'],
  ];
  for (const [size, bitrate, codec] of points) {
    const at = `${size.width}×${size.height} at ${bitrate / 1e6} Mb/s`;
    const { id } = await setup(page, imageDoc(500, 30, size), { img: media('pattern.png') });
    const run = await runExport(page, id, { format: 'webm', resolution: 'original', bitrate }, encoderLog());
    completed(run);
    const l = await log(page);
    expect(l.probes[0], at).toBe(codec);
    expect(l.configs.at(-1), at).toMatchObject({ codec, width: size.width, height: size.height, bitrate });
    expect(video(run.file!), at).toMatchObject({ codec_name: 'vp9', ...size });
  }
});

test('B9 AV1 row: with VP9 refused, 1080×1920 at 20 Mb/s probes av01.0.08H.08 (RC 5.9) and the file is AV1 at that size', async ({ page }) => {
  const size = { width: 1080, height: 1920 };
  const { id } = await setup(page, imageDoc(500, 30, size), { img: media('pattern.png') });
  const run = await runExport(page, id, { format: 'webm', resolution: 'original', bitrate: 20_000_000 }, encoderLog(['vp09']));
  completed(run);
  const l = await log(page);
  expect(l.probes.slice(0, 2)).toEqual(['vp09.00.41.08', 'av01.0.08H.08']);
  expect(l.configs.at(-1)).toMatchObject({ codec: 'av01.0.08H.08', ...size, bitrate: 20_000_000 });
  expect(video(run.file!)).toMatchObject({ codec_name: 'av1', ...size });
});

test('B9 no size limit: a 1080p canvas at 4K exports 3840×2160 and a portrait canvas at 4K 2160×3840, with no size message (CR, lane A; ffprobe)', async ({ page }) => {
  for (const [canvas, out] of [[{ width: 1920, height: 1080 }, { width: 3840, height: 2160 }], [{ width: 1080, height: 1920 }, { width: 2160, height: 3840 }]] as const) {
    const at = `${canvas.width}×${canvas.height} at 4K`;
    const { id } = await setup(page, imageDoc(500, 30, canvas), { img: media('pattern.png') });
    const run = await runExport(page, id, { format: 'webm', resolution: '4k' }, encoderLog());
    const r = completed(run);
    expect(r.size, at).toEqual(out);
    expect(video(run.file!), at).toMatchObject(out);
    expect(r.messages.filter((m: string) => clampText.test(m)), at).toEqual([]);
  }
});

test('B9 no bitrate limit: 40 Mb/s and 1 Mb/s reach the encoder unchanged, with no bitrate message (CR, lane A; the logged encoder config)', async ({ page }) => {
  const { id } = await setup(page, imageDoc(500, 30), { img: media('pattern.png') });
  for (const bitrate of [40_000_000, 1_000_000]) {
    const run = await runExport(page, id, { format: 'webm', bitrate }, encoderLog());
    const r = completed(run);
    expect((await log(page)).configs.at(-1)!.bitrate, `${bitrate / 1e6} Mb/s`).toBe(bitrate);
    expect(r.messages.filter((m: string) => clampText.test(m)), `${bitrate / 1e6} Mb/s`).toEqual([]);
  }
});

test('B9 Opus audio: a clip with AAC sound exports to WebM with one Opus 48 kHz stereo stream and no remux (CR; ffprobe)', async ({ page }) => {
  const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 3000 }], { fps: 30, size: { width: 320, height: 180 } }), { vid: makeAudioClip(3) });
  const run = await runExport(page, id, { format: 'webm' }, encoderLog());
  const r = completed(run), all = streams(run.file!), a = all.find(s => s.codec_type === 'audio');
  expect(all.map(s => s.codec_type).sort()).toEqual(['audio', 'video']);
  expect(a).toMatchObject({ codec_name: 'opus', sample_rate: '48000', channels: 2 });
  expect(r.audioCodec).toBe('opus');
  expect(r.stats.remuxSkipped).toBe('WebM output is always encoded');
});
