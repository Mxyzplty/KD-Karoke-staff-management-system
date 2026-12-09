// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (plan row A11): the self-check of lane R's OT-6 export runner, parity/t16-ot6-export.ts. Five parts:
//   (1) the arguments: parseArgs refusals (exit code 2) and checkPaths' overlap rule (--out may not hold or sit in --ref / --boxes);
//       the store fonts are manifest-checked (a different or missing file is a usage error); a throw after the export writes
//       report.json 'uncompared' (exit 2);
//   (2) the pure measurements on synthetic RGBA frames: psnr, grown, captionInkBox (< 50 px: no box), nearWhite / headingMask,
//       boxOffset, shownFrames, givenBoxes;
//   (3) compareFrames end to end with in-memory frame sources: identical sides pass, a caption moved 6 px fails caption-box, a caption
//       on a frame outside its window fails caption-frames, --boxes caption values (right / bottom exclusive) are used in place of
//       the measured ones and its heading entries are not, a --ref heading outside its window fails heading-frames-ref, a --ref
//       caption outside its window fails caption-frames-ref; --boxes must cover exactly the caption frames; with two captions whose
//       regions overlap, the displayed caption's ink is not counted as the other caption (D131) and a stale caption still fails,
//       on part of the other caption's window or through all of it, both mirrors (D135);
//   (4) parseEbur128 on a summary in ffmpeg's printed shape; the loudness gate (true peak reported, never a runner failure);
//   (5) ot6Document and ot6Layout from the in-repo OT-6 fixture with made-up source lengths.
// Synthetic only: no browser, no fixture store, no stored Xapp export, no derived folder. This proves the runner is self-consistent,
// NOT Xapp parity.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { boxOffset, captionBox, captionInkBox, checkBoxesCoverage, checkPaths, compareFrames, exitCodeOf, givenBoxes, grown, guarded, headingMask, loudnessFailures, nearWhite,
  ot6Document, ot6Layout, parseArgs, parseEbur128, psnr, shownFrames, storeFontFiles, uncompared, UsageError, type FrameSource, type Ot6Layout } from '../parity/t16-ot6-export';
import { OT6_FIXTURE } from '../parity/ot6-fade';

const REPO = path.resolve(__dirname, '..');

