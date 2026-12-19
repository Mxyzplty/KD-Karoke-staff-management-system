// SPDX-License-Identifier: AGPL-3.0-only
// T44 c1, red first (D45: the cases, the assertions and the timeout are frozen here). A short range exports through T16's own export
// path: startExport / awaitExport (L12) through t16a-support runExport; no parity runner. Author item 93: one-frame exports. Lane A's
// case D (18 Dec 22:30): under the lead cause the trigger is the audio length, not the frame count, so two frames at 60 fps (the same
// 1600 samples as one frame at 30 fps: apps/web/src/export/pipeline.ts l.185, round(frames / fps x 48000)) is a case too.
// Oracles:
//   "range plan"           = render/model.ts l.364 rangeFrameSpan: frames [floor(start x fps), ceil(end x fps) - 1];
//                            l.361 frameTime: frame n shows the timeline at n / fps x 1000 ms.
//   "ffprobe ground truth" = the exported file read back by ffprobe / ffmpeg (t16a-support).
//   "A14"                  = Xapp's stored A/V rule for an AAC export (Xapp reference compares and facts l.3457, G-02, pass at 60529d8):
//                            0 <= audio end - video end < 21.4 ms, starts within 1 frame.
//   "Q-F Opus rule"        = t16a-support expectOpus, where the audio is Opus (no AAC-LC in this browser, open item O2, or
//                            exportFaults.noAac).
// The document: 320 x 180, 2 s. An overlay track holds three full-frame rectangles: P (0-990 ms), Q (990-1030 ms), R (1030-2000 ms).
// Cases A, B and D put a 2 s testsrc2 + 440 Hz sine clip (makeAudioClip) on a video track under it (layerOrder is bottom first,
// render/model.ts l.136), so the clip is fully covered. Only the range's frames fall inside Q: at 30 fps frame 30 is 1000 ms
// (29: 966.7, 31: 1033.3); at 60 fps frames 60 and 61 are 1000 and 1016.7 ms (59: 983.3, 62: 1033.3).
// Cases: A one frame at 30 fps with the clip, default codec | B as A with exportFaults.noAac (forced Opus; the hook of
// t16a-output.spec.ts l.83) | C one frame at 30 fps, rectangles only (no audible item, so no audio stream: export/audio.ts l.72)
// | D two frames at 60 fps with the clip, default codec.
// Predicted on master fd2c72dd (T44 scope s3; lane A 18 Dec 22:30): Windows (AAC-LC encodable): A and D red at assertion 1 with
// "ENCODE_ERROR: Flushing error.", B and C green. Ubuntu (no AAC-LC, so the export writes Opus): A, B, C and D green.
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { aacSupported, completed, decodeRgba, expectOpus, makeAudioClip, rectShape, runExport, setup, streams, videoFrames, type Run } from './t16a-support';

const W = 320, H = 180, MS = 2000;
const COLOURS = { P: [255, 0, 0], Q: [0, 255, 0], R: [0, 0, 255] } as const;
const FORCE_OPUS = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.noAac = true; return {};";
const hex = (c: readonly number[]) => '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
const p = (v: unknown) => ({ defaultValue: v, keyframes: [] });
/** A full-frame rectangle (rectShape scaled up as in t16-d47-first-frames.spec.ts; position is the top-left). */
const fullShape = (id: string, colour: readonly number[], from: number, to: number) => {
  const s = rectShape(id, 'o1', { from, to }, hex(colour));
  s.details = { ...s.details, path: `M 0,0 L ${W},0 L ${W},${H} L 0,${H} Z`, points: [{ anchor: { x: 0, y: 0 } }, { anchor: { x: W, y: 0 } }, { anchor: { x: W, y: H } }, { anchor: { x: 0, y: H } }], width: W, height: H };
  s.properties = { ...s.properties, positionX: p(0), positionY: p(0), width: p(W), height: p(H) };
  return s;
};
const track = (id: string, kind: string) => ({ id, name: id.toUpperCase(), kind, muted: false, solo: false, locked: false, hidden: false, volume: 1 });
const clip = { id: 'clip', type: 'video', trackId: 'v1', display: { from: 0, to: MS }, trim: { from: 0, to: MS }, sourceDuration: MS, details: { name: 'clip' } };
const doc = (fps: number, audio: boolean) => {
  const tracks = [...(audio ? [track('v1', 'video')] : []), track('o1', 'overlay')];
  return {
    schemaVersion: 4, rev: 0, groups: {}, duration: MS, fps, size: { width: W, height: H }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
    tracks, layerOrder: tracks.map(t => ({ type: 'track', id: t.id })),
    items: [...(audio ? [clip] : []), fullShape('p', COLOURS.P, 0, 990), fullShape('q', COLOURS.Q, 990, 1030), fullShape('r', COLOURS.R, 1030, MS)],
  };
};
const centre = (frame: Buffer) => { const o = ((H >> 1) * W + (W >> 1)) * 4; return [...frame.subarray(o, o + 3)]; };
/** The name of the colour nearest to rgb (squared distance) among P, Q and R. */
const nearest = (rgb: number[]) => (Object.entries(COLOURS) as [string, readonly number[]][])
  .map(([name, c]) => ({ name, d: c.reduce((s, v, i) => s + (v - rgb[i]) ** 2, 0) })).sort((a, b) => a.d - b.d)[0].name;
