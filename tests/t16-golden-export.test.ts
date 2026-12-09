// SPDX-License-Identifier: AGPL-3.0-only
// T16 W13: the G-02 / G-07 export comparison (parity/golden-export.ts, the `export` option of parity/g02.ts and parity/g07.ts,
// `parity --golden G-02|G-07 … --export [--media …]`). Five parts:
//   (1) the frame rules: g02Frame (E-<t>.png shows frame ceil(30 × t), RC 5.3 part B item 4), g07Frame / g07Slot, storedFrames;
//   (2) the A14 stream facts: streamFacts refusals, compareFacts one diff per changed field;
//   (3) compareGoldenExport end to end with a FAKE exporter (no browser): the stored PNGs are cut out of the same MP4 the fake
//       exporter returns, so a correct mapping scores SSIM ~ 1 and an off-by-one frame scores well under the floor;
//   (4) the runG02 / runG07 hook with a stub GoldenExport (where the state is taken, report.export, step status, report.status);
//   (5) the CLI refusals (stderr text; the arguments are checked before any file is read).
// Synthetic only: no browser, no fixture store, no real export. This proves the runner is self-consistent, NOT Xapp parity.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { avOffsets, compareFacts, compareGoldenExport, G02, G07, g02Frame, g07Frame, g07Slot, mediaFiles, probeFile, storedFrames, streamFacts, withPlaceholders,
  type Exporter, type GoldenExport, type StreamFacts } from '../parity/golden-export';
import { manifestFiles } from '../parity/fixtures';
import { MIN_SSIM } from '../parity/g08-export';
import { runG02 } from '../parity/g02';
import { runG07 } from '../parity/g07';
import { writeSyntheticG02 } from '../parity/g02-synthetic';
import { writeSyntheticG07 } from '../parity/g07-synthetic';
import { keyframesBlock } from '../apps/web/src/timeline/properties';
import type { ProjectDocument } from '../apps/web/src/store/model';

const T = 300_000, W = 32, H = 32;
const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
const run = promisify(execFile);
const ffmpeg = (args: string[]) => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' }); if (r.status !== 0) throw Error(`ffmpeg: ${r.stderr}`); };

/** An n-frame 32 x 32 MP4 whose grey level is 60 N mod 256: every frame differs globally from its neighbours (SSIM of two flat greys
 *  60 apart is at most .965), so an off-by-one mapping scores well under .98. */
const makeMp4 = (file: string, n: number) => ffmpeg(['-f', 'lavfi', '-i', `nullsrc=s=${W}x${H}:r=30`, '-frames:v', String(n), '-vf', "geq=lum='mod(60*N,256)':cb=128:cr=128,format=yuv420p",
  '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '30', '-bf', '0', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', file]);
/** Every frame of the MP4 as <dir>/<n>.png, n from 0. */
const cutFrames = async (mp4: string, dir: string) => { await mkdir(dir, { recursive: true }); ffmpeg(['-i', mp4, '-vsync', '0', '-start_number', '0', path.join(dir, '%d.png')]); };

/** A minimal exported state: one video track, one clip showing `assetId`, 32 x 32, 30 fps. */
const docOf = (assetId: string, from = 0) => ({ fps: 30, duration: 30000, size: { width: W, height: H }, tracks: [{ id: 't1', kind: 'video' }], layerOrder: [{ type: 'track', id: 't1' }], groups: {},
  items: [{ id: 'i1', trackId: 't1', type: 'video', display: { from, to: 30000 }, metadata: { assetId } }] }) as unknown as ProjectDocument;
const fake = (file: string, seen: { doc: ProjectDocument; media: Record<string, string> }[] = []): Exporter => async (doc, media) => { seen.push({ doc, media }); return { file }; };

describe('(1) g02Frame: E-<t>.png (<t> with 6 decimals) shows frame ceil(30 x t), less a rounding slack of fps x 1/2 x 10^-6 (RC 5.3 part B items 1, 4)', () => {
  it('E-0.016667 is frame 1, E-0.05 is frame 2, E-0.066667 (an exact frame time, inside the slack) is frame 2, E-0.000000 is frame 0', () => {
    expect(g02Frame('E-0.016667.png', 30)).toStrictEqual({ file: 'E-0.016667.png', frame: 1 });
    expect(g02Frame('E-0.050000.png', 30)).toStrictEqual({ file: 'E-0.050000.png', frame: 2 });
    expect(g02Frame('E-0.066667.png', 30)).toStrictEqual({ file: 'E-0.066667.png', frame: 2 });
    expect(g02Frame('E-0.000000.png', 30)).toStrictEqual({ file: 'E-0.000000.png', frame: 0 });
    expect(Object.is(g02Frame('E-0.000000.png', 30).frame, 0)).toBe(true);          // 0, not −0 (ceil of −slack)
    expect(g02Frame('E-1.000000.png', 30).frame).toBe(30);
  });
  it('all 40 frame centres (k + 0.5) / 30, printed with 6 decimals, give frame k + 1 (floor(30 t) + 1)', () => {
    for (let k = 0; k < 40; k++) expect(g02Frame(`E-${((k + 0.5) / 30).toFixed(6)}.png`, 30).frame, `k ${k}`).toBe(k + 1);
  });
  it('a name off the pattern is refused by name, including <t> without exactly 6 decimals (E-1.png would be frame 15 by the slack)', () => {
    for (const bad of ['E-x.png', 'frame-3.png', 'E-0.5.jpg', 'E-.png', 'E--1.png', 'E-0.016667.PNG', 'E-0.png', 'E-1.png', 'E-0.5.png', 'E-0.01667.png', 'E-0.0166667.png'])
      expect(() => g02Frame(bad, 30), bad).toThrow(new Error(`exports/frames/${bad}: not E-<t>.png with <t> in seconds to 6 decimals (RC 5.3 part B item 1)`));
  });
});

