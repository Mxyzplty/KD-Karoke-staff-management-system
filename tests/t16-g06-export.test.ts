// SPDX-License-Identifier: AGPL-3.0-only
// T16 W13: the G-06 export comparison (parity/g06-export.ts, `parity --g06-export …`; RC 5.6, plan row R19). Six parts:
//   (1) ourFrame: N = round(t x 30 / 1000), the printed-frame override M = N - (natural - printed), notes and refusals;
//   (2) notScored and loadNotScored: parity/g06-not-scored.json, the one list (D29); (3) assetOrder: the scenario's assets as agent ids in store order;
//   (4) readReference: frames.json version 2 and the 16-bit PNGs, checked before any export;
//   (5) scoreExport with a FAKE exporter (no browser): a small MP4 per range whose frame M is the reference frame of its sample,
//       so a correct match scores SSIM ~ 1 and an M shifted by one frame drops under the gate;
//   (6) the CLI refusals (stderr text; the arguments are checked before any file is read).
// Synthetic only: replayDocument runs on a fake MG adapter, and vite and the browser are stubbed for the default exporter's row
// (N5). This proves the runner is self-consistent, NOT Xapp parity.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { assetOrder, frameSpan, loadNotScored, NOT_SCORED_FILE, notScored, ourFrame, readReference, readStoredResults, replayDocument, resultMismatches, runG06Export, scoreExport, ssimTable, toFrame, type Exporter, type G06Row } from '../parity/g06-export';
import { clusters, decodeFrames, rangeOf } from '../parity/g08-export';
import { exportPlan, rangeFrameSpan } from '../apps/web/src/render/model';
import { encodePng16, frameFileName, sha256 } from '../parity/frames';
import type { Scenario } from '../parity/runner';
import type { Json } from '../parity/normalise';
import type { ProjectDocument } from '../apps/web/src/store/model';

// ---- N5: vite and the browser, stubbed for the default exporter (g08-export.ts exportRanges imports both lazily). The page records
// the range of each export call and fails it, so no frame is decoded.
const browser = vi.hoisted(() => ({ ranges: [] as unknown[] }));
vi.mock('vite', () => ({ createServer: async () => ({ listen: async () => {}, resolvedUrls: { local: ['http://127.0.0.1:9/'] }, close: async () => {} }) }));
vi.mock('@playwright/test', () => ({ chromium: { launch: async () => ({ close: async () => {}, newPage: async () => ({
  route: async () => {}, goto: async () => {}, on: () => {}, waitForTimeout: async () => {},
  evaluate: async (code: string) => {
    const exported = /\)\((\{"id":.*\})\)$/s.exec(code);
    if (exported) { browser.ranges.push(JSON.parse(exported[1]).range); return { error: 'stubbed browser' }; }
    if (/\)\(\{"doc":/.test(code)) return 'stub-project';
    return code.includes('.library()') ? [] : true;
  } }) }) } }));

