// SPDX-License-Identifier: AGPL-3.0-only
// HEAVY (W15's heavy runs only, through lane A's heavy slot): long real 1080p exports. Do not run in a light pass. Every test here
// skips unless CUTFRAME_HEAVY=1 is set, so a local full suite with the fixture store does not run them unplanned.
// T16 A19 (W9, W15): every master plan §1b fallback fixture exports in the browser with no helper.
// - Motion-graphic rows: FX-2's MG projects (master plan fixtures, FX-2: a 60 s three.js MG at 1080p and five overlapping copies
//   of it), read from the fixture store (prerequisites/, made by fixtures/make-prerequisites.py). A18's MG cache part rides along:
//   stats.mgCachePeakBytes ≤ 64 MiB (master plan §1b). The fixtures have no memory figure yet (plan Risk 3), so the heap peak is
//   recorded as an annotation, not asserted.
// - Format rows (master plan §1b l.64: HEVC 10-bit, ProRes, VFR, MKV / AC-3): the S5 store files at full length (3 s) on a 1080p
//   canvas (T16a L10 exports 1 s on a small canvas), plus a generated 3 s 1080p MKV with AC-3, because no store file is MKV + AC-3.
// Oracles: written-spec oracle (ticket T16 l.186, plan A19: each completes, frame count = ceil(duration × fps), no helper) and
// ffprobe ground truth for the frame count. R5 (AC-3 exported) on the AC-3 rows: the export's PCM against ffmpeg's decode of the
// source (ffmpeg ground truth; it replaces the plan's "T14's decoded source PCM", which would check T14's decoder against itself):
// lag ≤ 1 frame (A17's bound; T13's 1 ms lag gate stays T13's known failure, the 5.33 ms Matroska AC-3 delay) and the RMS of each
// output channel within 5 % of the mono source (L11's tolerance; a mono source goes to L and R at unity, T16a interpretation 7).
import { expect, type Page, type Request } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { ffmpegAvailable } from '../media-fixtures';
import { createProject, skipTour } from './t02-support';
import { test } from './t16-persistent-support';
import { aacSupported, completed, decodePcm, expectOpus, ff, fixture, formatOf, genMedia, haveFile, mkDoc, NO_STORE, OPUS_MESSAGE, rms, runExport, setup, streams, videoFrames } from './t16a-support';

const MG_FIXTURES = ['FX-2-1-threejs-60s.json', 'FX-2-5-threejs-60s.json'];

test.skip(process.env.CUTFRAME_HEAVY !== '1', 'HEAVY: W15 heavy slot only (set CUTFRAME_HEAVY=1)');
test.skip(!ffmpegAvailable(), 'ffprobe reads the exported file back');
test.setTimeout(3_600_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

/** No helper and no network: collects every request the page makes outside the app's own origin while `body` runs. */
async function offOrigin<T>(page: Page, body: () => Promise<T>): Promise<{ out: T; outside: string[] }> {
  const origin = new URL(page.url()).origin, outside: string[] = [];
  const seen = (r: Request) => { const u = r.url(); if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) outside.push(u); };
  page.on('request', seen);
  try { return { out: await body(), outside }; } finally { page.off('request', seen); }
}

for (const name of MG_FIXTURES) {
  test(`HEAVY A19 ${name}: exports with no helper, ceil(duration × fps) frames, MG cache ≤ 64 MiB (written-spec oracle: plan A19 / master plan §1b; ffprobe ground truth)`, async ({ page }) => {
    const file = fixture('prerequisites', name);
    test.skip(!haveFile(file), NO_STORE);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    const id = await createProject(page, doc, `T16 A19 ${name}`);
    const { out: run, outside } = await offOrigin(page, () => runExport(page, id));
    const r = completed(run), expected = Math.ceil(doc.duration / 1000 * doc.fps);
    test.info().annotations.push({ type: 'stats', description: JSON.stringify({ wallMs: run.wallMs, mgCachePeakBytes: r.stats.mgCachePeakBytes, graphicRetries: r.stats.graphicRetries, heapPeakBytes: r.stats.heapPeakBytes, timing: r.stats.timing }) });
    expect(outside).toEqual([]);
    expect(r.frames).toBe(expected);
    expect(Number(streams(run.file!).find(s => s.codec_type === 'video').nb_frames)).toBe(expected);
    expect(r.stats.mgCachePeakBytes).toBeGreaterThan(0);
    expect(r.stats.mgCachePeakBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  });
}

// ---- format rows ------------------------------------------------------------------------------------------------------------------
const SIZE = { width: 1920, height: 1080 }, FPS = 30, RATE = 48000;
/** T13's MKV / AC-3 recipe (t13-export-formats.spec.ts) at 1080p: a 3 s picture and a mono AC-3 sweep, which has one clear lag. */
const mkvAc3 = () => genMedia('t16-w15-ac3-sweep-1080p.mkv', ['-f', 'lavfi', '-i', `testsrc2=size=1920x1080:rate=${FPS}:duration=3`,
  '-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*(200*t+633.333333*t*t)):s=48000:d=3',
  '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '0', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-b:a', '192k', '-ac', '1', '-shortest']);
// `ac3`: the row also runs the R5 PCM gate; `lag`: its sound has a single best lag (a sweep), so the lag gate applies too.
const FORMATS: { name: string; file: () => string; store: boolean; ac3?: boolean; lag?: boolean }[] = [
  { name: 'S5i HEVC 10-bit SDR', file: () => fixture('synthetic', 'S5i-hevc10-sdr.mp4'), store: true },
  { name: 'S5b HEVC 10-bit HDR10 (PQ)', file: () => fixture('synthetic', 'S5b-hdr10-pq-hevc10.mp4'), store: true },
  { name: 'S5h ProRes 422', file: () => fixture('synthetic', 'S5h-prores422.mov'), store: true },
  { name: 'S5a VFR H.264', file: () => fixture('synthetic', 'S5a-vfr.mp4'), store: true },
  { name: 'S5g Matroska (H.264 + Opus)', file: () => fixture('synthetic', 'S5g-container.mkv'), store: true },
  { name: 'S5e AC-3 audio', file: () => fixture('synthetic', 'S5e-ac3-audio.mp4'), store: true, ac3: true },
  { name: 'MKV / AC-3 (generated)', file: mkvAc3, store: false, ac3: true, lag: true },
];
const probeMs = (file: string) => Math.round(Number(formatOf(file).duration) * 1000);
/** Mono float PCM at 48 kHz from the first audio stream (ffmpeg, `-ac 1`: no −3 dB stereo read-back of a mono source). */
function decodeMono(file: string): Float32Array {
  const buf = ff('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], 'buffer') as Buffer;
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length - (buf.length % 4)));
}
/** The shift (samples, −max…max) at which out[i + shift] best matches src[i] over [a, b), by normalised cross-correlation. */
function bestLag(src: Float32Array, out: Float32Array, a: number, b: number, max: number) {
  let best = 0, score = -Infinity;
  for (let s = -max; s <= max; s++) {
    let xy = 0, yy = 0;
    for (let i = a; i < b; i++) { const y = out[i + s] ?? 0; xy += src[i] * y; yy += y * y; }
    const c = xy / Math.sqrt(yy || 1);
    if (c > score) { score = c; best = s; }
  }
  return best;
}