// ---- (1) arguments --------------------------------------------------------------------------------------------------------------
describe('parseArgs and checkPaths', () => {
  it('reads every flag and needs --ref and --out', () => {
    expect(parseArgs(['--ref', 'a.mp4', '--out', 'o'])).toEqual({ ref: 'a.mp4', out: 'o' });
    expect(parseArgs(['--out', 'o', '--ref', 'a.mp4', '--boxes', 'b.json', '--store', 's', '--port', '5199'])).toEqual({ ref: 'a.mp4', out: 'o', boxes: 'b.json', store: 's', port: 5199 });
  });
  it.each([
    [['--ref', 'a.mp4'], /--ref and --out are required/],
    [['--ref', 'a.mp4', '--out', 'o', '--frames', '3'], /Unknown argument --frames/],
    [['--ref', 'a.mp4', '--ref', 'b.mp4', '--out', 'o'], /--ref is given twice/],
    [['--ref', '--out', 'o'], /--ref needs a value/],
    [['--ref', 'a.mp4', '--out'], /--out needs a value/],
    [['--ref', 'a.mp4', '--out', 'o', '--port', 'x'], /--port x is not a port number/],
  ])('refuses %j with exit code 2', (argv, message) => {
    let error: unknown;
    try { parseArgs(argv); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).exitCode).toBe(2);
    expect((error as Error).message).toMatch(message);
  });

  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 't16-ot6-args-'));
    await mkdir(path.join(dir, 'in'));
    await writeFile(path.join(dir, 'in', 'ref.mp4'), 'not a video');
    await writeFile(path.join(dir, 'in', 'boxes.json'), '{}');
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));
  it('refuses an --out that holds --ref or --boxes, and a missing input', async () => {
    const ref = path.join(dir, 'in', 'ref.mp4'), boxes = path.join(dir, 'in', 'boxes.json'), ref2 = path.join(dir, 'ref2.mp4');
    await writeFile(ref2, 'not a video');
    await expect(checkPaths({ ref, out: path.join(dir, 'in') })).rejects.toThrow(/--out and --ref overlap/);
    await expect(checkPaths({ ref, out: dir })).rejects.toThrow(/--out and --ref overlap/);
    await expect(checkPaths({ ref: ref2, boxes, out: path.join(dir, 'in') })).rejects.toThrow(/--out and --boxes overlap/);
    await expect(checkPaths({ ref: path.join(dir, 'missing.mp4'), out: path.join(dir, 'out') })).rejects.toThrow(/--ref .* does not exist/);
    await expect(checkPaths({ ref, boxes: path.join(dir, 'missing.json'), out: path.join(dir, 'out') })).rejects.toBeInstanceOf(UsageError);
    const ok = await checkPaths({ ref, boxes, out: path.join(dir, 'out') });
    expect(ok.ref).toBe(await realpath(ref));
    expect(ok.boxes).toBe(await realpath(boxes));
    expect(path.basename(ok.out)).toBe('out');
  });
  it('store fonts: a file that differs from the fixture manifest, or is missing, is a usage error naming it', async () => {
    const store = path.join(dir, 'store');
    await mkdir(path.join(store, 'fonts'), { recursive: true });
    await expect(storeFontFiles(store)).rejects.toThrow(/OpenSans-Regular\.ttf cannot be used: Fixture missing: fonts\/OpenSans-Regular\.ttf/);
    await writeFile(path.join(store, 'fonts', 'OpenSans-Regular.ttf'), 'not the manifest font');
    await writeFile(path.join(store, 'fonts', 'OpenSans-Bold.ttf'), 'not the manifest font');
    const error = await storeFontFiles(store).catch(e => e);
    expect(error).toBeInstanceOf(UsageError);
    expect((error as UsageError).exitCode).toBe(2);
    expect((error as Error).message).toMatch(/OpenSans-Regular\.ttf cannot be used: Fixture mismatch: fonts\/OpenSans-Regular\.ttf/);
  });
  it('a throw after the export writes report.json with status uncompared, the export file and the error (exit 2); a stage that returns passes through', async () => {
    const out = path.join(dir, 'report-out'), base = { version: 1, ref: 'r.mp4' };
    await mkdir(out);
    const partial = [{ check: 'stream', expected: 1, actual: 2 }];
    const r = await guarded(out, base, { file: 'o/export/full.mp4', codec: 'avc1' }, partial, async () => { throw Error('Frame 7 did not decode on our side'); });
    expect(r).toEqual({ report: { version: 1, ref: 'r.mp4', status: 'uncompared', export: { file: 'o/export/full.mp4', codec: 'avc1', error: 'Frame 7 did not decode on our side' }, failures: partial } });
    expect(JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'))).toEqual((r as { report: unknown }).report);
    expect(exitCodeOf((r as { report: Record<string, never> }).report)).toBe(2);
    const routed = await guarded(out, base, {}, [], async () => { throw Error('The store-font routes were not installed on the export browser'); });
    expect(JSON.parse(await readFile(path.join(out, 'report.json'), 'utf8'))).toMatchObject({ status: 'uncompared', export: { error: expect.stringMatching(/routes were not installed/) }, failures: [] });
    expect('report' in routed).toBe(true);
    expect(await guarded(out, base, {}, [], async () => 5)).toEqual({ value: 5 });
    expect(await uncompared(out, base, { error: { code: 'EXPORT_FAILED' } })).toMatchObject({ status: 'uncompared', export: { error: { code: 'EXPORT_FAILED' } } });
    expect([exitCodeOf({ status: 'passed' }), exitCodeOf({ status: 'failed' }), exitCodeOf({ status: 'uncompared' })]).toEqual([0, 1, 2]);
  });
});

