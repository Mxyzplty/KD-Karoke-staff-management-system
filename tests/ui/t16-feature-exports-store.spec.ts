// SPDX-License-Identifier: AGPL-3.0-only
// T16 W11 part B, deferred feature exports that need the fixture store. Plan rows R4, R5. Not run in rest mode.
//   R4  HDR: S5b (HDR10 PQ, HEVC 10-bit) re-encoded to SDR H.264 matches T15's preview (the paused editor canvas, tone-mapped) at 3
//       times. Oracle: preview (editorFrame). Match rule (D26 pick, lane A confirming): score() + expectMatch() of t16-feature-support:
//       mean SSIM >= .98 and <= 32 per channel at flat points. The remux path is switched off (remux: false) so the picture is
//       re-encoded whatever the source codec (t16a-remux L10 reads stats.path the same way).
//   R5  E-AC-3 audio (S5f) and AC-3 in Matroska (the MKV t13-export-formats.spec.ts builds; same name and arguments, so same file;
//       not store-gated): the exported file's level, in 100 ms windows, against ffmpeg's decode of the source. Oracle: ffmpeg ground
//       truth. Gate: 0.5 dB per window whose source level is >= -50 dBFS (T13's whole-file gain gate is 0.1 dB; a window of a lossy
//       re-encode is noisier, and 100 ms windows make a few-ms lag (T13 records the MKV's 5.33 ms) change the level by far less
//       than this: the lag itself is not re-tested). First and last window left out (codec edges, T13's 50 ms rule).
import { expect, test } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, decodePcm, decodeRgba, formatOf, genMedia, mkDoc, runExport, setup, fixture, haveFile, NO_STORE, streams } from './t16a-support';
import { decodeWithFfmpeg } from '../t13-support';
import { editorFrame, expectMatch, score, u8, type Score } from './t16-feature-support';
import { levels } from '../../apps/web/src/audio/oracle';

test.skip(!ffmpegAvailable(), 'ffmpeg decodes the export and the sources');
test.beforeEach(async ({ page }) => { await skipTour(page); });

const probeMs = (file: string) => Math.round(Number(formatOf(file).duration) * 1000);

// ---- R4 ---------------------------------------------------------------------------------------------------------------------------------
test('R4 HDR: an HDR10 (PQ) source re-encoded by the export matches the tone-mapped editor preview at 3 times (preview oracle; SSIM >= .98, <= 32 per channel at flat points)', async ({ page }) => {
  const s5b = fixture('synthetic', 'S5b-hdr10-pq-hevc10.mp4');
  test.skip(!haveFile(s5b), NO_STORE);
  test.setTimeout(900_000); // ingest of S5b about 113 s (t16a-remux.spec.ts l.138); the wait is 480 s
  const W = 320, H = 180, FPS = 30, ms = Math.min(1000, probeMs(s5b));
  const { id } = await setup(page, mkDoc([{ id: 'hdr', from: 0, to: ms, sourceDuration: probeMs(s5b) }], { fps: FPS, size: { width: W, height: H } }), { hdr: s5b }, 'T16 R4 HDR', 480_000);
  const run = await runExport(page, id, { remux: false }), r = completed(run);
  expect(r.stats.path, 'a re-encode, not the remux path').toBe('encode');
  const frames = decodeRgba(run.file!, W, H), times = [200, 500, 800].filter(t => t < ms), scores: Score[] = [];
  expect(times.length, 'three sample times inside the clip').toBe(3);
  for (const t of times) {
    const k = Math.round(t * FPS / 1000), preview = await editorFrame(page, t, FPS, W, H);
    scores.push(score(k, u8(frames[k]), preview, W, H));
  }
  expectMatch('R4 HDR10 export vs preview', scores);
});

// ---- R5 ---------------------------------------------------------------------------------------------------------------------------------
const WIN = 4800, GATE_DB = 0.5, FLOOR_DB = -50;
/** At 48 kHz the mix copies native mono into each stereo output channel at unity. */
function expectLevels(what: string, file: string, source: string, ms: number) {
  const channels = streams(source).filter(s => s.codec_type === 'audio').map(s => s.channels);
  expect(channels, `${what}: the source has one mono audio stream`).toEqual([1]);
  const got = decodePcm(file).left, want = decodeWithFfmpeg(source).subarray(0, Math.round(ms * 48)), n = Math.min(got.length, want.length), rows: string[] = [];
  expect(got.length, `${what}: the file holds the source's length`).toBeGreaterThanOrEqual(want.length - 4800);
  let gated = 0;
  for (let k = 1; (k + 1) * WIN <= n - WIN; k++) {
    const g = levels([got.subarray(k * WIN, (k + 1) * WIN), got.subarray(k * WIN, (k + 1) * WIN)]).rmsDb, w = levels([want.subarray(k * WIN, (k + 1) * WIN), want.subarray(k * WIN, (k + 1) * WIN)]).rmsDb;
    rows.push(`${k * 100} ms: ${g.toFixed(2)} / ${w.toFixed(2)}`);
    if (w < FLOOR_DB) continue;
    gated++;
    expect.soft(Math.abs(g - w), `${what}: window at ${k * 100} ms, file vs source RMS (dB)`).toBeLessThanOrEqual(GATE_DB);
  }
  test.info().annotations.push({ type: `${what} windows (file / source dBFS)`, description: rows.join('; ') });
  expect(gated, `${what}: windows above ${FLOOR_DB} dBFS that were gated`).toBeGreaterThan(0);
}
test('R5: an E-AC-3 source (S5f) exports with its level in 100 ms windows within 0.5 dB of ffmpeg\'s decode of the source (ffmpeg ground truth)', async ({ page }) => {
  const s5f = fixture('synthetic', 'S5f-eac3-audio.mp4');
  test.skip(!haveFile(s5f), NO_STORE);
  test.setTimeout(300_000);
  const ms = Math.min(2000, probeMs(s5f));
  const { id } = await setup(page, mkDoc([{ id: 'v', from: 0, to: ms, sourceDuration: probeMs(s5f) }], { fps: 30, size: { width: 160, height: 90 } }), { v: s5f }, 'T16 R5 E-AC-3');
  const run = await runExport(page, id);
  completed(run);
  expectLevels('S5f E-AC-3', run.file!, s5f, ms);
});
// Same file as t13-export-formats.spec.ts MKV() (genMedia caches by name): H.264 + AC-3 192 kb/s, a 200 Hz -> 4 kHz sweep at 0.25, 3 s.
const MKV = () => genMedia('t13-f-ac3-sweep.mkv', ['-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=3', '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*(200*t+633.333333*t*t)):s=48000:d=3',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '192k', '-ac', '1', '-shortest']);
test('R5: an AC-3 audio track in Matroska exports with its level in 100 ms windows within 0.5 dB of ffmpeg\'s decode of the source; the 5.33 ms delay is not re-tested (ffmpeg ground truth; not store-gated)', async ({ page }) => {
  test.setTimeout(300_000);
  const mkv = MKV();
  const { id } = await setup(page, mkDoc([{ id: 'm', from: 0, to: 2000, sourceDuration: 3000 }], { fps: 30, size: { width: 160, height: 90 } }), { m: mkv }, 'T16 R5 MKV AC-3');
  const run = await runExport(page, id);
  completed(run);
  expectLevels('MKV AC-3', run.file!, mkv, 2000);
});