const T = 300_000, W = 32, H = 32;
const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
const run = promisify(execFile);
const ffmpeg = (args: string[]) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw Error(`ffmpeg: ${r.stderr}`); };
/** An n-frame 32 x 32 MP4 whose frame k has grey level 60 (k + first) mod 256: every frame differs globally from its neighbours. */
const makeMp4 = (file: string, n: number, first = 0) => ffmpeg(['-f', 'lavfi', '-i', `nullsrc=s=${W}x${H}:r=30`, '-frames:v', String(n), '-vf', `geq=lum='mod(60*(N+${first}),256)':cb=128:cr=128,format=yuv420p`,
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', file]);

// ---- A small timeline document: 30 fps, motion graphics on tracks t1 / t2.
type Mg = { id: string; track?: string; from?: number; to?: number };
const mg = ({ id, track = 't1', from = 0, to = 60000 }: Mg) => ({ id, trackId: track, type: 'motionGraphic', display: { from, to }, details: { code: 'x' } });
const docOf = (items: Mg[], o: { duration?: number } = {}) => ({ fps: 30, duration: o.duration ?? 60000, size: { width: W, height: H },
  tracks: [{ id: 't1', kind: 'video' }, { id: 't2', kind: 'video' }], layerOrder: [{ type: 'track', id: 't1' }, { type: 'track', id: 't2' }], groups: {}, items: items.map(mg) }) as unknown as ProjectDocument;

describe('(1) ourFrame: Xapp\'s frame N = round(t x 30 / 1000), ours M = N - (natural - printed)', () => {
  it('N rounds the sample time, non-frame times included: 15167 -> 455, 34967 -> 1049, 0 -> 0, 500 -> 15', () => {
    const doc = docOf([{ id: 'A' }]);
    for (const [t, N] of [[15167, 455], [34967, 1049], [0, 0], [500, 15], [16, 0], [17, 1], [51067, 1532]] as const)
      expect(ourFrame(doc, t), `${t} ms`).toStrictEqual({ N, M: N, shift: 0, items: [] });
  });
  it('no override table: M = N, shift 0, no items, no note', () => {
    const r = ourFrame(docOf([{ id: 'A' }]), 15167, {});
    expect(r).toStrictEqual({ N: 455, M: 455, shift: 0, items: [] });
    expect(ourFrame(docOf([{ id: 'A' }]), 15167)).toStrictEqual(r);
  });
  it('an override for another time is no override', () => {
    expect(ourFrame(docOf([{ id: 'A' }]), 15167, { A: { 15500: 3 } })).toStrictEqual({ N: 455, M: 455, shift: 0, items: [] });
  });
  it('printed p below the natural frame: M = N - (natural - p); here natural = N (clip starts at 0): 455 -> 450, 1049 -> 1044', () => {
    expect(ourFrame(docOf([{ id: 'A' }]), 15167, { A: { 15167: 450 } })).toStrictEqual({ N: 455, M: 450, shift: 5, items: ['A'] });
    expect(ourFrame(docOf([{ id: 'A' }]), 34967, { A: { 34967: 1044 } })).toStrictEqual({ N: 1049, M: 1044, shift: 5, items: ['A'] });
  });
  it('printed p above the natural frame shifts the other way: M = N + 5', () => {
    expect(ourFrame(docOf([{ id: 'A' }]), 15167, { A: { 15167: 460 } })).toStrictEqual({ N: 455, M: 460, shift: -5, items: ['A'] });
  });
  it('the natural frame is read from the frame plan at frameTime(N): a clip that starts at 1000 ms has natural 425 at N = 455', () => {
    const doc = docOf([{ id: 'B', from: 1000 }]);
    expect(ourFrame(doc, 15167, { B: { 15167: 425 } })).toStrictEqual({ N: 455, M: 455, shift: 0, items: ['B'] });
    expect(ourFrame(doc, 15167, { B: { 15167: 420 } })).toStrictEqual({ N: 455, M: 450, shift: 5, items: ['B'] });
  });
  it('the override owner is not drawn at N: M = N, shift 0, the owner is listed and a note says so', () => {
    const doc = docOf([{ id: 'A' }, { id: 'C', track: 't2', from: 0, to: 1000 }]);
    expect(ourFrame(doc, 15167, { C: { 15167: 3 } })).toStrictEqual({ N: 455, M: 455, shift: 0, items: ['C'], note: 'override item(s) C not drawn at frame 455; M = N' });
    expect(ourFrame(docOf([{ id: 'A' }]), 15167, { Z: { 15167: 3 } })).toMatchObject({ M: 455, items: ['Z'], note: 'override item(s) Z not drawn at frame 455; M = N' });
  });
  it('an owner that is drawn at N and one that is not: the drawn one gives the shift, no note', () => {
    const doc = docOf([{ id: 'A' }, { id: 'C', track: 't2', from: 0, to: 1000 }]);
    expect(ourFrame(doc, 15167, { A: { 15167: 450 }, C: { 15167: 3 } })).toStrictEqual({ N: 455, M: 450, shift: 5, items: ['A', 'C'] });
  });
  it('two drawn graphics with the same shift share one export frame; items are listed sorted', () => {
    const doc = docOf([{ id: 'B', track: 't2', from: 1000 }, { id: 'A' }]);
    expect(ourFrame(doc, 15167, { B: { 15167: 420 }, A: { 15167: 450 } })).toStrictEqual({ N: 455, M: 450, shift: 5, items: ['A', 'B'] });
  });
  it('two drawn graphics with different shifts are refused with the time, the frame and both shifts named', () => {
    const doc = docOf([{ id: 'A' }, { id: 'B', track: 't2', from: 1000 }]);
    expect(() => ourFrame(doc, 15167, { A: { 15167: 450 }, B: { 15167: 400 } })).toThrow(/^Sample 15167 ms: the graphics drawn at frame 455 need different frame shifts \(.*\); one export frame cannot match them all$/);
    expect(() => ourFrame(doc, 15167, { A: { 15167: 450 }, B: { 15167: 400 } })).toThrow(/A: 5/);
    expect(() => ourFrame(doc, 15167, { A: { 15167: 450 }, B: { 15167: 400 } })).toThrow(/B: 25/);
  });
});

describe('(2) notScored: the not-scored list is an array of the scenario\'s sample times, none twice', () => {
  const times = [0, 500, 1000];
  it('an array of sample times is accepted (also empty) and returned as a set', () => {
    expect([...notScored([500, 0], times)].sort()).toStrictEqual([0, 500]);
    expect(notScored([], times).size).toBe(0);
  });
  it('a non-array, a non-number and a non-finite entry are refused', () => {
    const message = 'The not-scored list must be an array of sample times in ms';
    for (const bad of [undefined, null, 500, '500', { 500: true }, ['500'], [500, null], [Number.NaN], [Infinity]]) expect(() => notScored(bad, times), JSON.stringify(bad)).toThrow(new Error(message));
  });
  it('an unknown time is refused with the times named', () => {
    expect(() => notScored([501], times)).toThrow(new Error('The not-scored list names 501 ms, which are not sample times of the scenario'));
    expect(() => notScored([500, 7, 9], times)).toThrow(new Error('The not-scored list names 7, 9 ms, which are not sample times of the scenario'));
  });
  it('a duplicate is refused, each time named once', () => {
    expect(() => notScored([500, 500], times)).toThrow(new Error('The not-scored list names 500 ms more than once'));
    expect(() => notScored([0, 500, 0, 500, 500], times)).toThrow(new Error('The not-scored list names 0, 500 ms more than once'));
  });
});

// ---- (2b) parity/g06-not-scored.json: RC 5.6 §2's table, the only list the runner reads (lane R had passed 35 by hand, not 37).
describe('(2b) loadNotScored: the 37 frames of RC 5.6 §2 with D29, cross-checked against the reference\'s sample times', () => {
  // RC 5.6 §2 (master 20b7dce): the black 04 (30–39), 05 (40–49) and 14 (140–149), and 7 more by index and time.
  const RC = new Map<number, number>([
    ...[15000, 15167, 15334, 15500, 15667, 16000, 16500, 17000, 18000, 19967].map((t, k) => [30 + k, t] as [number, number]),
    ...[20000, 20334, 20834, 21334, 21834, 22334, 22834, 23334, 24000, 24967].map((t, k) => [40 + k, t] as [number, number]),
    ...[71000, 71500, 72000, 72500, 73000, 73500, 74000, 74500, 75000, 75967].map((t, k) => [140 + k, t] as [number, number]),
    [57, 27000], [66, 32500], [67, 33000], [68, 34000], [69, 34967], [101, 51067], [105, 53900]]);
  // 180 sample times holding RC's at their indices (the reference itself is private); the others are distinct and unused.
  const samples = Array.from({ length: 180 }, (_, i) => RC.get(i) ?? 100_000 + i);
  type Entry = { index: number; timeMs: number; snippet: string; reason: string };
  it('the file holds 37 entries, 66 and 67 (D29) among them, each index / time pair as RC 5.6 gives it, none twice; 180 − 37 = 143 scored', async () => {
    const file = JSON.parse(await readFile(NOT_SCORED_FILE, 'utf8')) as { source: string; entries: Entry[] };
    expect(file.entries).toHaveLength(37);
    expect(file.entries.filter(e => e.reason === 'D29').map(e => e.index)).toStrictEqual([66, 67]);
    expect(new Map(file.entries.map(e => [e.index, e.timeMs]))).toStrictEqual(RC);
    expect(new Set(file.entries.map(e => e.timeMs)).size).toBe(37);
    expect(file.source).toMatch(/RC 5\.6 §2/);
    const { times, skippedIndexCheck } = await loadNotScored(samples);
    expect(times).toHaveLength(37);
    expect(skippedIndexCheck).toBe(false);
    expect(samples.length - times.length).toBe(143);                            // RC 5.6: "37 are left out and 143 are scored"
  });
  it('an entry whose index does not give its time in the reference is refused', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'g06-ns-')), file = path.join(dir, 'ns.json');
    try {
      await writeFile(file, JSON.stringify({ entries: [{ index: 66, timeMs: 32500 }, { index: 67, timeMs: 33001 }] }));
      await expect(loadNotScored(samples, file)).rejects.toThrow(/1 entries whose index does not give their timeMs .*"index":67,"timeMs":33001/);
      await writeFile(file, JSON.stringify({ entries: [{ index: 66, timeMs: 32500 }] }));
      expect(await loadNotScored(samples, file)).toStrictEqual({ times: [32500], skippedIndexCheck: false });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('a partial reference (not 180 samples) takes the listed times it has, by exact time, and skips the index check (N4)', async () => {
    const part = [32000, 32500, 33000, 33500, 34000];                     // 07's part: 32500 / 33000 (D29), 34000 (Q7) are listed
    expect(await loadNotScored(part)).toStrictEqual({ times: [32500, 33000, 34000], skippedIndexCheck: true });
    expect(await loadNotScored([1, 2, 3])).toStrictEqual({ times: [], skippedIndexCheck: true });
    expect((await loadNotScored(samples)).skippedIndexCheck).toBe(false);       // the 180-sample reference keeps the full check
  });
  it('every load failure names the file: missing, bad JSON, wrong shape, a time twice (N6)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'g06-ns-')), file = path.join(dir, 'ns.json'), esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
      await expect(loadNotScored(samples, file)).rejects.toThrow(new Error(`No not-scored list at ${file}`));
      await writeFile(file, '{ entries: ');
      await expect(loadNotScored(samples, file)).rejects.toThrow(new RegExp(`^${esc(file)} is not valid JSON \\(`));
      for (const body of ['null', '[]', '{}', '{"entries":[{"index":66}]}', '{"entries":[{"index":66,"timeMs":"32500"}]}', '{"entries":[null]}']) {
        await writeFile(file, body);
        await expect(loadNotScored(samples, file), body).rejects.toThrow(new Error(`${file}: not { entries: [{ index, timeMs, … }, …] }`));
      }
      await writeFile(file, JSON.stringify({ entries: [{ index: 66, timeMs: 32500 }, { index: 66, timeMs: 32500 }] }));
      await expect(loadNotScored(samples, file)).rejects.toThrow(new Error(`${file}: The not-scored list names 32500 ms more than once`));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('runG06Export refuses a hand-passed list (cli.ts still passes --not-scored)', async () => {
    await expect(runG06Export('nowhere.json', 'nowhere', { notScoredFile: 'times.json' })).rejects.toThrow(new Error('--not-scored is retired; the list comes from parity/g06-not-scored.json'));
  });
});

describe('(3) assetOrder: project.assets as agent ids <type>_<n>, in the order the project store gives them', () => {
  const url = (mime: string, text = 'x') => `data:${mime};base64,${Buffer.from(text).toString('base64')}`;
  it('sorts per type by n (image before video), keeps mime and decoded bytes', () => {
    const rows = assetOrder({ video_2: url('video/mp4', 'v2'), image_1: url('image/png', 'i1'), video_1: url('video/mp4', 'v1'), audio_1: url('audio/mpeg', 'a1') });
    expect(rows.map(r => r.id)).toStrictEqual(['audio_1', 'image_1', 'video_1', 'video_2']);
    expect(rows.map(r => r.mime)).toStrictEqual(['audio/mpeg', 'image/png', 'video/mp4', 'video/mp4']);
    expect(rows.map(r => r.bytes.toString())).toStrictEqual(['a1', 'i1', 'v1', 'v2']);
  });
  it('numeric, not alphabetic: video_10 sorts after video_9', () => {
    const assets = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`video_${10 - i}`, url('video/mp4')]));
    expect(assetOrder(assets).map(r => r.id)).toStrictEqual(Array.from({ length: 10 }, (_, i) => `video_${i + 1}`));
  });
  it('no assets: nothing', () => { expect(assetOrder({})).toStrictEqual([]); });
  it('an id that is not <video|image|audio>_<n> is refused by name', () => {
    for (const bad of ['clip_1', 'video_x', 'video1', 'Video_1', 'video_1a'])
      expect(() => assetOrder({ [bad]: url('video/mp4') }), bad).toThrow(new Error(`project.assets ${bad}: not an agent id <video|image|audio>_<n>, so the project store cannot give it back`));
  });
  it('a URL that is not a base64 data URL, and a mime that is not listed, are refused', () => {
    const list = 'video/mp4, image/png, image/jpeg, audio/mpeg, audio/wav';
    expect(() => assetOrder({ video_1: 'https://example.com/a.mp4' })).toThrow(new Error(`project.assets video_1: not a base64 data URL of ${list}`));
    expect(() => assetOrder({ video_1: 'data:video/mp4,AAAA' })).toThrow(new Error(`project.assets video_1: not a base64 data URL of ${list}`));
    expect(() => assetOrder({ image_1: url('image/gif') })).toThrow(new Error(`project.assets image_1: not a base64 data URL of ${list}`));
  });
  it('a mime of another type than the id is refused', () => {
    expect(() => assetOrder({ image_1: url('video/mp4') })).toThrow(new Error('project.assets image_1: a video/mp4 file under a image id'));
    expect(() => assetOrder({ video_1: url('audio/wav') })).toThrow(new Error('project.assets video_1: a audio/wav file under a video id'));
  });
  it('a gap is refused: video_2 without video_1, and video_1 + video_3', () => {
    expect(() => assetOrder({ video_2: url('video/mp4') })).toThrow(new Error('project.assets: the video ids must be video_1 … video_1 (the store counts from 1), not video_2'));
    expect(() => assetOrder({ video_1: url('video/mp4'), video_3: url('video/mp4'), image_1: url('image/png') })).toThrow(new Error('project.assets: the video ids must be video_1 … video_2 (the store counts from 1), not video_1, video_3'));
  });
});

