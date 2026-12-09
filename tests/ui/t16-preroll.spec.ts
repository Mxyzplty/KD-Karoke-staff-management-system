// SPDX-License-Identifier: AGPL-3.0-only
// T16 R31 / T13 OQ2 (W11 part B): block 0 of an MP4 / AAC source keeps its pre-roll. Oracle: ffmpeg ground truth (ffmpeg's decode of the
// same file from frame 0, which drops the AAC priming packet at -21.333 ms as the edit list says) and the written spec "T13 audio notes
// (C).md" l.718 (OQ2) and l.724-725. Each channel carries a 400 Hz tone at amplitude 0.2 (AAC-LC 192 kb/s, 48 kHz stereo).
// The existing T13 probe measured a first sample above 0.05 at frame 5.
// Red before the fix (audio/reader.ts block 0 started the sink at 0, decoding cold from the packet at 0): "first sample above 0.05"
// is frame ~548 (11.4 ms; T13 measured 548) against ~5 in ffmpeg, so the lead assertion fails, and the RMS of the first 20 ms is
// several dB under ffmpeg's (only ~58 % of the window carries the tone), so the level assertion fails too. After the fix (block 0
// starts at track.getFirstTimestamp(), negative for AAC in MP4; the existing `skip` drops samples before 0) the comparisons check the left channel.
// Light (no export): one project, one ingest, one openReader call in the page. Not run here (no Playwright in rest mode).
import { expect, test } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { decodePcm, genMedia, mkDoc, setup } from './t16a-support';
import { H264_709 } from './t16-feature-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the AAC source and decodes the reference');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const FS = 48000, HEAD = Math.round(0.02 * FS), THRESHOLD = 0.05;
const firstAbove = (x: ArrayLike<number>) => { for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > THRESHOLD) return i; return -1; };
const rmsDb = (x: ArrayLike<number>, n: number) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * x[i]; return 10 * Math.log10(Math.max(s / n, 1e-20)); };

test('R31 / T13 OQ2: block 0 of an MP4 / AAC source equals ffmpeg\'s decode from frame 0, its first 20 ms included (ffmpeg ground truth; written-spec oracle: T13 notes OQ2)', async ({ page }) => {
  const tone = '0.2*sin(2*PI*400*t)';
  const file = genMedia('t16-preroll-400-v2.mp4', [
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=30:duration=2',
    '-f', 'lavfi', '-i', `aevalsrc=${tone}|${tone}:s=48000:d=2:c=stereo`,
    ...H264_709, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2', '-shortest',
  ]);
  const { assets } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 2000 }], { fps: 30 }), { vid: file }, 'T16 preroll');
  // As the source worker reads the asset: openReader (WebCodecs through Mediabunny, no whole() stub needed for MP4 / AAC), block 0.
  const block = await page.evaluate(async ({ assetId, head }) => {
    const mods = ['/src/store/database.ts', '/src/audio/reader.ts'];
    const [{ projectStore }, { openReader }] = await Promise.all(mods.map(m => import(/* @vite-ignore */ m)));
    let whole = 0;
    const reader = await openReader(await projectStore.media.read(assetId), false, async () => { whole++; throw new Error('whole() must not run for MP4 / AAC'); });
    const native = await reader?.block(0); reader?.dispose();
    return native ? { whole, rate: native.rate as number, first: native.first as number, head: Array.from((native.data[0] as Float32Array).subarray(0, head)) } : null;
  }, { assetId: assets.vid, head: HEAD * 4 });
  expect(block, 'block 0 exists').not.toBeNull();
  expect(block!.whole, 'MP4 / AAC is read in blocks, not whole').toBe(0);
  expect(block!.rate, 'native rate').toBe(FS);
  expect(block!.first, 'block 0 starts at source frame 0').toBe(0);

  const ref = decodePcm(file).left, refFirst = firstAbove(ref.subarray(0, HEAD * 4)), gotFirst = firstAbove(block!.head);
  test.info().annotations.push({ type: 'first sample above 0.05', description: `page frame ${gotFirst}, ffmpeg frame ${refFirst} (T13: 548 before the fix, 5 in ffmpeg)` });
  expect(refFirst, 'precondition: ffmpeg\'s decode of the tone starts within 1 ms').toBeGreaterThanOrEqual(0);
  expect(refFirst, 'precondition: ffmpeg\'s decode of the tone starts within 1 ms').toBeLessThanOrEqual(48);
  // Both decoders start the tone on the same frame (±16 frames = 0.33 ms for the two decoders' own rounding; the pre-fix gap is ~540).
  expect(gotFirst, 'first sample above 0.05 (frame), page vs ffmpeg').toBeGreaterThanOrEqual(0);
  expect(Math.abs(gotFirst - refFirst), 'first sample above 0.05: |page - ffmpeg| (frames)').toBeLessThanOrEqual(16);

  const got = rmsDb(block!.head, HEAD), want = rmsDb(ref, HEAD);
  test.info().annotations.push({ type: 'first 20 ms RMS', description: `page ${got.toFixed(2)} dBFS, ffmpeg ${want.toFixed(2)} dBFS` });
  expect(Math.abs(got - want), 'RMS of the first 20 ms (dB), page vs ffmpeg').toBeLessThanOrEqual(1);

  let worst = 0; for (let i = 0; i < HEAD; i++) worst = Math.max(worst, Math.abs(block!.head[i] - ref[i]));
  test.info().annotations.push({ type: 'first 20 ms max |difference|', description: worst.toFixed(5) });
  expect(worst, 'max |page - ffmpeg| over the first 20 ms (tone amplitude 0.2; two AAC-LC decoders)').toBeLessThanOrEqual(0.02);
});