// ---- synthetic frames -----------------------------------------------------------------------------------------------------------
const W = 64, H = 48;
const blank = (v = 0) => { const f = new Uint8Array(W * H * 4).fill(v); for (let i = 3; i < f.length; i += 4) f[i] = 255; return f; };
/** Paints [x0, x1) × [y0, y1) with one RGB colour. */
function paint(f: Uint8Array, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; f[i] = rgb[0]; f[i + 1] = rgb[1]; f[i + 2] = rgb[2]; }
  return f;
}
const WHITE: [number, number, number] = [255, 255, 255];

// ---- (2) pure measurements -----------------------------------------------------------------------------------------------------
describe('the measurements', () => {
  it('psnr: identical frames are Infinity, a uniform error of 16 is 10·log10(255² / 256) dB, alpha is ignored', () => {
    const a = blank(100), b = blank(116), c = blank(100);
    expect(psnr(a, c)).toBe(Infinity);
    expect(psnr(a, b)).toBeCloseTo(10 * Math.log10(255 * 255 / 256), 9);
    for (let i = 3; i < c.length; i += 4) c[i] = 0;
    expect(psnr(a, c)).toBe(Infinity);
  });
  it('grown: 24 px each side, clipped to the frame', () => {
    expect(grown({ x: 30, y: 30, width: 10, height: 5 }, 1080, 1920)).toEqual({ x0: 6, y0: 6, x1: 64, y1: 59 });
    expect(grown({ x: 10, y: 10, width: 40, height: 30 }, W, H)).toEqual({ x0: 0, y0: 0, x1: W, y1: H });
    expect(grown({ x: 0.5, y: 1.5, width: 2, height: 2 }, 100, 100, 0)).toEqual({ x0: 0, y0: 1, x1: 3, y1: 4 });
  });
  it('captionInkBox: any channel >= 128 counts, inclusive edges, fewer than 50 pixels is no box', () => {
    const r = { x0: 0, y0: 0, x1: W, y1: H };
    expect(captionInkBox(paint(blank(), 10, 20, 20, 25, [128, 0, 0]), W, r)).toEqual({ left: 10, top: 20, right: 19, bottom: 24 });   // 50 px
    expect(captionInkBox(paint(blank(), 10, 20, 17, 27, [0, 0, 200]), W, r)).toBeNull();                                          // 49 px
    expect(captionInkBox(paint(blank(), 10, 20, 20, 25, [127, 127, 127]), W, r)).toBeNull();
    expect(captionInkBox(paint(blank(), 10, 20, 20, 25, WHITE), W, { x0: 30, y0: 0, x1: W, y1: H })).toBeNull();                 // outside the region
  });
  it('nearWhite and headingMask: the time mask, its box and presence per frame', () => {
    const r = { x0: 8, y0: 8, x1: 40, y1: 40 };
    const on = () => paint(blank(), 10, 12, 30, 20, WHITE);
    expect(nearWhite(paint(blank(), 10, 12, 11, 13, [255, 255, 199]), W, r).reduce((s, v) => s + v, 0)).toBe(0);
    // 100 shown frames: 98 with the text, 2 without; a stray white pixel on one frame never joins the mask. Frames 100–101: absent.
    const frames = Array.from({ length: 102 }, (_, f) => f < 98 ? on() : blank()).map(f => nearWhite(f, W, r));
    const stray = paint(on(), 35, 35, 36, 36, WHITE); frames[5] = nearWhite(stray, W, r);
    const m = headingMask(frames, Array.from({ length: 100 }, (_, f) => f), r);
    expect(m.box).toEqual({ left: 10, top: 12, right: 29, bottom: 19 });
    expect(m.pixels).toBe(20 * 8);
    expect(m.present.slice(0, 98).every(Boolean)).toBe(true);
    expect(m.present.slice(98)).toEqual([false, false, false, false]);
    // 97 of 100 is under 98 %: an empty mask, no box, absent everywhere.
    const thin = headingMask(frames.map((f, k) => k === 97 ? nearWhite(blank(), W, r) : f), Array.from({ length: 100 }, (_, f) => f), r);
    expect(thin).toEqual({ box: null, present: frames.map(() => false), pixels: 0 });
  });
  it('headingMask presence needs 99 % of the mask near-white', () => {
    const r = { x0: 0, y0: 0, x1: W, y1: H }, full = nearWhite(paint(blank(), 0, 0, 10, 10, WHITE), W, r);   // 100 mask px
    const m = headingMask([full, full, nearWhite(paint(blank(), 0, 0, 10, 10, WHITE).fill(0, 0, 4), W, r), nearWhite(paint(paint(blank(), 0, 0, 10, 10, WHITE), 0, 0, 2, 1, [0, 0, 0]), W, r)], [0, 1], r);
    expect(m.pixels).toBe(100);
    expect(m.present).toEqual([true, true, true, false]);   // 99 of 100 on: present; 98 of 100: absent
  });
  it('boxOffset is the largest edge difference; shownFrames is [ceil(fps·from), ceil(fps·to) − 1]', () => {
    expect(boxOffset({ left: 1, top: 2, right: 3, bottom: 4 }, { left: 1, top: 7, right: 0, bottom: 4 })).toBe(5);
    expect(shownFrames({ from: 0, to: 5000 }, 30)).toEqual([0, 149]);
    expect(shownFrames({ from: 2960, to: 4840 }, 30)).toEqual([89, 145]);
    expect(shownFrames({ from: 7457.236, to: 9177.236 }, 30)).toEqual([224, 275]);
  });
  it('givenBoxes reads caption frame → [left, top, right, bottom, n] (right / bottom exclusive, n ignored), never heading, and refuses other shapes by name', () => {
    const g = givenBoxes({ heading: { 0: [1, 2, 3, 4, 9], x: 'not read' }, caption: { 89: [5, 6, 8, 9, 60] } }, 'b.json');
    expect(g.caption.get(89)).toEqual({ left: 5, top: 6, right: 7, bottom: 8 });
    expect(Object.keys(g)).toEqual(['caption']);
    expect(() => givenBoxes({ heading: {} }, 'b.json')).toThrow(/b\.json has no 'caption' object/);
    expect(() => givenBoxes({ caption: { x: [1, 2, 3, 4, 60] } }, 'b.json')).toThrow(/caption entry 'x'/);
    expect(() => givenBoxes({ caption: { 1: [1, 2, 3] } }, 'b.json')).toThrow(/caption entry '1'/);
    expect(() => givenBoxes({ caption: { 1: [1, 2, 3] } }, 'b.json')).toThrow(UsageError);
  });
});