// ---- (4), (5) need files.
describe('(4) readReference / (5) scoreExport (a fake exporter, no browser)', () => {
  let root: string, full: string, n = 0;
  const SAMPLES = [0, 500, 1000, 1500], FRAMES = 60;                 // N = 0, 15, 30, 45
  const OVERRIDES = { A: { 1000: 28 } };                              // natural 30, printed 28: M = 28; the others have M = N
  const MS = [0, 15, 28, 45];
  const scenario = (o: Partial<Scenario> & { overrides?: unknown; minSsim?: number | null; maxPixelError?: number } = {}): Scenario => ({ version: 1, name: 'tl-B synthetic', project: { itemFrameOverrides: o.overrides ?? OVERRIDES, assets: {} } as never,
    edits: [], sampleTimesMs: SAMPLES, tolerance: { ...(o.minSsim === null ? {} : { minSsim: o.minSsim ?? 0.99 }), ...(o.maxPixelError === undefined ? {} : { maxPixelError: o.maxPixelError }) } });
  const doc = () => docOf([{ id: 'A' }], { duration: 2000 });          // 60 frames
  const out = () => path.join(root, `out-${++n}`);
  const grey = (f: number) => decodeFrames(full, [f], W, H).get(f)!;

  /** frames.json version 2 + frames/NNNN.png; entry i shows our frame `frameOf(i)` of the full MP4 (bytes changed by `tweak`). */
  const writeRef = async (name: string, o: { frameOf?: (i: number) => number; tweak?: (i: number, rgba: Uint8Array) => void; times?: number[]; width?: number } = {}) => {
    const dir = path.join(root, name), times = o.times ?? SAMPLES, frames = [];
    await mkdir(path.join(dir, 'frames'), { recursive: true });
    for (let i = 0; i < times.length; i++) {
      const rgba = Uint8Array.from(grey((o.frameOf ?? (j => MS[j]))(i))); o.tweak?.(i, rgba);
      const png = encodePng16(toFrame(rgba, W, H)), file = frameFileName(i);
      await writeFile(path.join(dir, file), png);
      frames.push({ timeMs: times[i], width: o.width ?? W, height: H, file, sha256: sha256(png) });
    }
    await writeFile(path.join(dir, 'frames.json'), JSON.stringify({ version: 2, timeUnit: 'ms', channelRange: [0, 1], pixelFormat: 'png-rgba16', sampleTimesMs: times, frames }));
    return dir;
  };
  const meta = async (dir: string) => JSON.parse(await readFile(path.join(dir, 'frames.json'), 'utf8'));
  const SIZE = { width: W, height: H };
  /** The fake exporter: one small MP4 per range holding exactly frames a…b of the full MP4. */
  const fake = (seen: [number, number][][] = [], o: { error?: boolean } = {}): Exporter => async (_doc, media, ranges) => {
    seen.push(ranges.map(r => [...r] as [number, number]));
    return ranges.map(([a, b]) => { if (o.error) return { range: [a, b] as [number, number], error: 'boom' }; const file = path.join(root, `range-${++n}.mp4`); makeMp4(file, b - a + 1, a); return { range: [a, b] as [number, number], file, frames: b - a + 1 }; });
  };
  const score = async (ref: string, s = scenario(), o: { notScored?: number[]; exporter?: Exporter; doc?: ProjectDocument } = {}) =>
    scoreExport(o.doc ?? doc(), s, await readReference(ref, SAMPLES, SIZE), out(), { notScored: o.notScored, exporter: o.exporter ?? fake() });

  let good: string;
  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'g06-export-'));
    full = path.join(root, 'full.mp4'); makeMp4(full, FRAMES);
    good = await writeRef('ref-good');
  }, T);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  describe('(4) readReference', () => {
    it('reads a valid version 2 folder: the times, and frame(i) decodes the i-th PNG at the stored 16-bit values', async () => {
      const r = await readReference(good, SAMPLES, SIZE);
      expect(r.sampleTimesMs).toStrictEqual(SAMPLES);
      const f = await r.frame(1), g = grey(MS[1]);
      expect([f.width, f.height, f.rgba.length]).toStrictEqual([W, H, W * H * 4]);
      expect(f.rgba[0]).toBeCloseTo(g[0] / 255, 4);
      expect(f.rgba[3]).toBe(1);
    });
    it('sampleTimesMs that differ from the scenario\'s (value, order or count) are refused', async () => {
      const message = 'The reference sampleTimesMs differ from the scenario\'s (RC 5.6: both are the same 180 times in the same order)';
      await expect(readReference(good, [0, 500, 1001, 1500], SIZE)).rejects.toThrow(new Error(message));
      await expect(readReference(good, [500, 0, 1000, 1500], SIZE)).rejects.toThrow(new Error(message));
      await expect(readReference(good, SAMPLES.slice(0, 3), SIZE)).rejects.toThrow(new Error(message));
    });
    it('a frame of the wrong size is refused with the entry named', async () => {
      await expect(readReference(good, SAMPLES, { width: 64, height: H })).rejects.toThrow(new Error(`Reference entry 0 is ${W}×${H}, the document 64×${H}`));
      await expect(readReference(good, SAMPLES, { width: W, height: 48 })).rejects.toThrow(new Error(`Reference entry 0 is ${W}×${H}, the document ${W}×48`));
    });
    it('a frame file whose bytes do not match its sha256 is refused with the file named', async () => {
      const dir = path.join(root, `ref-hash-${++n}`); await cp(good, dir, { recursive: true });
      await writeFile(path.join(dir, 'frames', '0002.png'), encodePng16(toFrame(grey(7), W, H)));
      await expect(readReference(dir, SAMPLES, SIZE)).rejects.toThrow(new Error('Reference frame file hash mismatch: frames/0002.png'));
    });
    it('a file that escapes the reference directory is refused', async () => {
      const dir = path.join(root, `ref-escape-${++n}`); await cp(good, dir, { recursive: true });
      const png = encodePng16(toFrame(grey(3), W, H)), outside = path.join(root, `outside-${n}.png`);
      await writeFile(outside, png);
      const m = await meta(dir); m.frames[0] = { ...m.frames[0], file: `../${path.basename(outside)}`, sha256: sha256(png) };
      await writeFile(path.join(dir, 'frames.json'), JSON.stringify(m));
      await expect(readReference(dir, SAMPLES, SIZE)).rejects.toThrow(new Error('Reference entry 0 escapes the reference directory'));
    });
    it('no frames.json, version 1, a malformed entry and a missing file are refused', async () => {
      const none = path.join(root, `ref-none-${++n}`); await mkdir(none);
      await expect(readReference(none, SAMPLES, SIZE)).rejects.toThrow(new Error(`No frames.json in ${none}`));
      const v1 = path.join(root, `ref-v1-${++n}`); await cp(good, v1, { recursive: true });
      await writeFile(path.join(v1, 'frames.json'), JSON.stringify({ ...await meta(v1), version: 1 }));
      await expect(readReference(v1, SAMPLES, SIZE)).rejects.toThrow(new Error('Reference frames.json version, units or pixel format missing or unsupported'));
      const bad = path.join(root, `ref-bad-${++n}`); await cp(good, bad, { recursive: true });
      const m = await meta(bad); m.frames[1].sha256 = 'nope'; await writeFile(path.join(bad, 'frames.json'), JSON.stringify(m));
      await expect(readReference(bad, SAMPLES, SIZE)).rejects.toThrow(new Error('Reference frame entry 1 is malformed'));
      const gone = path.join(root, `ref-gone-${++n}`); await cp(good, gone, { recursive: true }); await rm(path.join(gone, 'frames', '0003.png'));
      await expect(readReference(gone, SAMPLES, SIZE)).rejects.toThrow();
    });
    it('frame(i) hashes the file again: a file changed after the check is refused, the others still read', async () => {
      const dir = path.join(root, `ref-late-${++n}`); await cp(good, dir, { recursive: true });
      const r = await readReference(dir, SAMPLES, SIZE);
      await writeFile(path.join(dir, 'frames', '0002.png'), encodePng16(toFrame(grey(7), W, H)));
      await expect(r.frame(2)).rejects.toThrow(new Error('Reference frame file changed during the run: frames/0002.png'));
      expect((await r.frame(0)).width).toBe(W);
    });
  });

  describe('(5) scoreExport', () => {
    it('passes: every sample scored at SSIM ~ 1, M = N except the overridden sample (M 28, shift 2), the report fields and the ranges are exact', async () => {
      const seen: [number, number][][] = [], r = await score(good, scenario(), { exporter: fake(seen) });
      expect(r).toMatchObject({ status: 'passed', tolerance: { minSsim: 0.99, maxPixelError: null }, samples: 4, notScored: [], scored: 4, passed: 4, failed: [], problems: [], media: [] });
      expect(r.lowestSsim).toBeGreaterThan(0.999);
      expect(r.meanSsim).toBeGreaterThan(0.999);
      expect(r.rows.map(x => [x.index, x.timeMs, x.N, x.M, x.shift, x.items])).toStrictEqual([[0, 0, 0, 0, 0, []], [1, 500, 15, 15, 0, []], [2, 1000, 30, 28, 2, ['A']], [3, 1500, 45, 45, 0, []]]);
      for (const x of r.rows) { expect(x.ssim, `${x.index}`).toBeGreaterThan(0.999); expect(x.maxPixelError, `${x.index}`).toBeLessThan(0.01); }
      // 0, 15, 28 are within 15 of each other; 45 is 17 away: two exports ranges, passed to the exporter once
      expect(seen).toStrictEqual([[[0, 28], [45, 45]]]);
      expect(r.ranges).toStrictEqual([{ range: [0, 28], file: expect.stringMatching(/range-\d+\.mp4$/), error: null }, { range: [45, 45], file: expect.stringMatching(/range-\d+\.mp4$/), error: null }]);
    }, T);

    it('ssim.tsv: the header and one line per scored sample, index order, ssim to 6 decimals; it equals ssimTable(rows)', async () => {
      const dir = out(), ref = await readReference(good, SAMPLES, SIZE), r = await scoreExport(doc(), scenario(), ref, dir, { exporter: fake() });
      const tsv = await readFile(path.join(dir, 'ssim.tsv'), 'utf8'), lines = tsv.trimEnd().split('\n');
      expect(tsv.endsWith('\n')).toBe(true);
      expect(lines[0]).toBe('index\ttimeMs\tN\tssim');
      expect(lines).toHaveLength(1 + 4);
      lines.slice(1).forEach((l, i) => expect(l, l).toMatch(new RegExp(`^${i}\\t${SAMPLES[i]}\\t${[0, 15, 30, 45][i]}\\t(0\\.99\\d{4}|1\\.000000)$`)));
      expect(tsv).toBe(ssimTable(r.rows as G06Row[]));
      // 6 decimals, whatever the value; unsorted rows are sorted by index
      const rows = [{ index: 2, timeMs: 5, N: 1, ssim: 0.5 }, { index: 0, timeMs: 3, N: 2, ssim: 0.123456789 }, { index: 1, timeMs: 4, N: 3, ssim: 1 }] as G06Row[];
      expect(ssimTable(rows)).toBe('index\ttimeMs\tN\tssim\n0\t3\t2\t0.123457\n1\t4\t3\t1.000000\n2\t5\t1\t0.500000\n');
    }, T);

    it('not-scored times leave their rows out of the report and ssim.tsv, are listed, and drop out of the ranges', async () => {
      const dir = out(), seen: [number, number][][] = [], ref = await readReference(good, SAMPLES, SIZE);
      const r = await scoreExport(doc(), scenario(), ref, dir, { notScored: [500], exporter: fake(seen) });
      expect(r).toMatchObject({ status: 'passed', samples: 4, notScored: [500], scored: 3, passed: 3, failed: [] });
      expect(r.rows.map(x => x.index)).toStrictEqual([0, 2, 3]);
      const lines = (await readFile(path.join(dir, 'ssim.tsv'), 'utf8')).trimEnd().split('\n');
      expect(lines.map(l => l.split('\t')[0])).toStrictEqual(['index', '0', '2', '3']);
      expect(seen).toStrictEqual([[[0, 0], [28, 28], [45, 45]]]);
      // listed sorted, and an unknown or repeated time is refused before any export
      expect((await score(good, scenario(), { notScored: [1500, 0] })).notScored).toStrictEqual([0, 1500]);
      await expect(score(good, scenario(), { notScored: [501] })).rejects.toThrow(/The not-scored list names 501 ms/);
    }, T);

    it('an M shifted by one frame drops the SSIM under the gate: that sample fails, the report fails, the others pass', async () => {
      const ref = await writeRef('ref-off-by-one', { frameOf: i => i === 2 ? 29 : MS[i] });
      const r = await score(ref);
      expect(r.status).toBe('failed');
      expect(r.failed).toStrictEqual([2]);
      expect(r.passed).toBe(3);
      expect(r.rows[2].ssim).toBeLessThan(0.97);
      expect(r.lowestSsim).toBe(r.rows[2].ssim);
      // the same reference is right when the override is the one that agrees with it: printed 27 gives M = 27 (not 29) and fails too
      expect((await score(ref, scenario({ overrides: { A: { 1000: 27 } } }))).failed).toStrictEqual([2]);
      expect((await score(ref, scenario({ overrides: { A: { 1000: 29 } } }))).status).toBe('passed');
    }, T);

    it('no override entry for the sample means M = N: the same reference with the table removed fails sample 2', async () => {
      const r = await score(good, scenario({ overrides: {} }));
      expect(r.rows[2]).toMatchObject({ N: 30, M: 30, shift: 0, items: [] });
      expect(r.failed).toStrictEqual([2]);
    }, T);

    it('tolerance.maxPixelError exceeded fails even with a high SSIM; unset or looser it passes', async () => {
      const ref = await writeRef('ref-bright', { tweak: (i, rgba) => { if (i === 1) for (let k = 0; k < rgba.length; k += 4) for (let c = 0; c < 3; c++) rgba[k + c] += 3; } });
      const strict = await score(ref, scenario({ maxPixelError: 0.005 }));
      expect(strict.status).toBe('failed');
      expect(strict.failed).toStrictEqual([1]);
      expect(strict.rows[1].ssim).toBeGreaterThan(0.99);
      expect(strict.rows[1].maxPixelError).toBeGreaterThan(0.005);
      expect(strict.tolerance).toStrictEqual({ minSsim: 0.99, maxPixelError: 0.005 });
      expect((await score(ref, scenario({ maxPixelError: 0.02 }))).status).toBe('passed');
      const none = await score(ref, scenario());
      expect(none.status).toBe('passed');
      expect(none.tolerance).toStrictEqual({ minSsim: 0.99, maxPixelError: null });
    }, T);

    it('a scenario without tolerance.minSsim is refused: no SSIM gate', async () => {
      await expect(score(good, scenario({ minSsim: null }))).rejects.toThrow(new Error('No SSIM gate: the scenario has no tolerance.minSsim'));
    }, T);

    it('the exporter returns an error for a range: every sample of the range is a problem, none is scored, the report fails', async () => {
      const r = await score(good, scenario(), { exporter: fake([], { error: true }) });
      expect(r.status).toBe('failed');
      expect(r.scored).toBe(0);
      expect(r.rows).toStrictEqual([]);
      expect(r.lowestSsim).toBeNull();
      expect(r.problems).toStrictEqual([
        { index: 0, timeMs: 0, N: 0, M: 0, note: 'the export of frames 0-28 failed', error: 'boom' },
        { index: 1, timeMs: 500, N: 15, M: 15, note: 'the export of frames 0-28 failed', error: 'boom' },
        { index: 2, timeMs: 1000, N: 30, M: 28, note: 'the export of frames 0-28 failed', error: 'boom' },
        { index: 3, timeMs: 1500, N: 45, M: 45, note: 'the export of frames 45-45 failed', error: 'boom' }]);
      expect(r.ranges).toStrictEqual([{ range: [0, 28], file: null, error: 'boom' }, { range: [45, 45], file: null, error: 'boom' }]);
    }, T);

    it('one range failing leaves the others scored', async () => {
      const ok = fake(), exporter: Exporter = async (...a) => { const runs = await ok(...a); return runs.map(x => x.range[0] === 45 ? { range: x.range, error: 'late' } : x); };
      const r = await score(good, scenario(), { exporter });
      expect(r.status).toBe('failed');
      expect(r.scored).toBe(3);
      expect(r.problems).toStrictEqual([{ index: 3, timeMs: 1500, N: 45, M: 45, note: 'the export of frames 45-45 failed', error: 'late' }]);
    }, T);

    it('an M past the export end, or below 0, is a problem and is not sent to the exporter', async () => {
      // 2000 ms is N = 60 of a 60-frame export; printed -5 at 0 ms gives M = 0 - (0 - -5) = -5
      const times = [0, 500, 1000, 2000], ref = await writeRef('ref-past', { times, frameOf: i => [0, 15, 30, 59][i] });
      const seen: [number, number][][] = [];
      const s = scenario({ overrides: { A: { 0: -5 } } }), r = await scoreExport(doc(), { ...s, sampleTimesMs: times }, await readReference(ref, times, SIZE), out(), { exporter: fake(seen) });
      expect(r.status).toBe('failed');
      expect(r.problems).toStrictEqual([
        { index: 0, timeMs: 0, N: 0, M: -5, note: 'our frame -5 is outside the export (60 frames)' },
        { index: 3, timeMs: 2000, N: 60, M: 60, note: 'our frame 60 is outside the export (60 frames)' }]);
      expect(r.rows.map(x => x.index)).toStrictEqual([1, 2]);
      expect(r.failed).toStrictEqual([]);
      expect(seen).toStrictEqual([[[15, 30]]]);
    }, T);

    it('a document that starts with a leading gap is refused before any export: the reference is Xapp\'s full export, which drops the gap (N3, D26)', async () => {
      const gap = docOf([{ id: 'A', from: 500 }], { duration: 2000 }), seen: [number, number][][] = [];
      await expect(score(good, scenario({ overrides: {} }), { doc: gap, exporter: fake(seen) })).rejects.toThrow(new Error('The document starts with a 500 ms gap. The reference is Xapp\'s full export, which drops it (§53.8.2), so its frames cannot be placed on our timeline'));
      expect(seen).toStrictEqual([]);
    }, T);

    // N4 (lane R): report.json and the summary carry notScored { applied, times, skippedIndexCheck } for every reference.
    const reportRun = async (name: string, times: number[], frameOf: (i: number) => number) => {
      const ref = await writeRef(name, { times, frameOf }), file = path.join(root, `${name}.json`), o = out();
      await writeFile(path.join(ref, 'command-results.json'), '[]');
      await writeFile(file, JSON.stringify({ ...scenario(), sampleTimesMs: times, project: { ...scenario().project as object, width: W, height: H } }));
      const adapter = { open: async () => {}, execute: async () => ({}), project: async () => ({ document: doc() }), close: async () => {} } as never;
      const r = await runG06Export(file, ref, { output: o, exporter: fake(), adapter });
      return { r, saved: JSON.parse(await readFile(path.join(o, 'report.json'), 'utf8')) };
    };
    it('a partial reference: report.json and the summary record the applied count, by exact time, with skippedIndexCheck true (N4)', async () => {
      const { r, saved } = await reportRun('ref-part', [0, 500, 32500, 1500], i => [0, 15, 0, 45][i]);   // 32500 is listed (D29)
      expect(saved.notScored).toStrictEqual({ applied: 1, times: [32500], skippedIndexCheck: true });
      expect(r.notScored).toStrictEqual(saved.notScored);
      expect(saved).toMatchObject({ samples: 4, scored: 3 });
    }, T);
    it('the 180-sample reference: the same fields with skippedIndexCheck false, all 37 applied (N4)', async () => {
      const list = (JSON.parse(await readFile(NOT_SCORED_FILE, 'utf8')) as { entries: { index: number; timeMs: number }[] }).entries;
      const at = new Map(list.map(e => [e.index, e.timeMs])), times = Array.from({ length: 180 }, (_, i) => at.get(i) ?? 100_000 + i);
      const { r, saved } = await reportRun('ref-180', times, () => 0);
      expect(saved.notScored).toStrictEqual({ applied: 37, times: [...at.values()].sort((x, y) => x - y), skippedIndexCheck: false });
      expect(r.notScored).toStrictEqual(saved.notScored);
    }, T);

    it('the default exporter asks for each cluster as frameSpan gives it, a single frame included (N5; vite and the browser stubbed)', async () => {
      browser.ranges.length = 0;
      const r = await scoreExport(doc(), scenario(), await readReference(good, SAMPLES, SIZE), out());
      const want = clusters([...MS]);
      expect(want).toContainEqual([45, 45]);                               // a single-frame cluster, which rangeOf would make empty
      expect(browser.ranges).toStrictEqual(want.map(c => frameSpan(c, 30, 2000)));
      expect(r).toMatchObject({ status: 'failed', scored: 0 });
      expect(r.problems.map(p => p.note)).toStrictEqual(MS.map(m => `the export of frames ${want.find(([a, b]) => m >= a && m <= b)!.join('-')} failed`));
    }, T);

    it('runG06Export refuses a reference with no command-results.json, or one whose count is not the scenario\'s edits, by path (N0)', async () => {
      const file = path.join(root, 'scenario-n0.json'), ref = await writeRef('ref-n0'), stored = path.join(await realpath(ref), 'command-results.json');
      await writeFile(file, JSON.stringify({ ...scenario(), project: { width: W, height: H } }));
      await expect(runG06Export(file, ref, { output: out() })).rejects.toThrow(new Error(`No command-results.json at ${stored}: the replay cannot be checked against the stored results`));
      await writeFile(stored, JSON.stringify([{ success: true }]));
      await expect(runG06Export(file, ref, { output: out() })).rejects.toThrow(new Error(`${stored} holds 1 results, the scenario 0 edits`));
      await writeFile(stored, '[');
      await expect(runG06Export(file, ref, { output: out() })).rejects.toThrow(new RegExp(`is not valid JSON`));
    }, T);

    it('the media of project.assets are written as files and named in the report (no browser)', async () => {
      const s = scenario(); (s.project as Record<string, unknown>).assets = { video_1: `data:video/mp4;base64,${Buffer.from('v').toString('base64')}`, image_1: `data:image/png;base64,${Buffer.from('i').toString('base64')}` };
      const r = await score(good, s);
      expect(r.media).toStrictEqual(['image_1', 'video_1']);
    }, T);
  });
});

