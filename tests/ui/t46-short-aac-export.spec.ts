// SPDX-License-Identifier: AGPL-3.0-only
// T46 c1, red first: an AAC export of 1024 samples or fewer (Author item 100). Modelled on t44-one-frame-export.spec.ts: the same
// export path (startExport / awaitExport through t16a-support runExport), source clip and rectangles.
// Oracles:
//   "range plan"           = render/model.ts rangeFrameSpan: frames [floor(start x fps), ceil(end x fps) - 1]; frame n shows the
//                            timeline at n / fps x 1000 ms (T44's header).
//   "sample count"         = export/pipeline.ts runExport: round(frames / fps x 48000).
//   "ffprobe ground truth" = the exported file read back by ffprobe / ffmpeg (t16a-support).
//   "A14"                  = Xapp's stored A/V rule for an AAC export (Xapp reference compares and facts l.3457):
//                            0 <= audio end - video end < 21.4 ms, starts within 1 frame.
//   "one AAC packet"       = an AAC-LC packet is 1024 samples, so a 48 kHz track of k packets lasts k x 1024 / 48000 s (the stored
//                            packet rule, tests/t44-aac-padding.test.ts). The count is read from ffprobe's track duration.
//   "loudness"             = lane E's measurement of 23 Dec with ffmpeg's aac_mf, the same Windows encoder: no start delay, and packet 1
//                            alone has peak 0.507 (800 samples) and 0.531 (960) for an input peak of 0.500, so 1.01 and 1.06 x the
//                            input. A silent packet gives about 0.01 x. The limit, 0.5 x the source's peak per channel, was fixed
//                            before any run. AAC path only.
//   "short Opus rule"      = where this browser has no AAC-LC encoder: every check of t16a-support expectOpus (Q-F), but exactly 2 Opus
//                            packets in place of its upper limit, "at most 1 frame of extra sound". An Opus packet is 20 ms, and the
//                            encoder writes 2 of them for one frame of 16.7 or 20 ms (measured on Ubuntu, below), so 40 ms of sound:
//                            the one-frame limit can't hold for A. Author, item 172, 24 Dec 2026, this file only.
//                            The two test titles still say "Opus by the Q-F rule", so that no test list changes (lane A's call).
// The document: 320 x 180, 2 s. A 2 s testsrc2 + 440 Hz sine clip (makeAudioClip) lies on a video track, fully covered by full-frame
// rectangles (layerOrder is bottom first): P (0-990 ms) and Q (990-1030 ms) on o1, R (1010-2000 ms) on o2 above them. So Q shows
// from 990 to 1010 ms only, and only the range's frame falls inside it: at 60 fps frame 60 is 1000 ms (59: 983.3, 61: 1016.7);
// at 50 fps frame 50 is 1000 ms (49: 980, 51: 1020).
// Cases: A one frame at 60 fps (800 samples) | B one frame at 50 fps (960 samples); both with the clip, default codec.
// Predicted before the fix (849a3369): Windows (AAC-LC encodable): A and B red at the first assertion (completed) with
// "ENCODE_ERROR: Flushing error.". Ubuntu (no AAC-LC, so the export writes Opus): A and B green, by the one-frame limit.
// Predicted with the fix: Windows: A and B green, with 1 AAC packet and the loudness check passing. Ubuntu: A and B green as before
// (Opus, so no loudness check). That was wrong for A: in the Ubuntu gate of 24 Dec 2026 A was red at the one-frame limit (0.023333 s
// against 0.016667 s); B passed, its gap was not recorded. Measured with the short Opus rule on 9723de55, Ubuntu container, 24 Dec
// 2026: A and B green, each with 2 audio packets and 0.040000 s of audio; video 0.016667 s (A) and 0.020000 s (B), so 23.333 ms and
// 20 ms of extra sound.
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { OPUS_MESSAGE, aacSupported, completed, decodePcm, decodeRgba, makeAudioClip, packets, rectShape, runExport, setup, streams, videoFrames, type Run } from './t16a-support';

