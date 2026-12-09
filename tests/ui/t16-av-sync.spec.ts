// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (plan row A17; ticket l.187 "A/V offset ≤ 1 frame"; lane C ruling Q7): picture and sound stay in sync through the export.
// Source (generated, genMedia lavfi): a 160 × 90 black clip, 30 fps, 3 s, white from 1.000 s for 100 ms (frames 30–32), and a 1 kHz
// burst at amplitude 0.5 over the same 100 ms, silence elsewhere; H.264 without B-frames, BT.709 tags, AAC-LC 48 kHz stereo.
// Oracle: ffmpeg ground truth on the exported file, against the instant both events were generated at. Flash time = pts_time of the
// first frame whose mean RGB is over 128 (ffprobe frame times, ffmpeg RGBA decode); click time = the audio stream's start_time + the
// start of the first 1 ms window whose RMS reaches half of the loudest 1 ms window (so the AAC encoder's quiet pre-echo before an onset
// does not count). Gate: |click − flash| <= 1 / fps. The source file is measured the same way first, as a hard precondition (a bad
// source fails as setup, not as an export RED). Three rows: the clip at timeline 0 untrimmed (events at 1.0 s; one unedited H.264 / AAC
// clip at the canvas size, so the remux fast path likely copies its packets, apps/web/src/export/remux.ts remuxCandidate), the same with
// { remux: false } (the encoder path), and the clip trimmed by 500 ms (events at 0.5 s: the export seeks both streams by the same trim).
// Each row annotates result.stats.path (encode | remux). A RED on an encoded row is predicted (W14 slice 2 writer, inferred): AAC
// encoder priming not compensated, about 44 ms; the gate is not loosened. Works on the AAC and on the Opus branch (T16a open item O2).
// Small and short: not heavy. Not run by the author (lane A LIGHTS HOLD).
import { test, expect } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, decodePcm, decodeRgba, genMedia, mkDoc, rms, runExport, setup, streams, videoFrames } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip and reads the exported file back');
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const W = 160, H = 90, FPS = 30, FS = 48000, AT_S = 1, SECONDS = 3;
const BT709 = ['-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
const source = () => genMedia('t16-av-sync-flash-click.mp4', [
  '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=${SECONDS},drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,${AT_S})*lt(t,${AT_S + 0.1})'`,
  '-f', 'lavfi', '-i', `aevalsrc=exprs='if(gte(t,${AT_S})*lt(t,${AT_S + 0.1}),0.5*sin(2*PI*1000*t),0)':s=${FS}:d=${SECONDS}`,
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p', ...BT709,
  '-c:a', 'aac', '-b:a', '192k', '-ar', String(FS), '-ac', '2', '-shortest',
]);
const OFFSET_MS = 50;
const delayedSource = () => genMedia('t16-av-sync-flash-click-audio-50ms-late.mp4', [
  '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=${SECONDS},drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,${AT_S})*lt(t,${AT_S + 0.1})'`,
  '-f', 'lavfi', '-i', `aevalsrc=exprs='if(gte(t,${AT_S})*lt(t,${AT_S + 0.1}),0.5*sin(2*PI*1000*t),0)':s=${FS}:d=${SECONDS}`,
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '15', '-bf', '0', '-pix_fmt', 'yuv420p', ...BT709,
  '-af', `adelay=delays=${OFFSET_MS}:all=1`,
  '-c:a', 'aac', '-b:a', '192k', '-ar', String(FS), '-ac', '2', '-shortest',
]);
const note = (type: string, description: string) => { test.info().annotations.push({ type, description }); console.log(`[${type}] ${description}`); };

/** The flash (first frame with mean RGB > 128, its pts_time) and the click (audio start_time + the first 1 ms window at >= half the
 *  loudest window's RMS), in seconds. */
function events(file: string) {
  const frames = decodeRgba(file, W, H), times = videoFrames(file);
  const bright = frames.findIndex(f => { let s = 0; for (let i = 0; i < f.length; i += 4) s += f[i] + f[i + 1] + f[i + 2]; return s / (3 * W * H) > 128; });
  const { left, right } = decodePcm(file), win = FS / 1000, n = Math.floor(left.length / win), level: number[] = [];
  for (let k = 0; k < n; k++) level.push(Math.max(rms(left, k * win, (k + 1) * win), rms(right, k * win, (k + 1) * win)));
  const loudest = Math.max(...level), onset = level.findIndex(l => l >= loudest / 2);
  const a = streams(file).find(s => s.codec_type === 'audio'), audioStart = Number(a?.start_time ?? 0);
  return { flashS: bright < 0 ? NaN : times[bright].pts_time, flashFrame: bright, clickS: onset < 0 ? NaN : audioStart + onset / 1000, loudest, frames: frames.length, codec: a?.codec_name as string | undefined, audioStart, onsetMs: onset };
}

const ROWS: { label: string; trim: number; expectS: number; opts: Record<string, unknown> }[] = [
  { label: 'clip at 0, untrimmed', trim: 0, expectS: AT_S, opts: {} },
  { label: 'clip at 0, untrimmed, remux off', trim: 0, expectS: AT_S, opts: { remux: false } },
  { label: 'clip trimmed by 500 ms', trim: 500, expectS: AT_S - 0.5, opts: {} },
];
for (const { label, trim, expectS, opts } of ROWS) {
  test(`A17 A/V sync, ${label}: the exported flash and click are within 1 frame of each other (|Δ| <= 1/fps; ffmpeg ground truth; source measured as the control)`, async ({ page }) => {
    const file = source(), src = events(file);
    note('control: source', `flash ${src.flashS} s (frame ${src.flashFrame}), click ${src.clickS.toFixed(4)} s, Δ ${((src.clickS - src.flashS) * 1000).toFixed(2)} ms`);
    expect(Math.abs(src.clickS - src.flashS), 'precondition: generated source in sync').toBeLessThanOrEqual(1 / FPS);
    const ms = SECONDS * 1000 - trim, { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: ms, trim, sourceDuration: SECONDS * 1000 }], { fps: FPS, size: { width: W, height: H } }), { vid: file }, `T16 A17 ${label}`);
    const run = await runExport(page, id, opts);
    completed(run);
    note('export path', `${run.result?.stats?.path} (remux skipped: ${run.result?.stats?.remuxSkipped ?? 'no'}); options ${JSON.stringify(opts)}`);
    const out = events(run.file!), delta = out.clickS - out.flashS;
    note('export', `${out.codec}: flash ${out.flashS} s (frame ${out.flashFrame}), click ${out.clickS.toFixed(4)} s, Δ ${(delta * 1000).toFixed(2)} ms (gate ±${(1000 / FPS).toFixed(2)} ms); generated at ${expectS} s`);
    expect(out.flashFrame, 'a bright frame was found').toBeGreaterThanOrEqual(0);
    expect(out.loudest, 'the click is audible in the export').toBeGreaterThan(0.05);
    if (Math.abs(delta) > 1 / FPS) note('known predicted RED', 'AAC encoder priming not compensated (about 44 ms, W14 slice 2 writer\'s prediction, inferred)');
    expect.soft(Math.abs(delta), '|click − flash| (s)').toBeLessThanOrEqual(1 / FPS);
    expect.soft(Math.abs(out.flashS - expectS), 'the flash is on its own frame (1 frame)').toBeLessThanOrEqual(1 / FPS);
  });
}

