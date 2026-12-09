// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (plan rows A1, A2, A4, A5, A6, A7, A9, A10 and the in-repo half of A11): the EX-P checks of findings part 3 §44.8 (F3 l.259)
// on our export of OT-6, fixtures/OT-6 export timeline 13.92s (C).json (418 frames, 1080 × 1920, 30 fps), built by
// parity/t16-ot6-export.ts ot6Document (the runner's own document; the clips are linked to the store's corpus files here).
// Oracles: "ffprobe ground truth" (the exported file read back by ffprobe / ffmpeg), "written-spec oracle" (F3 l.250–259, the
// fixture's published measuredChecks, Xapp reference compares and facts (C).md 5.2), "mix oracle" (T13's renderAudio of the same
// stored document, the reference pass the export must not change: lane C ruling Q3).
//   EX-P01  F3 l.250 / l.259: MP4 isom, H.264 High, yuv420p, tv range, BT.709 × 3, 30/1 CFR, 1080 × 1920; AAC-LC 48 kHz stereo at
//           192 kb/s ±2 %. Where this Chromium cannot encode AAC-LC (T16a open item O2) the Opus branch is asserted (expectOpus).
//   EX-P02  F3 l.259: 3 canvases × Original / 1080p / 720p / 480p on 0–3 s → W × H from the file and 90 frames (lane C ruling Q5:
//           real exports for all 12 exact cells, 1440p / 4K by rule only, tests/t16-dialog-rules.test.ts).
//   EX-P04  F3 l.256 / l.259: 418 frames in full; 150 for 3–8 s and 150 for 6–11 s; range frame k = full frame start + k. A range
//           encode and a full encode differ in key-frame placement, so they are not pixel-identical; EX-P04 is gated as frame alignment
//           (lane A ruling Q1; F3 l.256, l.259): range frame k against full frame start + k at SSIM >= MIN_SSIM on sampled k, and at the
//           hard cut (between full frames 298 and 299, fixture provenance) the 6–11 s range's frame 119 matches full 299, not 298. Lane A
//           ruling Q2: SSIM(full 298, full 299) < MIN_SSIM is asserted first as a precondition, and the row fails if it does not hold.
//   EX-P05  F3 l.259, T16 notes l.290 (golden-export.ts, D54 C-12): AAC 0 <= audio end − video end < 21.4 ms; any other codec
//           |audio − video| <= 1 frame; audio start − video start within 1 frame (ticket l.187).
//   EX-P06  F3 l.250 / l.259: key frames exactly at 0, 5, 10 s (frames 0, 150, 300), no B-frames.
//   EX-P07  F3 l.254 / l.259: at 1080p on 3–8 s, targets 5 / 10 / 20 Mb/s (lane C ruling Q4): the video stream's mean bit rate
//           (its packet bytes × 8 / its duration) <= 1.1 × target and non-decreasing in the target.
//   EX-P06 / EX-P07 on the software AVC path are a known open item (T16 notes l.94–102, D69 / D73): on a worst-case busy clip the
//           software encoder put a key frame every 17 frames and gave 18.8–26.4 Mb/s at 5 / 10 / 20 Mb/s. The rows are written as the
//           acceptance states them, not loosened; each run's annotation says what encoder was asked for and what this browser offers.
//   EX-P09  F3 l.259 (lane C ruling Q3): true peak <= −1.0 dBFS (+0.1 dB for AAC), absolute; integrated loudness within ±0.5 LU of the
//           mix oracle (ffmpeg ebur128 on both). Xapp-relative loudness is the runner's (parity/t16-ot6-export.ts), not this spec's.
//   EX-P10  F3 l.259 (lane C ruling Q6): two full exports with the same settings: equal decoded frames (ffmpeg framemd5) and equal
//           decoded PCM, and equal packet data_hash lists (video and audio). If only data_hash differs, the row says so: report it.
//   EX-P11  in-repo half (lane C ruling Q2: no file outside the repo is read; the Xapp comparison is the runner's, lane R runs it):
//           on our export, by RC 5.2's text-box method (the runner's own functions), caption 1's ink box against the box the fixture
//           publishes (measuredChecks: "x 243-832, y 1384-1448"), ±4 px per edge; each caption has a box on exactly its displayed
//           frames (89–145, 224–275) and "Heading" is present on exactly 0–149.
// Heavy (D43): every OT-6 row skips unless CUTFRAME_HEAVY=1 (W15's rule): 7 exports of OT-6 (2 full: beforeAll and EX-P10; 5 ranges of
// 150 frames: 2 in EX-P04, 3 in EX-P07)
// and a 418-frame decode. The EX-P02 cells are small (90 frames each) and are not heavy-gated. Fonts: Open Sans from the fixture store
// (parity/t16-store-fonts.ts, lane A ruling 24 Nov 01:56), never the network. Not run by the author (lane A LIGHTS HOLD).
// Everything that needs parity/t16-ot6-export, parity/golden-export or parity/ot6-fade (the OT-6 document and layout, stream facts,
// SSIM on decoded frames, the RC 5.2 boxes, loudness) runs in a tsx child, tests/ui/t16-expp-measure.ts, which prints measurements
// as JSON: Playwright's loader cannot import those modules (they reach parity/runner.ts → normalise.ts's JSON import; see
// parity/transition-metrics.ts:2–4, tests/ui/t11-export.spec.ts:8–10). This spec drives the browser and asserts.
import { test, expect, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { ffmpegAvailable, media, STORE } from '../media-fixtures';
import { routeStoreFonts, storeFonts } from '../../parity/t16-store-fonts';
import { skipTour } from './t02-support';
import { aacSupported, completed, decodePcm, expectOpus, ff, fixture, formatOf, hasStore, haveFile, imageDoc, NO_STORE, packets, runExport, setup, streams, videoFrames, type Run } from './t16a-support';
import { EXPORT_ONLY_METHOD, exportOnlySetup } from './t16-export-only-support';
import type { Box, Ot6Layout } from '../../parity/t16-ot6-export';
import { MIN_SSIM } from '../../parity/transition-metrics';
import { renderAudio } from '../../apps/web/src/audio/stage';
import { pcmSource } from '../t13-support';
import type { ProjectDocument } from '../../apps/web/src/store/model';

test.skip(!ffmpegAvailable(), 'ffmpeg reads the exported files back');
const FONTS = storeFonts(STORE);
const note = (type: string, description: string) => { test.info().annotations.push({ type, description }); console.log(`[${type}] ${description}`); };
const tmp = (ext: string) => { const dir = path.join(tmpdir(), 'cutframe-t16-expp'); mkdirSync(dir, { recursive: true }); return path.join(dir, `${randomUUID()}.${ext}`); };
const fr = (s: string) => { const [n, d] = s.split('/').map(Number); return n / d; };
const REPO = fileURLToPath(new URL('../..', import.meta.url));
const TSX = path.join(REPO, 'node_modules/tsx/dist/cli.mjs'), MEASURE = path.join(REPO, 'tests/ui/t16-expp-measure.ts');
/** One run of the tsx child (tests/ui/t16-expp-measure.ts, modes facts | av | ssim | boxes | loudness): its JSON, with the strings
 *  "Infinity" / "-Infinity" / "NaN" revived as numbers. A failing child fails the row with its stderr. */
function measure<T>(timeout: number, mode: string, ...args: string[]): T {
  const r = spawnSync(process.execPath, [TSX, MEASURE, mode, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, timeout, cwd: REPO });
  expect(r.status, `t16-expp-measure ${mode}: ${r.stderr || r.error}`).toBe(0);
  return JSON.parse(r.stdout, (_k, v) => v === 'Infinity' || v === '-Infinity' || v === 'NaN' ? Number(v) : v) as T;
}

// ---- EX-P02: the 12 exact cells, all exported here -----------------------------------------------------------------------------------
type Res = 'original' | '1080p' | '720p' | '480p';
/** F3 l.259, verbatim sizes per canvas. */
const CELLS: { canvas: string; size: { width: number; height: number }; want: Record<Res, [number, number]> }[] = [
  { canvas: '16:9', size: { width: 1920, height: 1080 }, want: { original: [1920, 1080], '1080p': [1920, 1080], '720p': [1280, 720], '480p': [854, 480] } },
  { canvas: '1:1', size: { width: 1080, height: 1080 }, want: { original: [1080, 1080], '1080p': [1920, 1920], '720p': [1280, 1280], '480p': [854, 854] } },
  { canvas: '9:16', size: { width: 1080, height: 1920 }, want: { original: [1080, 1920], '1080p': [1080, 1920], '720p': [720, 1280], '480p': [480, 854] } },
];

test.describe('EX-P02 resolution map on export', () => {
  test.setTimeout(600_000);
  test.beforeEach(async ({ page }) => { await skipTour(page); });
  for (const cell of CELLS) test(`EX-P02 ${cell.canvas} canvas ${cell.size.width} × ${cell.size.height}: Original / 1080p / 720p / 480p on 0–3 s give F3 l.259's W × H and 90 frames (ffprobe ground truth; written-spec oracle F3 l.259)`, async ({ page }) => {
    const { id } = await setup(page, imageDoc(4000, 30, cell.size), { img: media('pattern.png') }, `T16 EX-P02 ${cell.canvas}`);
    for (const res of Object.keys(cell.want) as Res[]) {
      const label = `${cell.canvas} ${res}`;
      const run = await runExport(page, id, { resolution: res, range: { startS: 0, endS: 3 } });
      expect.soft(run.status, `${label}: ${run.error?.code} ${run.error?.detail ?? run.error?.message ?? ''}`).toBe('completed');
      if (run.status !== 'completed') continue;
      const v = streams(run.file!).find(s => s.codec_type === 'video'), [w, h] = cell.want[res];
      note(`EX-P02 ${label}`, `file ${v?.width} × ${v?.height}, ${videoFrames(run.file!).length} frames; want ${w} × ${h}, 90`);
      expect.soft([v?.width, v?.height], `${label}: W × H from the file`).toEqual([w, h]);
      expect.soft(videoFrames(run.file!).length, `${label}: frames of 0–3 s at 30 fps`).toBe(90);
    }
  });
});

// ---- OT-6 -------------------------------------------------------------------------------------------------------------------------
const CORPUS = { 'v1-speech': fixture('corpus', 'tos-speech-45s.mp4'), 'v1-action': fixture('corpus', 'tos-action-30s.mp4'), 'v1-music': fixture('corpus', 'tos-credits-music-40s.mp4') };
/** The child's facts mode: the fixture (absolute, from the repo root), parity/t16-ot6-export.ts ot6Layout and ot6Document, and the
 *  runner's tolerances (BOX_TOLERANCE_PX, LOUDNESS_TOLERANCE_LU; golden-export.ts AAC_WINDOW_MS). */
type Facts = { fixture: string; layout: Ot6Layout; doc: ProjectDocument; BOX_TOLERANCE_PX: number; LOUDNESS_TOLERANCE_LU: number; AAC_WINDOW_MS: number };
/** Set in the OT-6 beforeAll (after the heavy / store / font skips), so the child runs only on a heavy run. */
let K: Facts, L: Ot6Layout, W: number, H: number, FPS: number, CAPTION1_BOX: Box;
/** The caption 1 glyph box the fixture publishes (measuredChecks, "x 243-832, y 1384-1448"), as an inclusive Box. */
function caption1Box(FX: any, file: string): Box {
  const c = FX.measuredChecks.checks.find((x: { text?: string }) => x.text?.startsWith('caption 1 rendered glyph box')), m = /x (\d+)-(\d+), y (\d+)-(\d+)/.exec(c?.expect ?? '');
  if (!m) throw Error(`${file}: no caption 1 glyph box in measuredChecks`);
  return { left: Number(m[1]), right: Number(m[2]), top: Number(m[3]), bottom: Number(m[4]) };
}
type Pair = { a: string; fa: number; b: string; fb: number };
/** SSIM (parity/transition-metrics.ts, on parity/t16-ot6-export.ts fileFrames' decode) of frame fa of file a against frame fb of file b. */
const ssims = (pairs: Pair[]) => measure<number[]>(600_000, 'ssim', String(W), String(H), JSON.stringify(pairs));
/** Logs every VideoEncoder.configure (what the export asked for; Chromium does not say which encoder it then used). */
const ENCODER_LOG = `(() => {
  if (typeof VideoEncoder === 'undefined') return;
  const proto = VideoEncoder.prototype, configure = proto.configure; window.__t16enc = [];
  proto.configure = function (c) { window.__t16enc.push({ codec: c.codec, width: c.width, height: c.height, bitrate: c.bitrate ?? null, hardwareAcceleration: c.hardwareAcceleration ?? null }); return configure.call(this, c); };
})();`;
/** One run's encoder annotation: the configs asked for since the last call, whether this browser offers a hardware or a software
 *  encoder for the last of them (isConfigSupported), and headless or not. The encoder actually used is not observable: inferred only. */
const encoderNote = (page: Page, label: string) => page.evaluate(async () => {
  const w = window as unknown as { __t16enc: { codec: string; width: number; height: number; bitrate: number | null; hardwareAcceleration: string | null }[] };
  const configs = w.__t16enc.splice(0), last = configs[configs.length - 1];
  const offers = async (hardwareAcceleration: 'prefer-hardware' | 'prefer-software') => !last ? null
    : (await VideoEncoder.isConfigSupported({ codec: last.codec, width: last.width, height: last.height, ...(last.bitrate ? { bitrate: last.bitrate } : {}), hardwareAcceleration })).supported === true;
  return { configs, hardwareOffered: await offers('prefer-hardware'), softwareOffered: await offers('prefer-software'), headless: /HeadlessChrome/.test(navigator.userAgent) };
}).then(e => {
  const asked = e.configs.map(c => c.hardwareAcceleration ?? 'no preference').join(', ') || 'no configure logged';
  const likely = e.hardwareOffered ? 'hardware offered for this config, so with no preference Chromium likely used it' : e.softwareOffered ? 'software (no hardware encoder offered for this config)' : 'unknown';
  note(`encoder ${label}`, `asked: ${asked}; ${likely} (inferred, not observed); ${e.headless ? 'headless' : 'headed'}; configs ${JSON.stringify(e.configs)}`);
  return e;
});
/** The decoded video as one MD5 per frame (ffmpeg framemd5): frame equality without holding 418 × 1080 × 1920 RGBA in memory. */
const frameMd5 = (file: string) => (ff('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-f', 'framemd5', '-']) as string).split('\n').filter(l => l && !l.startsWith('#')).map(l => l.split(',').pop()!.trim());
/** The video stream's mean bit rate in b/s: its packet bytes × 8 over its frames / fps. */
const videoBitrate = (file: string) => { const p = packets(file, 'v:0'); return p.reduce((s, x) => s + x.size, 0) * 8 / (p.length / FPS); };
const storedDoc = (page: Page, id: string): Promise<ProjectDocument> => page.evaluate(async id => {
  const s = '/src/store/database.ts', { projectStore } = await import(/* @vite-ignore */ s);
  return (await projectStore.read(id)).document;
}, id);
const range = (startS: number, endS: number) => ({ range: { startS, endS } });
const rangeOf = ([a, b]: [number, number]) => Array.from({ length: b - a + 1 }, (_, k) => a + k);