for (const f of FORMATS) {
  test(`HEAVY A19 ${f.name}: exports to a 1080p H.264 MP4 with no helper, ceil(duration × fps) frames${f.ac3 ? '; R5: the AC-3 sound is exported (lag ≤ 1 frame, RMS ±5 % vs ffmpeg\'s decode of the source)' : ''} (written-spec oracle: plan A19 / master plan §1b l.64; ffprobe ground truth)`, async ({ page }) => {
    const file = f.file();
    test.skip(f.store && !haveFile(file), NO_STORE);
    const ms = Math.min(3000, probeMs(file)), hasAudio = streams(file).some(s => s.codec_type === 'audio');
    test.info().annotations.push({ type: 'source', description: file });
    // T14 sends HDR sources down its WASM path: ingest of S5b took about 113 s (T16a O7), so the ingest wait is 480 s (a harness wait, not a bound).
    const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: ms, sourceDuration: probeMs(file) }], { fps: FPS, size: SIZE }), { vid: file }, `T16 A19 ${f.name}`, 480_000);
    const { out: run, outside } = await offOrigin(page, () => runExport(page, id));
    const r = completed(run), expected = Math.ceil(ms / 1000 * FPS);
    test.info().annotations.push({ type: 'stats', description: JSON.stringify({ wallMs: run.wallMs, path: r.stats.path, decoders: r.stats.decoders, timing: r.stats.timing }) });
    expect(outside).toEqual([]);
    const v = streams(run.file!).find(s => s.codec_type === 'video');
    expect(v).toMatchObject({ codec_name: 'h264', width: SIZE.width, height: SIZE.height });
    expect(Number(v.nb_frames)).toBe(expected); expect(r.frames).toBe(expected);
    expect(videoFrames(run.file!)).toHaveLength(expected);
    // The picture is not black: a decoded frame from the middle of the export has some spread of luma.
    const mid = ff('ffmpeg', ['-v', 'error', '-i', run.file!, '-vf', `select=eq(n\\,${Math.floor(expected / 2)})`, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], 'buffer') as Buffer;
    // A loop, not Math.max(...mid): a spread of a 1080p frame (about 2.07 M bytes) overflows the stack. Starts as Math.min() / Math.max() do.
    let lo = Infinity, hi = -Infinity;
    for (const v of mid) { if (v < lo) lo = v; if (v > hi) hi = v; }
    expect(hi - lo).toBeGreaterThan(20);
    if (hasAudio) {
      if (await aacSupported(page)) { expect(r.audioCodec).toBe('aac'); expect(r.messages).not.toContain(OPUS_MESSAGE); }
      else expectOpus(run, FPS);
    }
    if (!f.ac3) return;
    // R5: 0.2 s to 2.8 s, clear of the encoder delay and the end padding. S5e's 440 Hz sine is periodic, so its lag is only
    // known modulo one period (109 samples) and is not gated; the sweep row has a single best lag, searched over ±3 frames
    // (1 s of signal) so a lag past 1 frame can be seen. The RMS gate holds for both.
    const src = decodeMono(file), out = decodePcm(run.file!), a = Math.round(0.2 * RATE), b = Math.round(2.8 * RATE), frame = RATE / FPS;
    const lag = f.lag ? bestLag(src, out.left, a, a + RATE, 3 * frame) : 0, want = rms(src, a, b);
    const got = { left: rms(out.left, a + lag, b + lag), right: rms(out.right, a + lag, b + lag) };
    test.info().annotations.push({ type: 'r5-pcm', description: JSON.stringify({ lagSamples: lag, sourceRms: want, ...got }) });
    if (f.lag) expect(Math.abs(lag)).toBeLessThanOrEqual(frame);
    for (const c of [got.left, got.right]) { expect(c / want).toBeGreaterThan(0.95); expect(c / want).toBeLessThan(1.05); }
  });
}