describe('(1) g07Frame / g07Slot: slotNN-fxNNN-<effect>-<level>-fNNN.png, N inside slot NN\'s second [30 (NN - 1), 30 NN)', () => {
  it('slot05-fx038-sepia-low-f135.png is frame 135 of slot 5 and inside it', () => {
    const s = g07Frame('slot05-fx038-sepia-low-f135.png');
    expect(s).toStrictEqual({ file: 'slot05-fx038-sepia-low-f135.png', frame: 135, label: 'slot 5 fx038-sepia-low' });
    expect(g07Slot(s, 30)).toBeUndefined();
  });
  it('the slot boundaries: 120 and 149 are inside slot 5, 119 and 150 are not', () => {
    for (const [n, inside] of [[120, true], [149, true], [119, false], [150, false]] as const) {
      const d = g07Slot(g07Frame(`slot05-fx038-sepia-low-f${n}.png`), 30);
      if (inside) expect(d, `f${n}`).toBeUndefined();
      else expect(d, `f${n}`).toStrictEqual({ part: 'frame', path: 'frames/export-cut/slot05-fx038-sepia-low-f' + n + '.png', expected: 'a frame of slot 5, 120–149', actual: n, note: 'the name\'s frame is outside its slot (RC 5.3 part B item 3)' });
    }
  });
  it('a name off the pattern is refused by name', () => {
    for (const bad of ['slot5-fx1.png', 'E-0.016667.png', 'slot05-fx038-sepia-low-135.png'])
      expect(() => g07Frame(bad), bad).toThrow(new Error(`frames/export-cut/${bad}: not slotNN-fxNNN-<effect>-<level>-fNNN.png (RC 5.3 part B item 1)`));
  });
});

describe('(1) storedFrames: every file by the golden\'s rule, sorted by frame; two files for one frame are refused', () => {
  it('sorts by frame, not by name', () => {
    expect(storedFrames(G02, ['E-0.050000.png', 'E-0.016667.png'], 30).map(s => s.frame)).toStrictEqual([1, 2]);
  });
  it('two files showing one frame are refused with both named', () => {
    expect(() => storedFrames(G02, ['E-0.016668.png', 'E-0.016667.png'], 30)).toThrow(new Error('exports/frames/E-0.016667.png and exports/frames/E-0.016668.png both show frame 1'));
    expect(() => storedFrames(G07, ['slot05-fx038-a-low-f135.png', 'slot05-fx039-b-low-f135.png'], 30)).toThrow(/both show frame 135/);
  });
  it('a bad name stops the whole listing', () => { expect(() => storedFrames(G02, ['E-0.016667.png', 'x.png'], 30)).toThrow(/exports\/frames\/x\.png: not E-<t>\.png/); });
});

// ---- (2) stream facts.
const GOOD = () => ({
  format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', tags: { major_brand: 'isom' } },
  streams: [{ codec_type: 'video', codec_name: 'h264', profile: 'High', width: 1080, height: 1920, r_frame_rate: '30/1', nb_read_frames: '300', start_time: '0.000000', duration: '10.000000' },
    { codec_type: 'audio', codec_name: 'aac', sample_rate: '44100', channels: 2, start_time: '0.000000', duration: '10.005333' }],
}) as { format: Record<string, any>; streams: Record<string, any>[] };