test.describe('OT-6 EX-P rows', { annotation: { type: 'method', description: EXPORT_ONLY_METHOD } }, () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(process.env.CUTFRAME_HEAVY !== '1', 'HEAVY: lane A heavy slot only (set CUTFRAME_HEAVY=1)');
  test.skip(!hasStore || !Object.values(CORPUS).every(haveFile), `${NO_STORE} (or its corpus clips tos-speech-45s / tos-action-30s / tos-credits-music-40s are missing)`);
  test.skip(FONTS.missing.length > 0, `Open Sans is served from the fixture store, never the network, and is missing: ${FONTS.missing.join(', ')}`);
  test.setTimeout(1_800_000);

  let page: Page, id: string, aac: boolean, full: Run;
  const served = { '400': 0, '700': 0 };
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(1_800_000);
    page = await browser.newPage();
    await skipTour(page);
    await page.addInitScript(ENCODER_LOG);
    await routeStoreFonts(page, FONTS.files, served);
    const sourceMs = Object.fromEntries(Object.entries({ speech: CORPUS['v1-speech'], action: CORPUS['v1-action'], music: CORPUS['v1-music'] }).map(([k, f]) => [k, Math.round(Number(formatOf(f).duration) * 1000)]));
    K = measure<Facts>(120_000, 'facts', JSON.stringify(sourceMs));
    const FX = JSON.parse(readFileSync(K.fixture, 'utf8'));
    L = K.layout; W = L.width; H = L.height; FPS = FX.project.fps; CAPTION1_BOX = caption1Box(FX, K.fixture);
    const exportOnly = await exportOnlySetup(page, K.doc, CORPUS, 'T16 EX-P OT-6'); id = exportOnly.id;
    aac = await aacSupported(page);
    full = await runExport(page, id); completed(full);
    await encoderNote(page, 'full export 1');
    await exportOnly.finish(test.info());
  });
  test.afterAll(async () => { await page?.close(); });

  test('OT-6 fixture timing: the displayed frames are RC 5.2\'s (Heading 0–149, caption 1 89–145, caption 2 224–275) and 418 frames (written-spec oracle)', () => {
    expect(L.frames).toBe(418);
    expect(L.heading.shown).toEqual([0, 149]);
    expect(L.captions.map(c => c.shown)).toEqual([[89, 145], [224, 275]]);
  });

  test('EX-P01 stream format of the full OT-6 export: MP4 isom, H.264 High yuv420p tv BT.709 × 3, 30/1 CFR, 1080 × 1920; AAC-LC 48 kHz stereo 192 kb/s ±2 % (ffprobe ground truth; F3 l.250 / l.259)', () => {
    const all = streams(full.file!), v = all.find(s => s.codec_type === 'video'), f = formatOf(full.file!);
    note('EX-P01 facts', `format ${f.format_name}, brand ${f.tags?.major_brand}; video ${v.codec_name} ${v.profile} level ${v.level} (RC 5.3: 4.1, not gated), ${v.width} × ${v.height}`);
    expect.soft(f.format_name).toContain('mp4');
    expect.soft(f.tags?.major_brand, 'container brand').toBe('isom');
    expect.soft(v).toMatchObject({ codec_name: 'h264', profile: 'High', pix_fmt: 'yuv420p', color_range: 'tv', color_space: 'bt709', color_primaries: 'bt709', color_transfer: 'bt709', width: W, height: H, has_b_frames: 0 });
    expect.soft(fr(v.r_frame_rate), 'r_frame_rate').toBe(FPS); expect.soft(fr(v.avg_frame_rate), 'avg_frame_rate (CFR)').toBe(FPS);
    expect.soft(all.map(s => s.codec_type).sort()).toEqual(['audio', 'video']);
    if (!aac) { expectOpus(full, FPS); return; }
    const a = all.find(s => s.codec_type === 'audio');
    note('EX-P01 audio', `${a.codec_name} ${a.profile} ${a.sample_rate} Hz ${a.channels} ch ${a.bit_rate} b/s`);
    expect.soft(a).toMatchObject({ codec_name: 'aac', profile: 'LC', sample_rate: '48000', channels: 2 });
    expect.soft(Math.abs(Number(a.bit_rate) / 192_000 - 1), 'audio bit rate within ±2 % of 192 kb/s').toBeLessThanOrEqual(0.02);
  });

  test('EX-P04 frame counts: 418 in full, 150 for 3–8 s and 6–11 s; range frame k aligns with full frame start + k (SSIM on sampled k; the hard cut 298 | 299 falls on range 6–11 frames 118 | 119) (ffprobe / ffmpeg ground truth; F3 l.256 / l.259)', async () => {
    // Lane A ruling Q2: the hard-cut check means something only if full 298 | 299 is a cut on our export. Hard expect: fails, never skips.
    const [cut] = ssims([{ a: full.file!, fa: 298, b: full.file!, fb: 299 }]);
    note('EX-P04 precondition', `full 298 vs full 299: SSIM ${cut.toFixed(4)} (must be < ${MIN_SSIM})`);
    expect(cut, 'precondition (lane A Q2): full 298 | 299 is a hard cut').toBeLessThan(MIN_SSIM);
    expect.soft(completed(full).frames).toBe(418);
    expect.soft(videoFrames(full.file!).length, 'full export frames (ffprobe)').toBe(418);
    for (const [s, e, first] of [[3, 8, 90], [6, 11, 180]] as const) {
      const run = await runExport(page, id, range(s, e)), r = completed(run);
      await encoderNote(page, `range ${s}–${e} s`);
      expect.soft(r.frames, `${s}–${e} s: result frames`).toBe(150);
      expect.soft(videoFrames(run.file!).length, `${s}–${e} s: file frames (ffprobe)`).toBe(150);
      const ks = [0, 1, 75, 148, 149], qs = ssims(ks.map(k => ({ a: run.file!, fa: k, b: full.file!, fb: first + k })));
      ks.forEach((k, n) => {
        const q = qs[n];
        note(`EX-P04 ${s}–${e} s`, `range frame ${k} vs full frame ${first + k}: SSIM ${q.toFixed(4)}`);
        expect.soft(q, `${s}–${e} s: range frame ${k} vs full frame ${first + k} (SSIM)`).toBeGreaterThanOrEqual(MIN_SSIM);
      });
      if (first === 180) {
        // The hard cut lies between full frames 298 and 299 (fixture provenance): range frame 119 is 299, not 298 (an off-by-one fails here).
        const [same, before, last] = ssims([{ a: run.file!, fa: 119, b: full.file!, fb: 299 }, { a: run.file!, fa: 119, b: full.file!, fb: 298 }, { a: run.file!, fa: 118, b: full.file!, fb: 298 }]);
        note('EX-P04 hard cut', `range 118 vs full 298 ${last.toFixed(4)}; range 119 vs full 299 ${same.toFixed(4)}, vs full 298 ${before.toFixed(4)}`);
        expect.soft(last, 'range frame 118 vs full 298').toBeGreaterThanOrEqual(MIN_SSIM);
        expect.soft(same, 'range frame 119 vs full 299').toBeGreaterThanOrEqual(MIN_SSIM);
        expect.soft(before, 'range frame 119 vs full 298 (across the cut)').toBeLessThan(MIN_SSIM);
      }
    }
  });

  test('EX-P05 A/V offset of the full OT-6 export: AAC 0 <= audio end − video end < 21.4 ms (else |·| <= 1 frame); start offset within 1 frame (ffprobe ground truth; F3 l.259, T16 notes l.290)', () => {
    const { offsets: o, audioCodec } = measure<{ offsets: { audioMinusVideoMs: number; startOffsetMs: number } | null; audioCodec: string | null }>(120_000, 'av', full.file!);
    expect(o, 'start_time and duration of both streams').not.toBeNull();
    // The window follows the written file's audio codec (golden-export.ts avDiffs, T16 notes l.290), not what the browser offers.
    const fileAac = audioCodec === 'aac';
    note('EX-P05', `audio − video ${o!.audioMinusVideoMs} ms (RC 5.3 Xapp: 18.667), start offset ${o!.startOffsetMs} ms, file audio ${audioCodec}`);
    if (fileAac) { expect.soft(o!.audioMinusVideoMs).toBeGreaterThanOrEqual(0); expect.soft(o!.audioMinusVideoMs).toBeLessThan(K.AAC_WINDOW_MS); }
    else expect.soft(Math.abs(o!.audioMinusVideoMs)).toBeLessThanOrEqual(1000 / FPS);
    expect.soft(Math.abs(o!.startOffsetMs), 'audio start − video start (ms)').toBeLessThanOrEqual(1000 / FPS);
  });

  test('EX-P06 key frames of the full OT-6 export at exactly 0, 5, 10 s (frames 0, 150, 300), no B-frames (ffprobe ground truth; F3 l.250 / l.259; software path: known open item OQ23 / D69)', () => {
    const vf = videoFrames(full.file!), keys = vf.flatMap((f, n) => f.key_frame ? [n] : []);
    note('EX-P06', `key frames at ${keys.join(', ')}; B-frames ${vf.filter(f => f.pict_type === 'B').length}`);
    if (keys.join() !== '0,150,300') note('known open item', 'EX-P06 on the software AVC path (T16 notes l.94–102, D69 / D73): reported, not fixed here; see the encoder annotation');
    expect.soft(keys, 'key frame numbers').toEqual([0, 150, 300]);
    expect.soft(vf.some(f => f.pict_type === 'B'), 'B-frames').toBe(false);
    expect.soft(streams(full.file!).find(s => s.codec_type === 'video')?.has_b_frames).toBe(0);
  });

  test('EX-P07 at 1080p on 3–8 s, targets 5 / 10 / 20 Mb/s: the video mean bit rate <= 1.1 × target and non-decreasing in the target (ffprobe ground truth; F3 l.254 / l.259; software path: known open item OQ23 / D69)', async () => {
    const got: number[] = [];
    for (const target of [5_000_000, 10_000_000, 20_000_000]) {
      const run = await runExport(page, id, { resolution: '1080p', bitrate: target, ...range(3, 8) });
      completed(run);
      const e = await encoderNote(page, `EX-P07 ${target / 1e6} Mb/s`), b = videoBitrate(run.file!);
      got.push(b);
      note(`EX-P07 ${target / 1e6} Mb/s`, `video ${(b / 1e6).toFixed(3)} Mb/s (ffprobe stream bit_rate ${streams(run.file!).find(s => s.codec_type === 'video')?.bit_rate}); ${e.hardwareOffered ? 'hardware offered' : 'software'}`);
      if (b > 1.1 * target) note('known open item', `EX-P07 at ${target / 1e6} Mb/s over 1.1 × target on this encoder (T16 notes l.94–102, D69 / D73: 18.8–26.4 Mb/s at 5 / 10 / 20 on the software path, busy content): reported, not fixed here`);
      expect.soft(b, `${target / 1e6} Mb/s: video mean bit rate <= 1.1 × target`).toBeLessThanOrEqual(1.1 * target);
    }
    for (let i = 1; i < got.length; i++) expect.soft(got[i], `monotone: ${[5, 10, 20][i]} Mb/s >= ${[5, 10, 20][i - 1]} Mb/s`).toBeGreaterThanOrEqual(got[i - 1]);
  });

  test('EX-P09 loudness of the full OT-6 export: true peak <= −1.0 dBFS (+0.1 dB for AAC); integrated within ±0.5 LU of T13\'s mix of the same document (ffmpeg ebur128; mix oracle = renderAudio; F3 l.259, lane C ruling Q3)', async () => {
    const doc = await storedDoc(page, id), pcm: Record<string, Float32Array[]> = {};
    for (const [clip, file] of Object.entries(CORPUS)) { const { left, right } = decodePcm(file); pcm[clip] = [left, right]; }
    const mix = (await renderAudio({ doc, fromMs: 0, toMs: doc.duration, source: pcmSource(pcm) })).channels;
    const n = mix[0].length, raw = new Float32Array(2 * n);
    for (let i = 0; i < n; i++) { raw[2 * i] = mix[0][i]; raw[2 * i + 1] = mix[1][i]; }
    const rawFile = tmp('f32'), wav = tmp('wav');
    writeFileSync(rawFile, Buffer.from(raw.buffer));
    ff('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', '48000', '-ac', '2', '-i', rawFile, '-c:a', 'pcm_f32le', wav]);
    const [ours, ref] = measure<{ integratedLufs: number; truePeakDbfs: number }[]>(300_000, 'loudness', full.file!, wav), cap = -1.0 + (aac ? 0.1 : 0);
    note('EX-P09', `ours ${ours.integratedLufs} LUFS, true peak ${ours.truePeakDbfs} dBFS; mix ${ref.integratedLufs} LUFS, true peak ${ref.truePeakDbfs} dBFS; Xapp (F3 l.250) −18.7 LUFS, −1.0 dBFS`);
    expect.soft(ours.truePeakDbfs, `true peak <= ${cap} dBFS`).toBeLessThanOrEqual(cap);
    expect.soft(Math.abs(ours.integratedLufs - ref.integratedLufs), `|integrated ours − mix| <= ${K.LOUDNESS_TOLERANCE_LU} LU`).toBeLessThanOrEqual(K.LOUDNESS_TOLERANCE_LU);
  });

  test('EX-P10 two full OT-6 exports with the same settings: equal decoded frames (framemd5) and decoded PCM, and equal packet data_hash lists (ffmpeg / ffprobe ground truth; F3 l.259, lane C ruling Q6)', async () => {
    // The second export runs here, not in beforeAll: if it fails, only this row fails.
    const again = await runExport(page, id); completed(again);
    await encoderNote(page, 'full export 2');
    const fa = frameMd5(full.file!), fb = frameMd5(again.file!);
    const framesDiffer = fa.length !== fb.length ? -1 : fa.filter((h, k) => h !== fb[k]).length;
    const pa = decodePcm(full.file!), pb = decodePcm(again.file!);
    let pcmDiffer = pa.left.length === pb.left.length ? 0 : -1;
    if (pcmDiffer === 0) for (let i = 0; i < pa.left.length; i++) if (pa.left[i] !== pb.left[i] || pa.right[i] !== pb.right[i]) pcmDiffer++;
    const hashes = (f: string, sel: string) => packets(f, sel).map(p => p.data_hash);
    const vHash = hashes(full.file!, 'v:0').join() === hashes(again.file!, 'v:0').join(), aHash = hashes(full.file!, 'a:0').join() === hashes(again.file!, 'a:0').join();
    note('EX-P10', `frames ${fa.length} / ${fb.length}, differing ${framesDiffer}; PCM samples ${pa.left.length} / ${pb.left.length}, differing ${pcmDiffer}; data_hash equal: video ${vHash}, audio ${aHash}`);
    if (framesDiffer === 0 && pcmDiffer === 0 && !(vHash && aHash)) note('report to lane C', 'data_hash differs while the decoded frames and PCM are equal (lane C ruling Q6)');
    expect.soft(framesDiffer, 'decoded frames differing (−1: different counts)').toBe(0);
    expect.soft(pcmDiffer, 'decoded PCM samples differing (−1: different lengths)').toBe(0);
    expect.soft(vHash, 'video packet data_hash lists equal').toBe(true);
    expect.soft(aHash, 'audio packet data_hash lists equal').toBe(true);
  });

  test('EX-P11 in-repo: caption 1\'s ink box on its displayed frames is within ±4 px of the fixture\'s published glyph box; captions on exactly 89–145 / 224–275 and Heading on exactly 0–149 (RC 5.2 text-box method on our export; written-spec oracle: fixture measuredChecks)', () => {
    // The child runs parity/t16-ot6-export.ts captionInkBox / nearWhite / headingMask / boxOffset on every frame (CHUNK_FRAMES per decode). Presence comes from compareFrames' joined check (tests/ui/t16-expp-presence.ts).
    const m = measure<{ captions: { id: string; boxes: (Box | null)[]; offsets: (number | null)[]; presenceWrong: number[] }[]; heading: { box: Box | null; present: boolean[]; pixels: number } }>(1_200_000, 'boxes', full.file!, JSON.stringify(CAPTION1_BOX));
    const caps = L.captions.map(c => m.captions.find(x => x.id === c.id)!.boxes);
    for (const c of L.captions)
      expect.soft(m.captions.find(x => x.id === c.id)!.presenceWrong, `${c.id}: frames whose box presence differs from its displayed frames ${c.shown.join('–')}`).toEqual([]);
    const c1 = L.captions.findIndex(c => c.id === 'c1-caption-1'), c1Offsets = m.captions.find(x => x.id === 'c1-caption-1')!.offsets;
    const offsets = rangeOf(L.captions[c1].shown).map(f => c1Offsets[f] ?? Infinity);
    note('EX-P11 caption 1 box', 'lane R: fixture box = white fill, no stroke; a comparison of two derived boxes, not a proof (24 Nov)');
    note('EX-P11 caption 1', `fixture box ${JSON.stringify(CAPTION1_BOX)}; ours on frame ${L.captions[c1].shown[0]} ${JSON.stringify(caps[c1][L.captions[c1].shown[0]])}; max offset ${Math.max(...offsets)} px`);
    note('EX-P11 caption presence', 'D143 (gate change granted by Author, 27 Nov 20:12, item 1): D135\'s joined check, as D138 did for #8, on compareFrames\' self-compare of our export; EX-P11 reads its caption-frames failures only. Written limit (parity/t16-ot6-export.ts l.17–21): on a frame outside caption k\'s window where caption j shows, k is present if either (i) its count is >= 50 px once j\'s steady pixels (inked on every frame of j\'s window, same side) are left out, or (ii) fewer than 50 of k\'s own steady pixels (from k\'s window, same side) are unlit (D131, D135). Not caught by either: a stale caption that is moved, re-wrapped or faded through the whole window, or one whose own steady pixels are under 50 px (rule (ii) is then off). D135\'s blind spot is carried into EX-P11.');
    expect.soft(Math.max(...offsets), `caption 1: largest edge offset to the fixture box over its displayed frames (gate ${K.BOX_TOLERANCE_PX} px)`).toBeLessThanOrEqual(K.BOX_TOLERANCE_PX);
    const h = m.heading, shownH = new Set(rangeOf(L.heading.shown));
    note('EX-P11 Heading', `mask ${h.pixels} px, box ${JSON.stringify(h.box)}`);
    expect.soft(h.box, 'Heading time mask is not empty').not.toBeNull();
    expect.soft(h.present.flatMap((p, f) => p !== shownH.has(f) ? [f] : []), 'Heading: frames whose presence differs from 0–149').toEqual([]);
    note('fonts', `Open Sans served from the store: 400 × ${served['400']}, 700 × ${served['700']}`);
    expect.soft(served['400'], 'the captions\' Open Sans Regular came from the store').toBeGreaterThan(0);
  });
});