// ---- (5a) frameSpan: the seconds asked for frames a…b (lane R: 6 of 180 samples were single-frame clusters, sent as [n, n]).
describe('(5a) frameSpan: frames a…b as [(a + 0.25) / fps, (b + 0.75) / fps], one frame when a = b', () => {
  const doc = docOf([{ id: 'A', to: 90000 }], { duration: 90000 });
  it.each([270, 448, 1647, 1750, 2128, 2428])('frame %i alone: a non-empty range whose plan is count 1, first = N', n => {
    const r = frameSpan([n, n], 30, doc.duration);
    expect(r.endS).toBeGreaterThan(r.startS);                                     // prep.ts refuses endS <= startS
    expect(exportPlan(doc, r)).toMatchObject({ count: 1, first: n, shiftMs: 0 });
    const old = rangeOf([n, n], 30, doc.duration);                               // the red: rangeOf gives a = b an empty range
    expect(old.endS).toBe(old.startS);
  });
  it('a cluster a…b gives b − a + 1 frames from a; the end is capped at the timeline', () => {
    expect(exportPlan(doc, frameSpan([15, 45], 30, doc.duration))).toMatchObject({ count: 31, first: 15 });
    expect(frameSpan([2699, 2699], 30, doc.duration)).toEqual({ startS: 2699.25 / 30, endS: 2699.75 / 30 });
    expect(frameSpan([2699, 2699], 30, 2699.5 / 30 * 1000)).toEqual({ startS: 2699.25 / 30, endS: 2699.5 / 30 });
    expect(exportPlan(doc, frameSpan([2699, 2699], 30, doc.duration))).toMatchObject({ count: 1, first: 2699 });
  });
  // Xapp's range frames are [floor(s × fps), ceil(e × fps) − 1] with s, e = ms / 1000 and no slack (lane R from the code); the
  // span asks for mid-frame times, so it gives [N, N] with or without rangeFrameSpan's 1e-9. Before: [N, (N+1)] / fps through the
  // no-slack form was wrong for 0 / 250 / 73 / 501 / 158 frames at 24 / 25 / 30 / 50 / 60 fps over 0–120 s (W11's counts).
  const xappSpan = (startS: number, endS: number, fps: number) => { const s = startS * 1000 / 1000, e = endS * 1000 / 1000; return { first: Math.floor(s * fps), last: Math.ceil(e * fps) - 1 }; };
  it.each([24, 25, 30, 50, 60])('every frame N of 0–120 s at %i fps is exactly [N, N] through rangeFrameSpan and Xapp\'s no-slack form', fps => {
    const wrong = { slack: [] as number[], xapp: [] as number[] };
    for (let n = 0; n < 120 * fps; n++) {
      const { startS, endS } = frameSpan([n, n], fps, 120_000);
      const a = rangeFrameSpan(startS, endS, fps), b = xappSpan(startS, endS, fps);
      if (a.first !== n || a.last !== n) wrong.slack.push(n);
      if (b.first !== n || b.last !== n) wrong.xapp.push(n);
    }
    expect(wrong).toStrictEqual({ slack: [], xapp: [] });
  });
});