// ---- (3) compareFrames ---------------------------------------------------------------------------------------------------------
describe('compareFrames with in-memory sides', () => {
  // 12 frames; heading shown 0–5 at [4, 24) × [4, 12); one caption shown 6–9 at [20, 44) × [30, 36). The regions are grown 8 px, not
  // 24, so that on a 64 × 48 frame the caption region (12–52 × 22–44) misses the heading and the heading region (0–32 × 0–20) misses the caption.
  const L: Ot6Layout = { width: W, height: H, frames: 12, heading: { region: grown({ x: 4, y: 4, width: 20, height: 8 }, W, H, 8), shown: [0, 5] },
    captions: [{ id: 'cap', region: grown({ x: 20, y: 30, width: 24, height: 6 }, W, H, 8), shown: [6, 9] }] };
  const frame = (f: number, o: { capDx?: number; capOn?: (f: number) => boolean; headOn?: (f: number) => boolean } = {}) => {
    const img = blank(10);
    if ((o.headOn ?? (g => g <= 5))(f)) paint(img, 4, 4, 24, 12, WHITE);
    if ((o.capOn ?? (g => g >= 6 && g <= 9))(f)) paint(img, 20 + (o.capDx ?? 0), 30, 44 + (o.capDx ?? 0), 36, [200, 200, 200]);
    return img;
  };
  const source = (o: Parameters<typeof frame>[1] = {}): FrameSource => list => new Map(list.map(f => [f, frame(f, o)]));

  it('identical sides: no failures, SSIM 1, PSNR identical, offsets 0', () => {
    const r = compareFrames(L, source(), source(), undefined, 5);
    expect(r.failures).toEqual([]);
    expect(r.rows.map(x => x.frame)).toEqual(Array.from({ length: 12 }, (_, f) => f));
    expect(r.lowestSsim).toBeCloseTo(1, 6);
    expect(r.lowestPsnrDb).toBeNull();
    expect(r.items.cap).toMatchObject({ shownFrames: [6, 9], scoredFrames: 4, maxOffsetPx: 0 });
    expect(r.items['o1-text']).toMatchObject({ shownFrames: [0, 5], scoredFrames: 6, maxOffsetPx: 0, oursBox: { left: 4, top: 4, right: 23, bottom: 11 } });
  });
  it('a caption 6 px off on our side fails caption-box on each shown frame (gate 4 px); 4 px passes', () => {
    const six = compareFrames(L, source({ capDx: 6 }), source(), undefined, 5);
    expect(six.failures.filter(f => f.check === 'caption-box').map(f => [f.frame, f.actual])).toEqual([[6, 6], [7, 6], [8, 6], [9, 6]]);
    const four = compareFrames(L, source({ capDx: 4 }), source(), undefined, 5);
    expect(four.failures.filter(f => f.check.startsWith('caption'))).toEqual([]);
    expect(four.items.cap).toMatchObject({ maxOffsetPx: 4 });
  });
  it('a caption on a frame outside its window on our side fails caption-frames there', () => {
    const r = compareFrames(L, source({ capOn: f => f >= 6 && f <= 10 }), source(), undefined, 5);
    expect(r.failures.filter(f => f.check === 'caption-frames').map(f => f.frame)).toEqual([10]);
  });
  it('--boxes caption values replace the measured ones (exclusive right / bottom); its heading entries are ignored', () => {
    // Inclusive [26, 30, 49, 35] is the measured caption [20, 30, 43, 35] moved 6 px; the file's heading entries are far off and unused.
    const heading = Object.fromEntries([0, 1, 2, 3, 4, 5, 40].map(f => [f, [30, 30, 60, 40, 500]])), caption = Object.fromEntries([6, 7, 8, 9].map(f => [f, [26, 30, 50, 36, 144]]));
    const r = compareFrames(L, source(), source(), givenBoxes({ heading, caption }, 'given'), 5);
    expect(r.items.cap).toMatchObject({ maxOffsetPx: 6, methodCheckMaxOffsetPx: 6 });
    expect(r.items['o1-text']).toMatchObject({ scoredFrames: 6, maxOffsetPx: 0 });
    expect(r.items['o1-text']).not.toHaveProperty('methodCheckMaxOffsetPx');
    expect(r.failures.filter(f => f.check === 'caption-box')).toHaveLength(4);
    expect(r.failures.filter(f => f.check.startsWith('heading'))).toEqual([]);
  });
  it('the heading must be present on its shown frames and absent after them on the --ref side too', () => {
    const r = compareFrames(L, source(), source({ headOn: f => f <= 6 }), undefined, 5);
    expect(r.failures.filter(f => f.check === 'heading-frames-ref').map(f => f.frame)).toEqual([6]);
    expect(r.failures.filter(f => f.check === 'heading-frames' || f.check === 'heading-box')).toEqual([]);
  });
  it('a caption on a frame outside its window on the --ref side fails caption-frames-ref there, and one missing from a shown frame too', () => {
    const r = compareFrames(L, source(), source({ capOn: f => f >= 7 && f <= 10 }), undefined, 5);
    expect(r.failures.filter(f => f.check === 'caption-frames-ref').map(f => f.frame)).toEqual([6, 10]);
    expect(r.failures.filter(f => f.check === 'caption-frames')).toEqual([]);
  });
  it('--boxes must give exactly the caption frames: a missing or an extra frame is a usage error that names counts, never values', () => {
    const caption = (frames: number[]) => givenBoxes({ caption: Object.fromEntries(frames.map(f => [f, [26, 30, 50, 36, 144]])) }, 'given');
    expect(() => checkBoxesCoverage(caption([6, 7, 8, 9]), L, '--boxes')).not.toThrow();
    for (const [frames, message] of [[[6, 7, 9], /has 3 caption frames, 4 expected \(4\): 1 missing, 0 outside/], [[6, 7, 8, 9, 11], /has 5 caption frames, 4 expected \(4\): 0 missing, 1 outside/]] as const) {
      const error = (() => { try { checkBoxesCoverage(caption([...frames]), L, '--boxes'); } catch (e) { return e; } })();
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(message);
      expect((error as Error).message).not.toMatch(/26|30|50|36|144|11/);
    }
  });
  it('a side that does not decode a frame is an error, not a pass', () => {
    const short: FrameSource = list => new Map(list.filter(f => f !== 7).map(f => [f, frame(f)]));
    expect(() => compareFrames(L, source(), short, undefined, 5)).toThrow(/Frame 7 did not decode on the --ref side/);
  });
});