const note = (type: string, description: string) => test.info().annotations.push({ type, description });
/** A14 on an AAC file: the audio is AAC 48 kHz stereo, 0 <= audio end - video end < 21.4 ms, starts within 1 frame. */
const expectA14 = (run: Run, fps: number) => {
  const all = streams(run.file!), v = all.find(s => s.codec_type === 'video'), a = all.find(s => s.codec_type === 'audio');
  expect(run.result!.audioCodec).toBe('aac');
  expect(a).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
  const gap = Number(a.start_time) + Number(a.duration) - (Number(v.start_time) + Number(v.duration));
  note('A14', `audio end - video end ${gap * 1000} ms, audio start ${a.start_time}, video start ${v.start_time}`);
  expect(Math.abs(Number(a.start_time) - Number(v.start_time))).toBeLessThanOrEqual(1 / fps);
  expect(gap).toBeGreaterThanOrEqual(-1e-6); expect(gap).toBeLessThan(0.0214);
};

type Case = { fps: number; range: { startS: number; endS: number }; frames: number; audio: boolean; forceOpus?: boolean };
/** Exports the case's range and checks it: 1 completed, 2 result.frames, 3 ffprobe's frame count, 4 every centre pixel nearest Q,
 *  5 the audio (A14 on AAC, the Q-F rule on Opus; no audio stream without the clip). */
async function check(page: Page, c: Case) {
  const { id } = await setup(page, doc(c.fps, c.audio), c.audio ? { clip: makeAudioClip(2) } : {}, 'T44 fixture');
  const aac = c.audio && !c.forceOpus && await aacSupported(page);
  note('codec path', c.audio ? (aac ? 'AAC-LC (A14)' : 'Opus (Q-F rule)') : 'no audio stream');
  const run = await runExport(page, id, { range: c.range }, c.forceOpus ? FORCE_OPUS : undefined);
  const r = completed(run);
  expect(r.frames).toBe(c.frames);
  expect(videoFrames(run.file!)).toHaveLength(c.frames);
  const decoded = decodeRgba(run.file!, W, H);
  expect(decoded).toHaveLength(c.frames);
  decoded.forEach((f, n) => { const rgb = centre(f); note('decoded RGB', `frame ${n}: ${rgb.join(',')}`); expect(nearest(rgb), `frame ${n}: ${rgb} nearest`).toBe('Q'); });
  if (!c.audio) { expect(streams(run.file!).map(s => s.codec_type)).toEqual(['video']); return; }
  if (aac) expectA14(run, c.fps); else expectOpus(run, c.fps);
}

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip and reads the exported file back');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

// Range plan: floor(30.25) = 30, ceil(30.75) - 1 = 30 (frame 30 only); floor(60.25) = 60, ceil(61.75) - 1 = 61 (frames 60 and 61).
const ONE_AT_30 = { startS: 30.25 / 30, endS: 30.75 / 30 }, TWO_AT_60 = { startS: 60.25 / 60, endS: 61.75 / 60 };

test('T44 A: one frame (30 fps, frame 30) with the audio clip, default codec: completes, 1 frame, centre nearest Q, AAC by A14 or Opus by the Q-F rule', async ({ page }) => {
  await check(page, { fps: 30, range: ONE_AT_30, frames: 1, audio: true });
});

test('T44 B: one frame (30 fps, frame 30) with the audio clip, forced Opus (exportFaults.noAac): completes, 1 frame, centre nearest Q, Opus by the Q-F rule', async ({ page }) => {
  await check(page, { fps: 30, range: ONE_AT_30, frames: 1, audio: true, forceOpus: true });
});

test('T44 C: one frame (30 fps, frame 30), rectangles only: completes, 1 frame, centre nearest Q, no audio stream', async ({ page }) => {
  await check(page, { fps: 30, range: ONE_AT_30, frames: 1, audio: false });
});

test('T44 D: two frames (60 fps, frames 60 and 61) with the audio clip, default codec: completes, 2 frames, both centres nearest Q, AAC by A14 or Opus by the Q-F rule', async ({ page }) => {
  await check(page, { fps: 60, range: TWO_AT_60, frames: 2, audio: true });
});