const W = 320, H = 180, MS = 2000;
const COLOURS = { P: [255, 0, 0], Q: [0, 255, 0], R: [0, 0, 255] } as const;
const hex = (c: readonly number[]) => '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
const p = (v: unknown) => ({ defaultValue: v, keyframes: [] });
/** A full-frame rectangle (T44's fullShape, with the track as a parameter). */
const fullShape = (id: string, trackId: string, colour: readonly number[], from: number, to: number) => {
  const s = rectShape(id, trackId, { from, to }, hex(colour));
  s.details = { ...s.details, path: `M 0,0 L ${W},0 L ${W},${H} L 0,${H} Z`, points: [{ anchor: { x: 0, y: 0 } }, { anchor: { x: W, y: 0 } }, { anchor: { x: W, y: H } }, { anchor: { x: 0, y: H } }], width: W, height: H };
  s.properties = { ...s.properties, positionX: p(0), positionY: p(0), width: p(W), height: p(H) };
  return s;
};
const track = (id: string, kind: string) => ({ id, name: id.toUpperCase(), kind, muted: false, solo: false, locked: false, hidden: false, volume: 1 });
const clip = { id: 'clip', type: 'video', trackId: 'v1', display: { from: 0, to: MS }, trim: { from: 0, to: MS }, sourceDuration: MS, details: { name: 'clip' } };
const doc = (fps: number) => {
  const tracks = [track('v1', 'video'), track('o1', 'overlay'), track('o2', 'overlay')];
  return {
    schemaVersion: 4, rev: 0, groups: {}, duration: MS, fps, size: { width: W, height: H }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
    tracks, layerOrder: tracks.map(t => ({ type: 'track', id: t.id })),
    items: [clip, fullShape('p', 'o1', COLOURS.P, 0, 990), fullShape('q', 'o1', COLOURS.Q, 990, 1030), fullShape('r', 'o2', COLOURS.R, 1010, MS)],
  };
};
const centre = (frame: Buffer) => { const o = ((H >> 1) * W + (W >> 1)) * 4; return [...frame.subarray(o, o + 3)]; };
/** The name of the colour nearest to rgb (squared distance) among P, Q and R. */
const nearest = (rgb: number[]) => (Object.entries(COLOURS) as [string, readonly number[]][])
  .map(([name, c]) => ({ name, d: c.reduce((s, v, i) => s + (v - rgb[i]) ** 2, 0) })).sort((a, b) => a.d - b.d)[0].name;
const note = (type: string, description: string) => test.info().annotations.push({ type, description });
/** The largest absolute sample. */
const peak = (x: Float32Array) => x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
/** A14 on an AAC file (AAC 48 kHz stereo, 0 <= audio end - video end < 21.4 ms, starts within 1 frame), exactly 1 audio packet, and
 *  per channel a peak of at least half the source clip's between 0.9 and 1.1 s (loudness). */
const expectShortAac = (run: Run, fps: number, source: string) => {
  const all = streams(run.file!), v = all.find(s => s.codec_type === 'video'), a = all.find(s => s.codec_type === 'audio');
  expect(run.result!.audioCodec).toBe('aac');
  expect(a).toMatchObject({ codec_name: 'aac', sample_rate: '48000', channels: 2 });
  const gap = Number(a.start_time) + Number(a.duration) - (Number(v.start_time) + Number(v.duration));
  note('A14', `audio end - video end ${gap * 1000} ms, audio start ${a.start_time}, video start ${v.start_time}, audio duration ${a.duration}`);
  expect(Math.abs(Number(a.start_time) - Number(v.start_time))).toBeLessThanOrEqual(1 / fps);
  expect(gap).toBeGreaterThanOrEqual(-1e-6); expect(gap).toBeLessThan(0.0214);
  expect(Number(a.duration) * 48000 / 1024, 'audio packets (track duration / 1024 samples)').toBeCloseTo(1, 3);
  const outPcm = decodePcm(run.file!), sourcePcm = decodePcm(source);
  const peaks = (['left', 'right'] as const).map(c => ({ c, out: peak(outPcm[c]), source: peak(sourcePcm[c].subarray(0.9 * 48000, 1.1 * 48000)) }));
  note('loudness', peaks.map(q => `${q.c}: out ${q.out}, source ${q.source}`).join('; '));
  for (const q of peaks) {
    expect(q.source, `${q.c}: the source clip is not silent`).toBeGreaterThan(0.05);
    expect(q.out, `${q.c}: peak of the export against 0.5 x the source's`).toBeGreaterThanOrEqual(0.5 * q.source);
  }
};
/** The checks of t16a-support expectOpus (Q-F), with exactly 2 Opus packets of 20 ms (960 samples) in place of its upper limit of
 *  1 frame on audio duration - video duration (Author, item 172, this file only). */