// ---- (3b) two captions whose regions overlap (D131, D135) -----------------------------------------------------------------------
describe('compareFrames with two captions whose regions overlap (D131, D135)', () => {
  // As OT-6: caption B's box is the full width, so its region holds caption A's. A shows on 6–7 at [20, 44) × [30, 36); B on 9–10 as
  // two blocks [6, 18) and [46, 58) on the same rows, 72 of its pixels inside A's region, and a gap where A's ink sits.
  const L2: Ot6Layout = { width: W, height: H, frames: 12, heading: { region: grown({ x: 4, y: 4, width: 20, height: 8 }, W, H, 8), shown: [0, 5] },
    captions: [{ id: 'capA', region: grown({ x: 20, y: 30, width: 24, height: 6 }, W, H, 8), shown: [6, 7] }, { id: 'capB', region: grown({ x: 0, y: 30, width: W, height: 6 }, W, H, 8), shown: [9, 10] }] };
  const frame2 = (f: number, staleA: number[] = [], staleB: number[] = []) => {
    const img = blank(10), GREY: [number, number, number] = [200, 200, 200];
    if (f <= 5) paint(img, 4, 4, 24, 12, WHITE);
    if ((f >= 6 && f <= 7) || staleA.includes(f)) paint(img, 20, 30, 44, 36, GREY);
    if ((f >= 9 && f <= 10) || staleB.includes(f)) { paint(img, 6, 30, 18, 36, GREY); paint(img, 46, 30, 58, 36, GREY); }
    return img;
  };
  const source2 = (staleA: number[] = [], staleB: number[] = []): FrameSource => list => new Map(list.map(f => [f, frame2(f, staleA, staleB)]));
  const absence = (r: ReturnType<typeof compareFrames>) => r.failures.filter(f => f.check === 'caption-frames' || f.check === 'caption-frames-ref').map(f => [f.check, f.item, f.frame]);
  it("the displayed caption's ink inside the other caption's region does not count as the other caption; the boxes are unchanged", () => {
    const r = compareFrames(L2, source2(), source2(), undefined, 5);
    expect(r.failures).toEqual([]);
    expect(r.items.capA).toMatchObject({ shownFrames: [6, 7], scoredFrames: 2, maxOffsetPx: 0, oursBox: { left: 20, top: 30, right: 43, bottom: 35 } });
    expect(r.items.capB).toMatchObject({ shownFrames: [9, 10], scoredFrames: 2, maxOffsetPx: 0, oursBox: { left: 6, top: 30, right: 57, bottom: 35 } });
  });
  it("a stale caption A on one of B's frames still fails caption-frames there, with B's ink kept", () => {
    const r = compareFrames(L2, source2([9]), source2(), undefined, 5);
    expect(r.failures).toContainEqual({ check: 'caption-frames', item: 'capA', frame: 9, expected: 'no box', actual: 'a box' });
  });
  it("D135: caption A left on through ALL of B's window fails caption-frames on each of B's frames (rule (ii); rule (i) takes A's ink as B's)", () => {
    expect(absence(compareFrames(L2, source2([9, 10]), source2(), undefined, 5))).toEqual([['caption-frames', 'capA', 9], ['caption-frames', 'capA', 10]]);
    expect(absence(compareFrames(L2, source2(), source2([9, 10]), undefined, 5))).toEqual([['caption-frames-ref', 'capA', 9], ['caption-frames-ref', 'capA', 10]]);
  });
  it("D135 mirror: caption B left on through ALL of A's window fails caption-frames on each of A's frames", () => {
    expect(absence(compareFrames(L2, source2([], [6, 7]), source2(), undefined, 5))).toEqual([['caption-frames', 'capB', 6], ['caption-frames', 'capB', 7]]);
  });
});

