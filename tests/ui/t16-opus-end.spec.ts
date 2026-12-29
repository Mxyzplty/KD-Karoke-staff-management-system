// SPDX-License-Identifier: AGPL-3.0-only
// T16, red first: the Opus sound of an MP4 export ends at most one frame after the picture (ticket T16 "A/V offset <= 1 frame"; T16a
// Q-F). An Opus packet is 20 ms, longer than a frame at 60 fps, so the last packet has to end with the sound and not after 20 ms.
// Oracles:
//   "Q-F"                  = t16a-support expectOpus: 0 <= audio duration - video duration <= 1 frame.
//   "range plan"           = render/model.ts rangeFrameSpan: frames [floor(start x fps), ceil(end x fps) - 1].
//   "sample count"         = export/pipeline.ts runExport: N = round(frames / fps x 48000).
//   "lead-in"              = the encoder's 312 samples before the sound (PreSkip, read in this browser's earlier exports, 28 Dec 2026), so
//                            the sound ends at N + 312 in the track: ceil((N + 312) / 960) packets, and the last one lasts what is left
//                            (Opus in ISOBMFF 0.6.8, 4.3.4: the last sample's duration counts its valid samples only).
//   "no sound lost"        = from the first to the last loud sample (above 0.2 x the peak) the decoded file holds N samples, less 2 ms for
//                            the tone's zero crossings; read by ffmpeg and by the browser's own decoder. The source tone covers the range.
// Cases, both 60 fps with forced Opus (exportFaults.noAac): short 7 frames (N = 5600), long 187 frames (3.117 s, N = 149600). In both the
// last packet's 960 samples end 1120 samples (23.33 ms) after the picture.
// Predicted before the fix: both red at expectOpus's upper limit, 0.023333 s against 0.016667 s; every check above it passes.
// Predicted with the fix: both green, the sound 312 samples (6.5 ms) longer than the picture.
import { readFileSync } from 'node:fs';
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { completed, decodePcm, expectOpus, makeAudioClip, mkDoc, packets, runExport, setup } from './t16a-support';

const FPS = 60, RATE = 48000, LEAD_IN = 312, PACKET = 960, FIRST = 30, CLIP_S = 4;
const FORCE_OPUS = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.noAac = true; return {};";
const note = (type: string, description: string) => test.info().annotations.push({ type, description });
/** The number of samples from the first to the last one above 0.2 x the peak. */
const loudSpan = (x: ArrayLike<number>) => {
  let peak = 0, first = -1, last = -1;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > 0.2 * peak) { if (first < 0) first = i; last = i; }
  return { peak, first, last, span: last - first + 1, length: x.length };
};
/** The left channel as this browser decodes the file (decodeAudioData). */
const browserPcm = (page: Page, file: string) => page.evaluate(async b64 => {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return [...(await new OfflineAudioContext(2, 1, 48000).decodeAudioData(bytes.buffer)).getChannelData(0)];
}, readFileSync(file).toString('base64'));

async function check(page: Page, frames: number) {
  const N = frames / FPS * RATE, ms = CLIP_S * 1000;
  const doc = mkDoc([{ id: 'clip', from: 0, to: ms, sourceDuration: ms }], { fps: FPS }), { id } = await setup(page, doc, { clip: makeAudioClip(CLIP_S) }, 'T16 Opus end');
  const run = await runExport(page, id, { range: { startS: (FIRST + 0.25) / FPS, endS: (FIRST + frames - 0.25) / FPS } }, FORCE_OPUS);
  expect(completed(run).frames).toBe(frames);
  const sound = packets(run.file!, 'a:0');
  expect(sound, 'audio packets (ffprobe)').toHaveLength(Math.ceil((N + LEAD_IN) / PACKET));
  for (const p of sound) expect(p.size, 'bytes in an audio packet').toBeGreaterThan(0);
  for (const [reader, pcm] of [['ffmpeg', decodePcm(run.file!).left], ['browser', await browserPcm(page, run.file!)]] as const) {
    const s = loudSpan(pcm);
    note(reader, JSON.stringify(s));
    expect(s.peak, `${reader}: not silent`).toBeGreaterThan(0.05);
    expect(s.span, `${reader}: samples from the first to the last loud one, of ${N}`).toBeGreaterThanOrEqual(N - 0.002 * RATE);
  }
  const a = expectOpus(run, FPS);
  expect(Number(a.duration) * RATE, 'audio track, in samples').toBeCloseTo(N + LEAD_IN, 0);
}

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip and reads the exported file back');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

test('T16 Opus end, short: 7 frames at 60 fps, forced Opus: the sound ends within 1 frame of the picture, and none is lost', async ({ page }) => {
  await check(page, 7);
});

test('T16 Opus end, long: 187 frames at 60 fps, forced Opus: the sound ends within 1 frame of the picture, and none is lost', async ({ page }) => {
  await check(page, 187);
});