const expectShortOpus = (run: Run, fps: number) => {
  const r = run.result!, all = streams(run.file!), v = all.find(s => s.codec_type === 'video'), a = all.find(s => s.codec_type === 'audio');
  expect(r.audioCodec).toBe('opus'); expect(r.messages).toContain(OPUS_MESSAGE);
  expect(all.map(s => s.codec_type).sort()).toEqual(['audio', 'video']);
  expect(a).toMatchObject({ codec_name: 'opus', sample_rate: '48000', channels: 2 });
  const gap = Number(a.duration) - Number(v.duration), audioPackets = packets(run.file!, 'a:0');
  note('short Opus', `${audioPackets.length} audio packets, audio duration ${a.duration}, video duration ${v.duration}, audio - video duration ${gap * 1000} ms, audio start ${a.start_time}, video start ${v.start_time}`);
  expect(Math.abs(Number(a.start_time) - Number(v.start_time))).toBeLessThanOrEqual(1 / fps);
  expect(gap).toBeGreaterThanOrEqual(-1e-6);
  expect(audioPackets, 'audio packets (ffprobe)').toHaveLength(2);
  for (const q of audioPackets) expect(q.size, 'bytes in an audio packet').toBeGreaterThan(0);
  expect(Number(a.duration) * 48000 / 960, 'audio packets (track duration / 960 samples)').toBeCloseTo(2, 3);
};

/** Exports the one frame and checks it: 1 completed, 2 result.frames, 3 ffprobe's frame count, 4 the centre pixel nearest Q,
 *  5 the audio (A14, one packet and the loudness on AAC; on Opus the Q-F checks with exactly 2 packets, 40 ms, in place of the
 *  one-frame limit, because an Opus packet is 20 ms and the encoder writes 2 for one frame: Author, item 172). */
async function check(page: Page, fps: number, range: { startS: number; endS: number }) {
  const source = makeAudioClip(2), { id } = await setup(page, doc(fps), { clip: source }, 'T46 fixture');
  const aac = await aacSupported(page);
  note('codec path', aac ? 'AAC-LC (A14, one packet, loudness)' : 'Opus (Q-F checks, but exactly 2 packets of 20 ms, 40 ms of sound, in place of the one-frame limit, which one frame of 16.7 ms can\'t meet: Author, item 172, this file only)');
  const run = await runExport(page, id, { range });
  const r = completed(run);
  expect(r.frames).toBe(1);
  expect(videoFrames(run.file!)).toHaveLength(1);
  const decoded = decodeRgba(run.file!, W, H);
  expect(decoded).toHaveLength(1);
  const rgb = centre(decoded[0]);
  note('decoded RGB', rgb.join(','));
  expect(nearest(rgb), `${rgb} nearest`).toBe('Q');
  if (aac) expectShortAac(run, fps, source); else expectShortOpus(run, fps);
}

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip and reads the exported file back');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

// Range plan: floor(60.25) = 60, ceil(60.75) - 1 = 60 (frame 60 only); floor(50.25) = 50, ceil(50.75) - 1 = 50 (frame 50 only).
const ONE_AT_60 = { startS: 60.25 / 60, endS: 60.75 / 60 }, ONE_AT_50 = { startS: 50.25 / 50, endS: 50.75 / 50 };

test('T46 A: one frame (60 fps, frame 60, 800 samples) with the audio clip, default codec: completes, 1 frame, centre nearest Q, AAC by A14 with 1 packet or Opus by the Q-F rule', async ({ page }) => {
  await check(page, 60, ONE_AT_60);
});

test('T46 B: one frame (50 fps, frame 50, 960 samples) with the audio clip, default codec: completes, 1 frame, centre nearest Q, AAC by A14 with 1 packet or Opus by the Q-F rule', async ({ page }) => {
  await check(page, 50, ONE_AT_50);
});