describe('(2) streamFacts: the A14 facts of an ffprobe JSON; a missing field is refused by name', () => {
  it('reads every fact (numeric strings are numbers)', () => {
    expect(streamFacts(GOOD(), 'x')).toStrictEqual<StreamFacts>({ container: { formatName: 'mov,mp4,m4a,3gp,3g2,mj2', majorBrand: 'isom' },
      video: { codec: 'h264', profile: 'High', width: 1080, height: 1920, fps: '30/1', frames: 300, startS: 0, durationS: 10 },
      audio: { codec: 'aac', sampleRate: 44100, channels: 2, startS: 0, durationS: 10.005333 } });
  });
  it('no audio stream: audio null; nb_frames stands in for nb_read_frames; missing major brand, profile, sample rate, channels, starts and audio duration are null', () => {
    const p = GOOD(); p.streams.pop(); delete p.format.tags; delete p.streams[0].profile; delete p.streams[0].start_time; p.streams[0].nb_frames = p.streams[0].nb_read_frames; delete p.streams[0].nb_read_frames;
    expect(streamFacts(p, 'x')).toStrictEqual<StreamFacts>({ container: { formatName: 'mov,mp4,m4a,3gp,3g2,mj2', majorBrand: null },
      video: { codec: 'h264', profile: null, width: 1080, height: 1920, fps: '30/1', frames: 300, startS: null, durationS: 10 }, audio: null });
    const a = GOOD(); delete a.streams[1].sample_rate; delete a.streams[1].channels; delete a.streams[1].start_time; a.streams[1].duration = 'N/A';
    expect(streamFacts(a, 'x').audio).toStrictEqual({ codec: 'aac', sampleRate: null, channels: null, startS: null, durationS: null });
  });
  it('no format (or no streams list) is refused with the top-level keys named', () => {
    const p = GOOD() as any; delete p.format;
    expect(() => streamFacts(p, 'x.json')).toThrow(new Error('x.json has no streams list or format object (its top-level keys: streams)'));
    expect(() => streamFacts({ format: {} }, 'x.json')).toThrow(/^x\.json has no streams list or format object \(its top-level keys: format\)$/);
    expect(() => streamFacts(null, 'x.json')).toThrow(/^x\.json has no streams list or format object \(its top-level keys: object\)$/);
  });
  it('no video stream', () => {
    const p = GOOD(); p.streams.shift();
    expect(() => streamFacts(p, 'x.json')).toThrow(new Error('x.json has no video stream'));
  });
  it('no nb_read_frames / nb_frames, with the stream\'s keys named', () => {
    const p = GOOD(); delete p.streams[0].nb_read_frames;
    expect(() => streamFacts(p, 'x.json')).toThrow(/^x\.json: the video stream has no nb_read_frames or nb_frames \(its keys: codec_type, codec_name,/);
  });
  it('no duration, or one that is not a number', () => {
    const p = GOOD(); delete p.streams[0].duration;
    expect(() => streamFacts(p, 'x.json')).toThrow(/^x\.json: the video stream has no 'duration' \(its keys: /);
    const q = GOOD(); q.streams[0].duration = 'N/A';
    expect(() => streamFacts(q, 'x.json')).toThrow(new Error('x.json: the video stream\'s duration is not a number'));
  });
  it('the other needed fields are refused by name too (format_name, codec_name, width, height, r_frame_rate)', () => {
    for (const [where, key, what] of [['format', 'format_name', 'format'], ['v', 'codec_name', 'video stream'], ['v', 'width', 'video stream'], ['v', 'height', 'video stream'], ['v', 'r_frame_rate', 'video stream']] as const) {
      const p = GOOD(); delete (where === 'format' ? p.format : p.streams[0])[key];
      expect(() => streamFacts(p, 'x.json'), key).toThrow(new RegExp(`^x\\.json: the ${what} has no '${key}' \\(its keys: `));
    }
  });
});

describe('(2) compareFacts: one diff per changed field; none when equal or within 1 ms; fields the stored JSON lacks are not compared', () => {
  const base = () => streamFacts(GOOD(), 'x'), paths = (o: StreamFacts, t = base()) => compareFacts(t, o).map(d => d.path);
  const ours = (f: (o: StreamFacts) => void) => { const o = structuredClone(base()); f(o); return o; };
  it('equal facts: no diffs', () => { expect(compareFacts(base(), base())).toStrictEqual([]); });
  it('each changed field is one diff with the stored value as expected and ours as actual', () => {
    const cases: [string, (o: StreamFacts) => void, unknown, unknown][] = [
      ['exports.container.formatName', o => { o.container.formatName = 'matroska,webm'; }, 'mov,mp4,m4a,3gp,3g2,mj2', 'matroska,webm'],
      ['exports.container.majorBrand', o => { o.container.majorBrand = 'mp42'; }, 'isom', 'mp42'],
      ['exports.video.codec', o => { o.video.codec = 'hevc'; }, 'h264', 'hevc'],
      ['exports.video.profile', o => { o.video.profile = 'Baseline'; }, 'High', 'Baseline'],
      ['exports.video.fps', o => { o.video.fps = '60/1'; }, '30/1', '60/1'],
      ['exports.video.frames', o => { o.video.frames = 299; }, 300, 299],
      ['exports.video.durationS', o => { o.video.durationS = 10.002; }, 10, 10.002],
      ['exports.audio.codec', o => { o.audio!.codec = 'opus'; }, 'aac', 'opus'],
      ['exports.audio.sampleRate', o => { o.audio!.sampleRate = 48000; }, 44100, 48000],
      ['exports.audio.channels', o => { o.audio!.channels = 1; }, 2, 1],
    ];
    for (const [p, f, expected, actual] of cases) expect(compareFacts(base(), ours(f)), p).toStrictEqual([{ part: 'frame', path: p, expected, actual }]);
  });
  it('the size is one diff however many sides differ', () => {
    expect(compareFacts(base(), ours(o => { o.video.width = 540; o.video.height = 960; }))).toStrictEqual([{ part: 'frame', path: 'exports.video.size', expected: [1080, 1920], actual: [540, 960] }]);
    expect(paths(ours(o => { o.video.height = 1000; }))).toStrictEqual(['exports.video.size']);
  });
  it('the video duration agrees within 1 ms: 0.5 ms either way passes, 2 ms is a diff', () => {
    expect(paths(ours(o => { o.video.durationS = 10.0005; }))).toStrictEqual([]);
    expect(paths(ours(o => { o.video.durationS = 9.9995; }))).toStrictEqual([]);
    expect(paths(ours(o => { o.video.durationS = 9.998; }))).toStrictEqual(['exports.video.durationS']);
  });
  it('audio present vs absent, in both directions, is one diff', () => {
    expect(compareFacts(base(), ours(o => { o.audio = null; }))).toStrictEqual([{ part: 'frame', path: 'exports.audio', expected: 'an audio stream', actual: 'no audio stream' }]);
    const silent = ours(o => { o.audio = null; });
    expect(compareFacts(silent, base())).toStrictEqual([{ part: 'frame', path: 'exports.audio', expected: 'no audio stream', actual: 'an audio stream' }]);
    expect(compareFacts(silent, silent)).toStrictEqual([]);
  });
  it('a field the stored JSON lacks is not compared (major brand, profile, sample rate, channels)', () => {
    const theirs = streamFacts((() => { const p = GOOD(); delete p.format.tags; delete p.streams[0].profile; delete p.streams[1].sample_rate; delete p.streams[1].channels; return p; })(), 'x');
    expect(compareFacts(theirs, ours(o => { o.container.majorBrand = 'mp42'; o.video.profile = 'Main'; o.audio!.sampleRate = 8000; o.audio!.channels = 6; }))).toStrictEqual([]);
    expect(compareFacts(theirs, ours(o => { o.video.codec = 'vp9'; o.audio!.codec = 'mp3'; })).map(d => d.path)).toStrictEqual(['exports.video.codec', 'exports.audio.codec']);
  });
  it('several changed fields give several diffs, in the fixed order', () => {
    expect(paths(ours(o => { o.audio!.channels = 1; o.container.formatName = 'x'; o.video.frames = 1; }))).toStrictEqual(['exports.container.formatName', 'exports.video.frames', 'exports.audio.channels']);
  });
});

describe('(2) compareFacts, the A/V rule on our export (F3): AAC audio ends 0 <= audio − video < 21.4 ms after the video (EX-P05, D54 C-12); the audio starts within 1 frame of the video (ticket l.187)', () => {
  const base = () => streamFacts(GOOD(), 'x');
  const ours = (f: (o: StreamFacts) => void) => { const o = structuredClone(base()); f(o); return o; };
  const END = (actual: number, expected = '0 <= audio − video < 21.4 ms (EX-P05, D54 C-12)') => ({ part: 'frame', path: 'exports.audio.audioMinusVideoMs', expected, actual, note: 'audio end − video end' });
  const START = (actual: number) => ({ part: 'frame', path: 'exports.audio.startOffsetMs', expected: '|audio start − video start| <= 33.333 ms (1 frame, ticket l.187)', actual, note: 'audio start − video start' });
  it('the stored G-02 offset (5.333 ms, RC 5.3 part A) and the edges of the window pass', () => {
    expect(compareFacts(base(), base())).toStrictEqual([]);
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = 10; }))).toStrictEqual([]);                     // 0 ms
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = 10.021399; }))).toStrictEqual([]);              // 21.399 ms
  });
  it('audio that ends 40 ms after the video is a diff', () => {
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = 10.04; }))).toStrictEqual([END(40)]);
  });
  it('audio that ends at 21.4 ms, or 1 ms before the video, is a diff', () => {
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = 10.0214; }))).toStrictEqual([END(21.4)]);
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = 9.999; }))).toStrictEqual([END(-1)]);
  });
  it('audio that starts 2 frames late is a diff (its end is late too)', () => {
    expect(compareFacts(base(), ours(o => { o.audio!.startS = 0.066667; o.audio!.durationS = 10; }))).toStrictEqual([END(66.667), START(66.667)]);
    expect(compareFacts(base(), ours(o => { o.audio!.startS = 0.066667; o.audio!.durationS = 9.94; }))).toStrictEqual([START(66.667)]);
  });
  it('a start 1 frame late, or 1 frame early, passes', () => {
    expect(compareFacts(base(), ours(o => { o.audio!.startS = 0.033333; o.audio!.durationS = 9.98; }))).toStrictEqual([]);
    expect(compareFacts(base(), ours(o => { o.audio!.startS = -0.033333; o.audio!.durationS = 10.038666; }))).toStrictEqual([]);
  });
  it('the offsets are measured from the video start, not from 0', () => {
    expect(compareFacts(base(), ours(o => { o.video.startS = 1; o.audio!.startS = 1; }))).toStrictEqual([]);
    expect(compareFacts(base(), ours(o => { o.video.startS = 1; o.audio!.startS = 1; o.audio!.durationS = 10.04; }))).toStrictEqual([END(40)]);
  });
  it('audio that is not AAC (no AAC encoder, T16a L3 Q-F): |audio − video| <= 1 frame', () => {
    const opus = ours(o => { o.audio!.codec = 'opus'; }), lim = '|audio − video| <= 33.333 ms (1 frame; not AAC: T16a L3, Q-F)';
    expect(compareFacts(opus, ours(o => { o.audio!.codec = 'opus'; o.audio!.durationS = 10.03; }))).toStrictEqual([]);
    expect(compareFacts(opus, ours(o => { o.audio!.codec = 'opus'; o.audio!.durationS = 9.99; }))).toStrictEqual([]);
    expect(compareFacts(opus, ours(o => { o.audio!.codec = 'opus'; o.audio!.durationS = 10.04; }))).toStrictEqual([END(40, lim)]);
  });
  it('our audio without a start or duration is one diff; the stored JSON without them is not compared', () => {
    const missing = { part: 'frame', path: 'exports.audio.avOffset', expected: 'start_time and duration of our audio and video streams', actual: null, note: 'the A/V offset cannot be measured' };
    expect(compareFacts(base(), ours(o => { o.audio!.durationS = null; }))).toStrictEqual([missing]);
    expect(compareFacts(base(), ours(o => { o.video.startS = null; }))).toStrictEqual([missing]);
    expect(compareFacts(ours(o => { o.audio!.startS = null; o.audio!.durationS = null; }), base())).toStrictEqual([]);
  });
  it('avOffsets gives both sides\' numbers for the report', () => {
    expect(avOffsets(base())).toStrictEqual({ audioMinusVideoMs: 5.333, startOffsetMs: 0 });
    expect(avOffsets(ours(o => { o.audio = null; }))).toBeNull();
    expect(avOffsets(ours(o => { o.audio!.startS = null; }))).toBeNull();
  });
});