// ---- (4) loudness -------------------------------------------------------------------------------------------------------------
describe('parseEbur128', () => {
  const summary = (i: string, peak: string) => `[Parsed_ebur128_0 @ 0000] t: 13.9 TARGET:-23 LUFS M: -20.1 S: -19.8 I: -99.0 LUFS LRA: 0.0 LU FTPK: -3.1 dBFS TPK: -1.2 dBFS
[Parsed_ebur128_0 @ 0000] Summary:

  Integrated loudness:
    I:         ${i} LUFS
    Threshold: -29.4 LUFS

  Loudness range:
    LRA:         4.1 LU
    Threshold: -39.5 LUFS
    LRA low:   -22.6 LUFS
    LRA high:  -18.5 LUFS

  True peak:
    Peak:       ${peak} dBFS
`;
  it('reads the summary, not the running lines', () => {
    expect(parseEbur128(summary('-19.4', '-1.1'))).toEqual({ integratedLufs: -19.4, truePeakDbfs: -1.1 });
    expect(parseEbur128(summary('-70.0', '-inf'))).toEqual({ integratedLufs: -70, truePeakDbfs: -Infinity });
  });
  it('refuses output without a summary', () => {
    expect(() => parseEbur128('[Parsed_ebur128_0 @ 0] t: 1 I: -20.0 LUFS')).toThrow(/no summary/);
  });
  it('the runner gates integrated loudness against --ref only: a true peak over -0.9 dBFS is reported, not a failure', () => {
    const ok = loudnessFailures({ ours: { integratedLufs: -20, truePeakDbfs: 0.5 }, ref: { integratedLufs: -20.25, truePeakDbfs: -3 } });
    expect(ok).toEqual({ integratedDifferenceLu: 0.25, failures: [] });
    const off = loudnessFailures({ ours: { integratedLufs: -19.4, truePeakDbfs: 0.5 }, ref: { integratedLufs: -20, truePeakDbfs: -3 } });
    expect(off.failures.map(f => (f as { check: string }).check)).toEqual(['loudness']);
    expect(loudnessFailures({ ours: { integratedLufs: -Infinity, truePeakDbfs: -Infinity }, ref: { integratedLufs: -Infinity, truePeakDbfs: -Infinity } }).failures).toHaveLength(1);
  });
});