// ---- (5b) the replay results against the stored ones (N0) and the output folder (F14), without a browser.
describe('(5b) resultMismatches, replayDocument on tl-B\'s shape, and runG06Export\'s --output check', () => {
  const edits = [{ tool: 'mg.add', input: {} }, { tool: 'manageTrack', input: {} }, { tool: 'addMotionGraphic', input: {} }, { tool: 'trimItem', input: {} }] as Scenario['edits'];
  it('resultMismatches: the same success, and the same code when both refuse, is a match; messages and data are not compared', () => {
    const stored: Json[] = [{ success: true, data: { id: 'x' } }, { success: false, code: 'TRACK_OVERLAP', message: 'theirs' }, { success: true }, { success: false, code: 'VALIDATION_ERROR' }];
    expect(resultMismatches(edits, [{ success: true, data: { id: 'y' } }, { success: false, code: 'TRACK_OVERLAP', message: 'ours' }, { success: true }, { success: false, code: 'VALIDATION_ERROR' }], stored)).toStrictEqual([]);
    expect(resultMismatches(edits, [{ success: false, code: 'MG_RENDER_FAILED' }, { success: false, code: 'VALIDATION_ERROR' }, {}, { success: true }], stored)).toStrictEqual([
      'edit 0 mg.add: ours refused MG_RENDER_FAILED, theirs success', 'edit 1 manageTrack: ours refused VALIDATION_ERROR, theirs refused TRACK_OVERLAP',
      'edit 2 addMotionGraphic: ours refused (no code), theirs success', 'edit 3 trimItem: ours success, theirs refused VALIDATION_ERROR']);
  });

  // tl-B's shape (RC 5.6 part 4; its reference's command-results.json): 29 edits, and Xapp refuses 6 of them on purpose.
  const TOOLS = ['mg.add', 'manageTrack', ...Array(18).fill('addMotionGraphic'), 'trimItem', 'splitItem', ...Array(6).fill('addMotionGraphic'), 'deleteItems'];
  const REFUSED: Record<number, string> = { 16: 'VALIDATION_ERROR', 19: 'INVALID_TOOL_INPUT', 22: 'TRACK_OVERLAP', 24: 'VALIDATION_ERROR', 26: 'COMPILATION_ERROR', 27: 'COMPILATION_ERROR' };
  const tlB = { version: 1, name: 'tl-B shape', project: {}, sampleTimesMs: [], edits: TOOLS.map(tool => ({ tool, input: {} })) } as unknown as Scenario;
  const said = (i: number, side: string): Json => REFUSED[i] ? { success: false, code: REFUSED[i], message: `${side} text` } : { success: true, message: `${side} text` };
  const STORED = TOOLS.map((_, i) => said(i, 'theirs'));
  const fakeAdapter = (ours: (i: number) => unknown) => { let i = 0; return { open: async () => {}, execute: async () => ours(i++), project: async () => ({ document: { items: [] } }), close: async () => {} } as never; };
  it('tl-B\'s shape: 29 edits, the 6 stored refusals (16, 19, 22, 24, 26, 27 with their codes) refused the same way pass through', async () => {
    expect(TOOLS).toHaveLength(29);
    expect(STORED.flatMap((r, i) => (r as { success: boolean }).success ? [] : [i])).toStrictEqual([16, 19, 22, 24, 26, 27]);
    await expect(replayDocument(tlB, STORED, fakeAdapter(i => said(i, 'ours')))).resolves.toStrictEqual({ doc: { items: [] }, notExported: 0 });
  });
  it.each(Object.entries(REFUSED).map(([i, code]) => [Number(i), code] as const))('a changed code at stored refusal %i (%s) stops the replay, naming the edit, ours and theirs', async (k, code) => {
    await expect(replayDocument(tlB, STORED, fakeAdapter(i => i === k ? { success: false, code: 'MG_RENDER_FAILED' } : said(i, 'ours'))))
      .rejects.toThrow(new Error(`The replay of tl-B shape differs from the stored results at 1 of 29 edits, so its document is not the scenario's: edit ${k} addMotionGraphic: ours refused MG_RENDER_FAILED, theirs refused ${code}`));
  });
  it('our success where Xapp refused, and our refusal where Xapp succeeded, stop the replay too', async () => {
    await expect(replayDocument(tlB, STORED, fakeAdapter(i => i === 22 ? { success: true } : i === 5 ? { success: false, code: 'TRACK_OVERLAP' } : said(i, 'ours'))))
      .rejects.toThrow(/at 2 of 29 edits.*edit 5 addMotionGraphic: ours refused TRACK_OVERLAP, theirs success; edit 22 addMotionGraphic: ours success, theirs refused TRACK_OVERLAP$/);
  });
  it('readStoredResults reads the reference\'s command-results.json, one result per edit', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'g06-cr-'));
    try {
      await writeFile(path.join(dir, 'command-results.json'), JSON.stringify(STORED));
      expect(await readStoredResults(dir, 29)).toStrictEqual(STORED);
      await expect(readStoredResults(dir, 24)).rejects.toThrow(new Error(`${path.join(dir, 'command-results.json')} holds 29 results, the scenario 24 edits`));
      await writeFile(path.join(dir, 'command-results.json'), '{}');
      await expect(readStoredResults(dir, 29)).rejects.toThrow(new Error(`${path.join(dir, 'command-results.json')} holds no results array, the scenario 29 edits`));
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  it('an --output equal to, inside or around --xapp-ref is refused before the reference is read or the replay starts', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'g06-out-')), ref = path.join(root, 'ref'), file = path.join(root, 'scenario.json');
    try {
      await mkdir(ref);                                                     // no frames.json: reaching readReference would say so
      await writeFile(file, JSON.stringify({ version: 1, name: 's', project: {}, edits: [], sampleTimesMs: [0] }));
      const refused = /^--output and --xapp-ref overlap or alias: the run would write into the reference/;
      for (const output of [ref, path.join(ref, 'out'), root]) await expect(runG06Export(file, ref, { output }), output).rejects.toThrow(refused);
      await expect(runG06Export(file, ref, { output: path.join(root, 'elsewhere') })).rejects.toThrow(new Error(`No frames.json in ${await realpath(ref)}`));
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});