// ---- (3) compareGoldenExport end to end with the fake exporter.
describe('(3) compareGoldenExport with a fake exporter (self-consistency of the runner, NOT Xapp parity)', () => {
  let root: string, mp4a: string, mp4b: string, pngA: string, pngB: string, ref02: string, ref07: string, n = 0;
  const N02 = 41, N07 = 900;                       // G-02 frames 1..40 are stored; G-07 slot 30 reaches frame 895
  const g02Name = (k: number) => `E-${((k + 0.5) / 30).toFixed(6)}.png`;
  const slots = (() => { const out: { slot: number; frame: number }[] = []; for (let s = 1; s <= 30; s++) for (const o of [16, 17, 30].includes(s) ? [5, 15, 25] : [15]) out.push({ slot: s, frame: 30 * (s - 1) + o }); return out; })();
  const g07Name = (s: number, f: number) => `slot${String(s).padStart(2, '0')}-fx${String(s).padStart(3, '0')}-eff${s}-low-f${f}.png`;
  const outDir = () => path.join(root, `out-${++n}`);
  const copyOf = async (src: string) => { const dir = path.join(root, `ref-${++n}`); await cp(src, dir, { recursive: true }); return dir; };
  const png02 = (frame: number) => path.join(pngA, `${frame}.png`), png07 = (frame: number) => path.join(pngB, `${frame}.png`);
  const c02 = (dir: string, o: Parameters<typeof compareGoldenExport>[2] = {}, doc = docOf('g01-S1-1')) => compareGoldenExport(G02, dir, { media: { S1: mp4a }, exporter: fake(mp4a), ...o })(doc, 'test', outDir());
  const c07 = (dir: string, o: Parameters<typeof compareGoldenExport>[2] = {}, doc = docOf('g07-S3a-1')) => compareGoldenExport(G07, dir, { media: { S3a: mp4b }, exporter: fake(mp4b), ...o })(doc, 'test', outDir());
  const g02Dir = (dir: string) => path.join(dir, 'exports', 'frames'), g07Dir = (dir: string) => path.join(dir, 'frames', 'export-cut');

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'golden-export-'));
    mp4a = path.join(root, 'a.mp4'); mp4b = path.join(root, 'b.mp4'); pngA = path.join(root, 'png-a'); pngB = path.join(root, 'png-b');
    makeMp4(mp4a, N02); makeMp4(mp4b, N07);
    await cutFrames(mp4a, pngA); await cutFrames(mp4b, pngB);
    ref02 = path.join(root, 'ref02'); ref07 = path.join(root, 'ref07');
    await mkdir(g02Dir(ref02), { recursive: true }); await mkdir(g07Dir(ref07), { recursive: true }); await mkdir(path.join(ref07, 'exports'), { recursive: true });
    for (let k = 0; k < 40; k++) await cp(png02(k + 1), path.join(g02Dir(ref02), g02Name(k)));
    for (const { slot, frame } of slots) await cp(png07(frame), path.join(g07Dir(ref07), g07Name(slot, frame)));
    await writeFile(path.join(ref02, 'exports', 'ffprobe.json'), JSON.stringify(probeFile(mp4a)));
    await writeFile(path.join(ref07, 'exports', 'G-07-effects-subset.ffprobe.json'), JSON.stringify(probeFile(mp4b)));
  }, T);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

  it('the test layout itself: 40 G-02 files, 36 G-07 files (30 slots, three of them with three frames)', async () => {
    expect((await readdir(g02Dir(ref02))).length).toBe(40);
    expect((await readdir(g07Dir(ref07))).length).toBe(36);
    expect(slots.length).toBe(36);
  });

  describe('G-02: exports/frames/E-<t>.png at frame centres (k + 0.5) / 30, exports/ffprobe.json', () => {
    it('passes: no diffs, 40 frames scored at SSIM ~ 1, the facts equal, the exporter got the placeholder doc and the media map', async () => {
      const seen: { doc: ProjectDocument; media: Record<string, string> }[] = [];
      const r = await c02(ref02, { exporter: fake(mp4a, seen) }) as { diffs: unknown[]; summary: any };
      expect(r.diffs).toStrictEqual([]);
      expect(r.summary).toMatchObject({ fps: 30, minSsim: MIN_SSIM, stored: 40, scored: 40, failed: 0, file: mp4a, facts: { differ: 0 } });
      expect(r.summary.lowestSsim).toBeGreaterThan(0.99);
      expect(r.summary.rows.map((x: { frame: number }) => x.frame)).toStrictEqual(Array.from({ length: 40 }, (_, k) => k + 1));
      expect(r.summary.media).toStrictEqual([{ name: 'S1', file: path.resolve(mp4a), bytes: expect.any(Number), sha256: expect.stringMatching(/^[0-9a-f]{64}$/), check: 'recorded, not checked (--media)' }]);
      expect(seen).toHaveLength(1);
      expect(seen[0].doc.items[0].metadata!.assetId).toBe('@S1');
      expect(seen[0].media).toStrictEqual({ S1: path.resolve(mp4a) });
    }, T);

    it('a stored PNG off by a frame (frame 6 under frame 5\'s name): exactly one SSIM diff, well under the floor', async () => {
      const dir = await copyOf(ref02), f = path.join(g02Dir(dir), g02Name(4));
      await cp(png02(6), f);
      const r = await c02(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: `exports/frames/${g02Name(4)}.ssim`, expected: `>= ${MIN_SSIM}`, actual: expect.any(Number), note: 'frame 5' }]);
      expect(r.diffs[0].actual as number).toBeLessThan(0.97);
      expect((r.summary as any).failed).toBe(1);
    }, T);

    it('a changed ffprobe field: one diff naming the field', async () => {
      const dir = await copyOf(ref02), p = path.join(dir, 'exports', 'ffprobe.json'), j = JSON.parse(await readFile(p, 'utf8'));
      j.streams.find((s: any) => s.codec_type === 'video').width = 64;
      await writeFile(p, JSON.stringify(j));
      const r = await c02(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'exports.video.size', expected: [64, W], actual: [W, H] }]);
      expect((r.summary as any).facts.differ).toBe(1);
    }, T);

    it('audio that ends late on both sides (N7): facts.differ 0, the A/V rule counted on its own, avOffsetsMs in the summary', async () => {
      const av = path.join(root, `av-${++n}.mp4`);                         // 41 frames (1.367 s) under 1.45 s of AAC: ends >= 80 ms late
      ffmpeg(['-i', mp4a, '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.45', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', av]);
      const dir = await copyOf(ref02);
      await writeFile(path.join(dir, 'exports', 'ffprobe.json'), JSON.stringify(probeFile(av)));
      const r = await c02(dir, { exporter: fake(av) }) as { diffs: { path: string }[]; summary: any }, facts = streamFacts(probeFile(av), 'test');
      expect(r.diffs.map(d => d.path)).toStrictEqual(['exports.audio.audioMinusVideoMs']);
      expect(r.summary.facts).toMatchObject({ differ: 0, avRuleFailures: 1, avOffsetsMs: { stored: avOffsets(facts), ours: avOffsets(facts) } });
      expect(r.summary.facts.avOffsetsMs.ours.audioMinusVideoMs).toBeGreaterThan(40);
    }, T);

    it('a wrong file count: 39 stored frames is the 40 gate; the missing frame is not scored', async () => {
      const dir = await copyOf(ref02);
      await rm(path.join(g02Dir(dir), g02Name(0)));
      const r = await c02(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'exports/frames', expected: '40 stored frames', actual: 39, note: 'RC 5.3 part B item 1' }]);
      expect((r.summary as any).scored).toBe(39);
    }, T);

    it('a frame past the end: E-2.000000.png is frame 60 of our 41 frames; it is named, not scored', async () => {
      const dir = await copyOf(ref02);
      await rm(path.join(g02Dir(dir), g02Name(39)));
      await cp(png02(40), path.join(g02Dir(dir), 'E-2.000000.png'));
      const r = await c02(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'exports/frames/E-2.000000.png', expected: 'frame 60', actual: null, note: 'past the end of our export (41 frames)' }]);
      expect((r.summary as any).scored).toBe(39);
    }, T);

    it('the exporter returns { error }: one diff, the facts and frames are uncompared', async () => {
      const r = await c02(ref02, { exporter: async () => ({ error: 'boom' }) });
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'export', expected: 'a completed export', actual: 'boom', note: 'every stored frame and stream fact is uncompared' }]);
      expect(r.summary).toMatchObject({ stored: 40, export: { error: 'boom' }, rows: [] });
    }, T);

    it('a stored PNG of the wrong size is a size diff, not an SSIM diff', async () => {
      const dir = await copyOf(ref02), f = path.join(g02Dir(dir), g02Name(7)), tmp = path.join(root, `small-${++n}.png`);
      ffmpeg(['-i', f, '-vf', 'scale=16:16', tmp]); await cp(tmp, f);
      const r = await c02(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: `exports/frames/${g02Name(7)}.size`, expected: [W, H], actual: [16, 16] }]);
    }, T);

    it('our export at another size than the document (F13): a size diff, no frame decoded, every row unscored, and the run still returns its report', async () => {
      const odd = path.join(root, `odd-${++n}.mp4`);
      ffmpeg(['-f', 'lavfi', '-i', `nullsrc=s=${W}x${H - 2}:r=30`, '-frames:v', String(N02), '-vf', "geq=lum='mod(60*N,256)':cb=128:cr=128,format=yuv420p", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', odd]);
      const r = await c02(ref02, { exporter: fake(odd) }) as { diffs: unknown[]; summary: any };
      expect(r.diffs).toStrictEqual([
        { part: 'frame', path: 'exports.video.size', expected: [W, H], actual: [W, H - 2] },
        { part: 'frame', path: 'export.size', expected: [W, H], actual: [W, H - 2], note: 'our export is not the document\'s size, so no frame is decoded; every stored frame is uncompared' }]);
      expect(r.summary).toMatchObject({ stored: 40, scored: 0, failed: 0, lowestSsim: null, file: odd });
      expect(r.summary.rows).toHaveLength(40);
      expect(r.summary.rows.every((x: { ssim: unknown }) => x.ssim === null)).toBe(true);
    }, T);

    it('a stored name off the pattern, a missing folder and a missing ffprobe JSON are refused by name', async () => {
      const dir = await copyOf(ref02);
      await cp(png02(1), path.join(g02Dir(dir), 'frame-1.png'));
      await expect(c02(dir)).rejects.toThrow(new Error('exports/frames/frame-1.png: not E-<t>.png with <t> in seconds to 6 decimals (RC 5.3 part B item 1)'));
      const empty = path.join(root, `empty-${++n}`); await mkdir(empty);
      await expect(c02(empty)).rejects.toThrow(new Error(`No exports/frames in ${empty}`));
      const noProbe = await copyOf(ref02); await rm(path.join(noProbe, 'exports', 'ffprobe.json'));
      await expect(c02(noProbe)).rejects.toThrow(new Error(`No exports/ffprobe.json in ${noProbe}`));
    }, T);

    it('--media S2c is refused for G-02 when the comparison is made; an exported state with a gap is refused; a foreign asset is refused', async () => {
      expect(() => compareGoldenExport(G02, ref02, { media: { S2c: 'x' } })).toThrow(new Error('--media S2c: G-02 takes S1=<file>'));
      await expect(c02(ref02, {}, docOf('g01-S1-1', 5000))).rejects.toThrow(/starts with a 5000 ms gap/);
      await expect(c02(ref02, {}, docOf('video_9'))).rejects.toThrow(new Error('Item i1 shows asset video_9; the G-02 export runs S1 only'));
    }, T);

    it('an unused --media is refused; a missing fixture store is refused', async () => {
      await expect(c02(ref02, { media: { S1: mp4a } }, { ...docOf('g01-S1-1'), items: [] })).rejects.toThrow(new Error('--media S1: the exported state has no item of S1'));
      const prev = process.env.CUTFRAME_FIXTURES; delete process.env.CUTFRAME_FIXTURES;
      try { await expect(c02(ref02, { media: {} })).rejects.toThrow(new Error('CUTFRAME_FIXTURES must name the fixture store for S1, or pass --media S1=<file>')); }
      finally { if (prev !== undefined) process.env.CUTFRAME_FIXTURES = prev; }
    }, T);
  });

  describe('G-07: frames/export-cut/slotNN-fxNNN-<effect>-<level>-fNNN.png, exports/G-07-effects-subset.ffprobe.json, the 36 gate', () => {
    it('passes: no diffs, 36 frames scored, slot 16 / 17 / 30 have three frames each', async () => {
      const r = await c07(ref07);
      expect(r.diffs).toStrictEqual([]);
      expect(r.summary).toMatchObject({ stored: 36, scored: 36, failed: 0, facts: { differ: 0 } });
      expect((r.summary as any).lowestSsim).toBeGreaterThan(0.99);
      expect((r.summary as any).rows.filter((x: { label: string }) => x.label.startsWith('slot 16 ')).map((x: { frame: number }) => x.frame)).toStrictEqual([455, 465, 475]);
      expect((r.summary as any).media[0].name).toBe('S3a');
    }, T);

    it('a stored PNG off by a frame: exactly one SSIM diff, with the slot label in its note', async () => {
      const dir = await copyOf(ref07), name = g07Name(5, 135);
      await cp(png07(136), path.join(g07Dir(dir), name));
      const r = await c07(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: `frames/export-cut/${name}.ssim`, expected: `>= ${MIN_SSIM}`, actual: expect.any(Number), note: 'frame 135, slot 5 fx005-eff5-low' }]);
      expect(r.diffs[0].actual as number).toBeLessThan(0.97);
    }, T);

    it('a changed ffprobe field: one diff naming the field', async () => {
      const dir = await copyOf(ref07), p = path.join(dir, 'exports', 'G-07-effects-subset.ffprobe.json'), j = JSON.parse(await readFile(p, 'utf8'));
      j.streams.find((s: any) => s.codec_type === 'video').nb_read_frames = '899';
      await writeFile(p, JSON.stringify(j));
      const r = await c07(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'exports.video.frames', expected: 899, actual: N07 }]);
    }, T);

    it('a wrong file count: 35 stored frames is the 36 gate', async () => {
      const dir = await copyOf(ref07);
      await rm(path.join(g07Dir(dir), g07Name(1, 15)));
      const r = await c07(dir);
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'frames/export-cut', expected: '36 stored frames', actual: 35, note: 'RC 5.3 part B item 1' }]);
    }, T);

    it('a frame outside its slot is a diff, and one past the end of our export is named too', async () => {
      const dir = await copyOf(ref07), old = g07Name(30, 885), bad = 'slot30-fx030-eff30-low-f905.png';
      await rm(path.join(g07Dir(dir), old));
      await cp(png07(885), path.join(g07Dir(dir), bad));
      const r = await c07(dir);
      expect(r.diffs).toStrictEqual([
        { part: 'frame', path: `frames/export-cut/${bad}`, expected: 'a frame of slot 30, 870–899', actual: 905, note: 'the name\'s frame is outside its slot (RC 5.3 part B item 3)' },
        { part: 'frame', path: `frames/export-cut/${bad}`, expected: 'frame 905', actual: null, note: `past the end of our export (${N07} frames)` }]);
    }, T);

    it('the exporter returns { error }: one diff', async () => {
      const r = await c07(ref07, { exporter: async () => ({ error: { code: 'X' } }) });
      expect(r.diffs).toStrictEqual([{ part: 'frame', path: 'export', expected: 'a completed export', actual: { code: 'X' }, note: 'every stored frame and stream fact is uncompared' }]);
    }, T);

    it('--media S1 is refused for G-07 (S3a, S3b or S3c only)', () => {
      expect(() => compareGoldenExport(G07, ref07, { media: { S1: 'x' } })).toThrow(new Error('--media S1: G-07 takes S3a=<file>, S3b=<file>, S3c=<file>'));
    });
  });

  describe('the media', () => {
    it('withPlaceholders: the replay\'s asset ids become @<fixture>; the input is untouched; another asset is refused', () => {
      const doc = docOf('g01-S1-7'), r = withPlaceholders(G02, doc);
      expect(r.used).toStrictEqual(['S1']);
      expect(r.doc.items[0].metadata!.assetId).toBe('@S1');
      expect(doc.items[0].metadata!.assetId).toBe('g01-S1-7');
      expect(withPlaceholders(G07, docOf('g07-S3c-2')).used).toStrictEqual(['S3c']);
      expect(() => withPlaceholders(G07, docOf('g01-S1-7'))).toThrow(new Error('Item i1 shows asset g01-S1-7; the G-07 export runs S3a, S3b, S3c only'));
    });
    it('mediaFiles with --media files needs no store; with an unused key it refuses', async () => {
      const r = await mediaFiles(G02, ['S1'], { S1: mp4a }, undefined);
      expect(r.files).toStrictEqual({ S1: path.resolve(mp4a) });
      await expect(mediaFiles(G07, ['S3a'], { S3b: mp4a }, undefined)).rejects.toThrow(new Error('--media S3b: the exported state has no item of S3b'));
    });
    it('every spec.store path is a relative in manifestFiles(fixtures/Cutframe test fixtures (C).md)', async () => {
      const relatives = new Set(manifestFiles(await readFile('fixtures/Cutframe test fixtures (C).md', 'utf8')).map(f => f.relative));
      for (const spec of [G02, G07]) for (const [name, rel] of Object.entries(spec.store)) expect(relatives.has(rel), `${spec.golden} ${name}: ${rel}`).toBe(true);
    });
  });
});