// Positive control for A17's method (lane A ruling 24 Nov 22:18): a source with its audio delayed by OFFSET_MS must read that offset
// through the same events(). ffmpeg only, no app; ±1 ms = the 1 ms click window.
test(`A17 positive control: a source with its audio delayed by 50 ms reads Δ +50 ms (±1 ms, the 1 ms click window) through the same events(); ffmpeg only, no app`, () => {
  const c = events(delayedSource());
  note('positive control', `flash pts_time ${c.flashS} s (frame ${c.flashFrame}), audio start_time ${c.audioStart} s, onset window ${c.onsetMs} ms, click ${c.clickS.toFixed(4)} s, Δ ${((c.clickS - c.flashS) * 1000).toFixed(2)} ms (expected +${OFFSET_MS} ms ±1 ms)`);
  expect(c.flashFrame, 'the flash is frame 30').toBe(FPS * AT_S);
  expect(c.flashS, 'the flash pts_time').toBe(AT_S);
  expect(c.loudest, 'the click is audible').toBeGreaterThan(0.05);
  expect(Math.abs(c.clickS - (AT_S + OFFSET_MS / 1000)), '|click − (AT_S + offset)| (s)').toBeLessThanOrEqual(0.001);
  expect(Math.abs((c.clickS - c.flashS) - OFFSET_MS / 1000), '|(click − flash) − offset| (s)').toBeLessThanOrEqual(0.001);
});