// ---- (6) CLI refusals.
describe('(6) CLI refusals (stderr text; the arguments are checked before any file is read)', () => {
  const cli = async (args: string[]) => {
    try { await run(process.execPath, [TSX, 'parity/cli.ts', ...args], { encoding: 'utf8', timeout: 180_000 }); return { code: 0, stderr: '' }; }
    catch (e) { const x = e as { code?: number; stderr?: string }; return { code: x.code ?? 1, stderr: String(x.stderr ?? '') }; }
  };
  const USAGE = /Use --g06-export --sequence <timeline scenario\.json> --xapp-ref <ref-export dir> \[--output <dir>\]/;
  const ALWAYS = /\(it always replays on T08's MG adapter with no provider\)/;
  const both = ['--sequence', 'nowhere.json', '--xapp-ref', 'nowhere'];
  const cases: [string, string[], RegExp][] = [
    ['--g06-export alone', ['--g06-export'], USAGE],
    ['without --sequence', ['--g06-export', '--xapp-ref', 'nowhere'], USAGE],
    ['without --xapp-ref', ['--g06-export', '--sequence', 'nowhere.json'], USAGE],
    ['with --golden', ['--g06-export', ...both, '--golden', 'G-06'], ALWAYS],
    ['with --adapter', ['--g06-export', ...both, '--adapter', 'x.ts'], ALWAYS],
    ['with --no-provider', ['--g06-export', ...both, '--no-provider'], ALWAYS],
  ];
  it('every refusal exits non-zero with its message', async () => {
    const results = await Promise.all(cases.map(([, args]) => cli(args)));
    results.forEach((r, i) => { expect(r.code, cases[i][0]).not.toBe(0); expect(r.stderr, cases[i][0]).toMatch(cases[i][2]); });
  }, T);
});