// ---- (4) the hook: runG02 / runG07 with a stub GoldenExport.
describe('(4) the `export` option of runG02 / runG07: where the state is taken, the step, report.export, report.status', () => {
  let root: string, n = 0;
  const stub = (diffs: { part: 'frame'; path: string; expected?: number; actual?: number }[] = []) => {
    const calls: { doc: ProjectDocument; at: string; out: string }[] = [];
    const ex: GoldenExport = async (doc, at, out) => { calls.push({ doc, at, out }); return { diffs: diffs as never, summary: { stubbed: true, fps: 30 } }; };
    return { ex, calls };
  };
  const out = () => path.join(root, `out-${++n}`);
  const OPACITY = (doc: ProjectDocument) => ((keyframesBlock(doc.items[0]).keyframes as any).opacity.keyframeCount as number);
  const DIFF = { part: 'frame' as const, path: 'exports/frames/E-0.016667.png.ssim', expected: 0.98, actual: 0.5 };
  // an inline step (after K11 the opacity curve has 6 keyframes; this replaces it by 1)
  const X2 = { id: 'X2', tool: 'writeKeyframes', input: { itemId: 'clip-1', payload: { opacity: { replace: [{ time: 2, value: 0.3 }] } } } };
  const EXPORT = { id: 'X1', tool: 'exportProject', input: {} };
  let s02: Awaited<ReturnType<typeof writeSyntheticG02>>, d02: string, s07: Awaited<ReturnType<typeof writeSyntheticG07>>, d07: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'golden-hook-'));
    d02 = path.join(root, 'ref02'); d07 = path.join(root, 'ref07');
    s02 = await writeSyntheticG02(d02); s07 = await writeSyntheticG07(d07);
  }, T);
  afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });
  const g02 = (calls: unknown[][], export_?: GoldenExport) => runG02(d02, { ...s02, calls: calls as never, output: out(), export: export_ }) as Promise<any>;
  const g07 = (calls: unknown[][], export_?: GoldenExport) => runG07(d07, { ...s07, calls: calls as never, output: out(), export: export_ }) as Promise<any>;
  const steps02 = () => s02.calls[0] as string[], steps07 = () => s07.calls[0] as string[];

  describe('G-02', () => {
    it('without `export` the report is as before: the export is named in notCompared, E01 is uncompared, no report.export', async () => {
      const r = await g02(s02.calls);
      expect(r.export).toBeUndefined();
      expect(r.notCompared).toContain('the export frames exports/frames/E-<t>.png and exports/ffprobe.json (T16, --export)');
      expect(r.summary).toMatch(/uncompared \(T15 frames, T16 export, or the tool's owning ticket\)$/);
      const e01 = r.parts[0].steps.find((s: any) => s.id === 'E01');
      expect(e01).toMatchObject({ status: 'uncompared', compared: [] });
      expect(e01.note).toMatch(/not replayed: 'exportProject' is not a direct-call tool \(T16 compares it\)/);
    }, T);

    it('with an exportProject step: the doc is taken AT that step, the step passes, report.export is filled, the summary and notCompared say so', async () => {
      const { ex, calls } = stub();
      const at = steps02().indexOf('R02') + 1, mixed = [...steps02().slice(0, at), EXPORT, X2, ...steps02().slice(at)];
      const output = out(), r = await runG02(d02, { ...s02, calls: [mixed] as never, output, export: ex }) as any;
      expect(calls).toHaveLength(1);
      expect(calls[0].at).toBe('step X1 (exportProject)');
      expect(calls[0].out).toBe(await realpath(output));                    // the report directory, where report.json is written
      expect(await readdir(calls[0].out)).toContain('report.json');
      expect(OPACITY(calls[0].doc)).toBe(6);              // before X2 replaced the curve by one keyframe
      const step = r.parts[0].steps.find((s: any) => s.id === 'X1');
      expect(step).toMatchObject({ tool: 'exportProject', status: 'passed', compared: ['export'], diffs: [] });
      expect(r.export).toStrictEqual({ at: 'step X1 (exportProject)', status: 'passed', diffs: [], stubbed: true, fps: 30 });
      expect(r.summary).toMatch(/; export at step X1 \(exportProject\): passed$/);
      expect(r.notCompared).not.toContain('exports/ffprobe.json');
      expect(r.status).not.toBe('failed');
    }, T);

    it('the stored E01 exportProject step is the exported one when the calls have no inline one (taken at E01, the end here)', async () => {
      const { ex, calls } = stub();
      const r = await g02(s02.calls, ex);
      expect(calls[0].at).toBe('step E01 (exportProject)');
      expect(r.parts[0].steps.find((s: any) => s.id === 'E01')).toMatchObject({ status: 'passed', compared: ['export'] });
    }, T);

    it('diffs from the export fail that step and the report; the diffs are in the step and in report.export', async () => {
      const { ex } = stub([DIFF]);
      const r = await g02(s02.calls, ex);
      const step = r.parts[0].steps.find((s: any) => s.id === 'E01');
      expect(step).toMatchObject({ status: 'failed', compared: ['export'], diffs: [DIFF] });
      expect(r.status).toBe('failed');
      expect(r.failed).toBe(1);
      expect(r.export).toStrictEqual({ at: 'step E01 (exportProject)', status: 'failed', diffs: [DIFF], stubbed: true, fps: 30 });
      expect(r.summary).toMatch(/; export at step E01 \(exportProject\): 1 difference\(s\)$/);
    }, T);

    it('no exportProject step: the doc is taken at the end of the replay, and diffs alone make the report failed', async () => {
      const { ex, calls } = stub([DIFF]);
      const calls1 = [[...steps02().filter(s => s !== 'E01'), X2]];
      const r = await g02(calls1, ex);
      expect(calls[0].at).toBe('the end of the replay (no exportProject step)');
      expect(OPACITY(calls[0].doc)).toBe(1);              // X2 ran before the export
      expect(r.parts[0].steps.some((s: any) => s.tool === 'exportProject')).toBe(false);
      expect(r.failed).toBe(0);
      expect(r.status).toBe('failed');
      expect(r.export).toMatchObject({ at: 'the end of the replay (no exportProject step)', status: 'failed', diffs: [DIFF] });
    }, T);
  });

  describe('G-07', () => {
    const FX = (doc: ProjectDocument) => (doc.items[0] as unknown as { effects?: unknown[] }).effects?.length ?? 0;
    it('without `export` the report is as before: the export is named in notCompared, no report.export', async () => {
      const r = await g07(s07.calls);
      expect(r.export).toBeUndefined();
      expect(r.notCompared).toContain('frames/export-cut/ and exports/ (T16, --export)');
      expect(r.summary).toContain('T16 export');
    }, T);

    it('with an inline exportProject step after E04: the doc is taken at that step (two effects), not at the end', async () => {
      const { ex, calls } = stub();
      const at = steps07().indexOf('E04') + 1, mixed = [...steps07().slice(0, at), EXPORT, ...steps07().slice(at)];
      const r = await g07([mixed], ex);
      expect(calls[0].at).toBe('step X1 (exportProject)');
      expect(FX(calls[0].doc)).toBe(2);
      expect(r.parts[0].steps.find((s: any) => s.id === 'X1')).toMatchObject({ status: 'passed', compared: ['export'], diffs: [] });
      expect(r.export).toStrictEqual({ at: 'step X1 (exportProject)', status: 'passed', diffs: [], stubbed: true, fps: 30 });
      expect(r.summary).toMatch(/; export at step X1 \(exportProject\): passed$/);
      expect(r.notCompared).not.toContain('exports/ (T16');
    }, T);

    it('no exportProject step: the doc is taken at the end of the replay (all seven effects); diffs make the report failed', async () => {
      const { ex, calls } = stub([DIFF]);
      const r = await g07(s07.calls, ex);
      expect(calls[0].at).toBe('the end of the replay (no exportProject step)');
      expect(FX(calls[0].doc)).toBeGreaterThan(2);
      expect(r.status).toBe('failed');
      expect(r.export).toMatchObject({ at: 'the end of the replay (no exportProject step)', status: 'failed', diffs: [DIFF] });
      expect(r.summary).toMatch(/; export at the end of the replay \(no exportProject step\): 1 difference\(s\)$/);
    }, T);

    it('an exportProject step with diffs fails that step', async () => {
      const { ex } = stub([DIFF]);
      const r = await g07([[...steps07(), EXPORT]], ex);
      expect(r.parts[0].steps.find((s: any) => s.id === 'X1')).toMatchObject({ status: 'failed', compared: ['export'], diffs: [DIFF] });
      expect(r.status).toBe('failed');
    }, T);
  });
});