// ---- (5) the OT-6 document ------------------------------------------------------------------------------------------------------
describe('ot6Document and ot6Layout from the in-repo fixture', () => {
  let fx: any;
  beforeAll(async () => { fx = JSON.parse(await readFile(path.join(REPO, OT6_FIXTURE), 'utf8')); });
  const SOURCE = { speech: 45000, action: 30000, music: 40000 };

  it('has V1, O1, C1 bottom first and the six items with their media keys', () => {
    const d = ot6Document(fx, SOURCE) as any;
    expect(d.layerOrder).toEqual([{ type: 'track', id: 'V1' }, { type: 'track', id: 'O1' }, { type: 'track', id: 'C1' }]);
    expect(d.items.map((i: any) => [i.id, i.type, i.trackId])).toEqual([['v1-speech', 'video', 'V1'], ['v1-action', 'video', 'V1'], ['v1-music', 'video', 'V1'],
      ['o1-text', 'text', 'O1'], ['c1-caption-1', 'caption', 'C1'], ['c1-caption-2', 'caption', 'C1']]);
    expect(d.items.slice(0, 3).map((i: any) => [i.metadata.assetId, i.sourceDuration])).toEqual([['@speech', 45000], ['@action', 30000], ['@music', 40000]]);
    expect(d).toMatchObject({ schemaVersion: 4, fps: 30, size: { width: 1080, height: 1920 }, duration: fx.project.durationMs, background: { type: 'color', value: '#000000' } });
    expect(d.transitions).toEqual([{ id: 't1', trackId: 'V1', fromId: 'v1-speech', toId: 'v1-action', kind: 'fade', durationMs: 1000, alignment: 0.5 }]);
  });
  it('carries the music volume keyframes at property time trim.from + item ms, linear', () => {
    const music = (ot6Document(fx, SOURCE) as any).items.find((i: any) => i.id === 'v1-music');
    expect(music.properties.volume.keyframes.map((k: any) => [k.time, k.value, k.easing])).toEqual([[90, 1, 'linear'], [3590, 0, 'linear']]);
    const speech = (ot6Document(fx, SOURCE) as any).items.find((i: any) => i.id === 'v1-speech');
    expect(speech.properties.volume).toEqual({ defaultValue: 1, keyframes: [] });
    expect(speech.effects).toMatchObject([{ effectId: 'vignette', enabled: true, order: 0 }]);
  });
  it('builds the captions with item-relative words, detached, and caption 2 on the full canvas width', () => {
    const d = ot6Document(fx, SOURCE) as any, c1 = d.items.find((i: any) => i.id === 'c1-caption-1'), c2 = d.items.find((i: any) => i.id === 'c1-caption-2');
    expect(c1.metadata).toEqual({ captionMode: 'detached' });
    expect(c1.details.words[0]).toMatchObject({ text: 'This', startMs: 0, endMs: 160 });
    expect(c1.details.fontFamily).toBe('OpenSans-Regular');
    expect([c1.properties.positionX.defaultValue, c1.properties.positionY.defaultValue, c1.properties.width.defaultValue, c1.properties.height.defaultValue]).toEqual([198, 1344, 684, 128]);
    expect([c2.properties.positionX.defaultValue, c2.properties.width.defaultValue]).toEqual([0, 1080]);
    expect(captionBox(fx, fx.items.find((i: any) => i.id === 'c1-caption-2'))).toMatchObject({ x: 0, width: 1080 });
  });
  it('lays out the windows of RC 5.2: heading 0–149, caption 1 89–145, caption 2 224–275, 418 frames', () => {
    const L = ot6Layout(fx);
    expect(L).toMatchObject({ width: 1080, height: 1920, frames: 418, heading: { shown: [0, 149], region: { x0: 211, y0: 841, x1: 869, y1: 1079 } } });
    expect(L.captions.map(c => [c.id, c.shown])).toEqual([['c1-caption-1', [89, 145]], ['c1-caption-2', [224, 275]]]);
    expect(L.captions[0].region).toEqual({ x0: 174, y0: 1320, x1: 906, y1: 1496 });
  });
  it('--boxes coverage on OT-6 is caption frames 89-145 and 224-275 (57 + 52)', () => {
    const L = ot6Layout(fx), frames = [...Array.from({ length: 57 }, (_, k) => 89 + k), ...Array.from({ length: 52 }, (_, k) => 224 + k)];
    const given = (fs: number[]) => givenBoxes({ caption: Object.fromEntries(fs.map(f => [f, [1, 2, 3, 4, 60]])) }, 'b');
    expect(() => checkBoxesCoverage(given(frames), L, '--boxes')).not.toThrow();
    expect(() => checkBoxesCoverage(given(frames.slice(1)), L, '--boxes')).toThrow(/108 caption frames, 109 expected \(57 \+ 52\): 1 missing, 0 outside/);
  });
});