// ---- (5) CLI refusals.
describe('(5) CLI refusals (stderr text; the arguments are checked before any file is read)', () => {
  const base = (golden: string) => ['--golden', golden, '--xapp-ref', 'nowhere', '--calls', 'nowhere.json', '--assets', 'nowhere.json', '--tool-field', 'tool', '--input-field', 'input'];
  const cli = async (golden: string, extra: string[]) => {
    try { await run(process.execPath, [TSX, 'parity/cli.ts', ...base(golden), ...extra], { encoding: 'utf8', timeout: 180_000 }); return { code: 0, stderr: '' }; }
    catch (e) { const x = e as { code?: number; stderr?: string }; return { code: x.code ?? 1, stderr: String(x.stderr ?? '') }; }
  };
  const cases: [string, string, string[], RegExp][] = [
    ['G-02 --frame-name is a G-08 option', 'G-02', ['--export', '--frame-name', '^E-(\\d+)\\.png$'], /--frame-name: G-08 options \(G-02 and G-07 take --export \[--media <fixture>=<file>\]\)/],
    ['G-02 --windows', 'G-02', ['--export', '--windows', 'start=a,length=b,label=c,unit=s'], /--windows: G-08 options \(G-02 and G-07 take --export/],
    ['G-02 --export-ffprobe', 'G-02', ['--export', '--export-ffprobe', 'f.json'], /--export-ffprobe: G-08 options \(G-02 and G-07 take --export/],
    ['G-02 all three are named', 'G-02', ['--export', '--frame-name', 'x', '--windows', 'y', '--export-ffprobe', 'z'], /--frame-name, --windows, --export-ffprobe: G-08 options/],
    ['G-07 --windows is a G-08 option too', 'G-07', ['--export', '--windows', 'start=a,length=b,label=c,unit=s'], /--windows: G-08 options/],
    ['G-02 --media without --export', 'G-02', ['--media', 'S1=a.mp4'], /--media is only used with --export/],
    ['G-07 --media without --export', 'G-07', ['--media', 'S3a=a.png'], /--media is only used with --export/],
    ['G-02 --media S2c is a G-08 fixture', 'G-02', ['--export', '--media', 'S2c=x'], /--media takes S1=<file> for G-02/],
    ['G-07 --media S1 is not an S3 still', 'G-07', ['--export', '--media', 'S1=x'], /--media takes S3a=<file> or S3b=<file> or S3c=<file> for G-07/],
    ['G-02 --media without a fixture name', 'G-02', ['--export', '--media', 'x.mp4'], /--media takes S1=<file> for G-02/],
    ['G-02 --media S1 twice', 'G-02', ['--export', '--media', 'S1=a.mp4', '--media', 'S1=b.mp4'], /--media S1 is given twice/],
    ['G-07 --media S3a twice', 'G-07', ['--export', '--media', 'S3a=a.png', '--media', 'S3a=b.png'], /--media S3a is given twice/],
  ];
  it('every refusal exits non-zero with its message', async () => {
    const results = await Promise.all(cases.map(([, golden, extra]) => cli(golden, extra)));
    results.forEach((r, i) => { expect(r.code, cases[i][0]).not.toBe(0); expect(r.stderr, cases[i][0]).toMatch(cases[i][3]); });
  }, T);
});
