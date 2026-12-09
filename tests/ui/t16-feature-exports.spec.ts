// SPDX-License-Identifier: AGPL-3.0-only
// T16 W11 Part A (deferred feature exports), plan rows R10, R17, R26. Every row is synthetic (ffmpeg-made media, generated shapes), so it runs on CI;
// only the two S1 rows of R10 need the fixture store and skip without it (R10 insert on S1 is T43's red-first test, Author item 46 Q4b).
//   R10 (plan OQ11, ruled D53)  T03 edit ops in the export: split, ripple delete, insert. Each edit goes through activeRuntime (the command bus, as
//       t03-two-path.spec.ts), is saved, then exported. Oracle: "formula oracle" = the T00 oracle (parity/oracle) over the edited STORED document,
//       sources decoded by ffmpeg. Every frame is scored with the match rule, and the frames around each cut must match their own oracle frame better
//       than the oracle frame ±1 (a one-frame-off cut would fail).
//   R17 (T06 shapes on export; "T06 shapes notes (C).md" acceptance ledger, "Export: deferred to T16")  shapes built as the app stores them
//       (timeline/shapes.ts shapeRecord). Oracle: "preview capture" = render/model framePlan + render/compositor composite (MP l.21: export = preview),
//       plus a coverage check from the box geometry (shape pixels inside the box, none 8 px outside), as t16a-render.spec.ts S3.
//   R26 (T10 effects on export; "T10 effects engine notes (C).md", tests/ui/t10-render.spec.ts)  Oracle: "formula oracle" = oracleRenderer, which
//       carries the T00 effect kernels (parity/oracle/effects.ts, distort.ts, stylize.ts); each of the 6 effects has a kernel there, so the per-effect
//       T10a oracle is not needed. Lumetri (retired, stored by hand) is checked against the same §49.18 kernel T10 uses and has no Xapp reference
//       (RC 5.5: no stored Xapp export holds Lumetri).
// Match rule (D26, lane C): SSIM >= 0.98 on every scored frame and <= 32 per channel at the flat sample points (t16-feature-support score/expectMatch).
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { liveDoc, savedDoc, storedDoc } from './t03-support';
import { completed, decodeRgba, hasStore, haveFile, mkDoc, NO_STORE, runExport, S1, setup, type Clip } from './t16a-support';
import { expectMatch, oracleProject, oracleRenderer, previewCapture, score, ssim, tag709, testClip, u8, type Score } from './t16-feature-support';
import { pathString, presetPoints, SHAPE_STYLE, shapeRecord, type PathPoint } from '../../apps/web/src/timeline/shapes';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the media, decodes the export and is the oracle\'s decoder');
test.setTimeout(240_000);

// ---- shared: edit through the page, wait for the save, export, oracle ------------------------------------------------------------------
/** One call into the live runtime: `handle` = a UI intent ({ok}), `call` = an agent tool ({success}). Throws unless it succeeded. */
async function runtime(page: Page, fn: 'handle' | 'call', args: unknown[]) {
  const r = await page.evaluate(async ({ fn, args }) => {
    const p = '/src/timeline/runtime.ts', { activeRuntime } = await import(p);
    return JSON.parse(JSON.stringify((activeRuntime as any)[fn](...args) ?? null));
  }, { fn, args });
  expect(fn === 'handle' ? r?.ok === true : r != null && r.success !== false, `${fn} ${JSON.stringify(args)} -> ${JSON.stringify(r)}`).toBe(true);
  return r;
}
const itemsKey = async (page: Page, id: string) => JSON.stringify((await storedDoc(page, id)).items);
/** Runs `edit`, then waits until the autosave has stored a different item list and returns the stored document. */
async function editAndSave(page: Page, id: string, edit: () => Promise<void>) {
  const before = await itemsKey(page, id);
  await edit();
  await expect.poll(() => itemsKey(page, id), { timeout: 20_000, message: 'the edit reaches the store' }).not.toBe(before);
  return savedDoc(page, id);
}
const maxEnd = (doc: any) => Math.max(...doc.items.map((i: any) => i.display.to));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

/** Exports stored project `id` and returns the decoded frames, the oracle over the stored document (every item's source = `files[item]`) and the facts. */
async function exportAgainstOracle(page: Page, id: string, doc: any, fileOf: (itemId: string) => string, w: number, h: number) {
  const run = await runExport(page, id), r = completed(run);
  const frames = decodeRgba(run.file!, w, h).map(f => u8(f));
  const { project, dir } = oracleProject(doc, Object.fromEntries(doc.items.map((i: any) => [i.id, fileOf(i.id)])));
  const oracle = oracleRenderer(project, dir);
  return { run, r, frames, oracle, project, dir };
}
/** Scores frames `idx` against the oracle's frame k. */
const scoreFrames = (x: Awaited<ReturnType<typeof exportAgainstOracle>>, idx: number[], w: number, h: number): Score[] => idx.map(k => score(k, x.frames[k], x.oracle.frame(k), w, h));

// ---- R10: T03 edit ops in the export ------------------------------------------------------------------------------------------------
type Edit = { name: string; clips: Clip[]; edit(page: Page, assets: Record<string, string>): Promise<void>; spans: number[][]; durationMs: number; cutsMs: number[] };
const FPS = 30;
// Source 3 s; items a, b, c are consecutive thirds of it, so a ripple delete or an insert makes a visible source jump.
const THIRDS: Clip[] = [0, 1, 2].map(n => ({ id: 'abc'[n], from: n * 1000, to: (n + 1) * 1000, trim: n * 1000, sourceDuration: 10000 }));
const EDITS: Edit[] = [
  {
    // Split v at 1 s, then move the right half 0.5 s later: the cut shows as a black gap (frames 30 to 44) and the right half resumes at source 1 s.
    name: 'split', clips: [{ id: 'v', from: 0, to: 3000, sourceDuration: 10000 }],
    async edit(page) {
      await runtime(page, 'handle', [{ type: 'splitItems', itemIds: ['v'], atMs: 1000 }]);
      const right = (await liveDoc(page)).items.find((i: any) => i.id !== 'v' && i.display.from === 1000);
      expect(right, 'the split made a second item starting at 1000 ms').toBeTruthy();
      await runtime(page, 'handle', [{ type: 'moveItems', itemIds: [right.id], deltaMs: 500, trackId: null, newTrack: false, ripple: false }]);
    },
    spans: [[0, 1000, 0], [1500, 3500, 1000]], durationMs: 3500, cutsMs: [1000, 1500],
  },
  {
    name: 'ripple delete', clips: THIRDS,
    edit: async page => { await runtime(page, 'handle', [{ type: 'deleteItems', itemIds: ['b'], ripple: true }]); },
    spans: [[0, 1000, 0], [1000, 2000, 2000]], durationMs: 2000, cutsMs: [1000],
  },
  {
    // Insert 0.5 s of the same source (from 2 s) after a: b and c shift 0.5 s later.
    name: 'insert', clips: THIRDS,
    edit: async (page, assets) => { await runtime(page, 'call', ['addMedia', { insertAfterItemId: 'a', items: [{ assetId: assets.a, duration: 0.5, trimStart: 2 }] }]); },
    spans: [[0, 1000, 0], [1000, 1500, 2000], [1500, 2500, 1000], [2500, 3500, 2000]], durationMs: 3500, cutsMs: [1000, 1500, 2500],
  },
];

/** The row: build, edit, save, export, then (1) the stored edit is the one intended, (2) frame count, (3) match rule on `sample`, (4) cut neighbours. */
async function editRow(page: Page, e: Edit, file: string, size: { width: number; height: number }, sample: 'all' | 'cuts') {
  const { width: w, height: h } = size;
  const doc0 = mkDoc(e.clips, { fps: FPS, size });
  const { id, assets } = await setup(page, doc0, Object.fromEntries(e.clips.map(c => [c.id, file])));
  const doc = await editAndSave(page, id, () => e.edit(page, assets));
  // The edit is what the row says it is (written-spec), so the oracle frames below mean what the title says.
  const spans = doc.items.map((i: any) => [i.display.from, i.display.to, i.trim.from]).sort((a: number[], b: number[]) => a[0] - b[0]);
  expect(spans, 'stored items after the edit: [from, to, trim.from]').toEqual(e.spans);
  expect(doc.duration, 'stored project duration').toBe(e.durationMs);
  expect(maxEnd(doc), 'last item end').toBe(e.durationMs);

  const x = await exportAgainstOracle(page, id, doc, () => file, w, h);
  const count = Math.ceil(doc.duration * FPS / 1000);
  expect(x.frames.length, 'frames in the file = ceil(duration x fps)').toBe(count);
  expect(x.oracle.plan.count, 'oracle plan frame count').toBe(count);

  const cutFrames = e.cutsMs.map(ms => Math.round(ms * FPS / 1000));
  const around = [...new Set(cutFrames.flatMap(c => [c - 2, c - 1, c, c + 1]).filter(k => k >= 0 && k < count))].sort((a, b) => a - b);
  const idx = sample === 'all' ? [...x.frames.keys()] : [...new Set([0, ...around, count - 1])].sort((a, b) => a - b);
  expectMatch(`R10 ${e.name}`, scoreFrames(x, idx, w, h));

  // Sensitivity: a frame beside a cut must match its own oracle frame better than the oracle frame k-1 or k+1. A cut one frame early or late would show the
  // neighbour's picture here, so the margin below is what the "one frame off must fail" claim rests on. Equal oracle frames (black gap) are skipped.
  let compared = 0, minMargin = Infinity;
  for (const k of around) {
    const own = ssim(x.frames[k], x.oracle.frame(k), w, h);
    for (const n of [k - 1, k + 1]) {
      if (n < 0 || n >= count || same(x.oracle.frame(n), x.oracle.frame(k))) continue;
      const other = ssim(x.frames[k], x.oracle.frame(n), w, h);
      expect(own, `export frame ${k}: own oracle frame ${own.toFixed(4)} vs oracle frame ${n} ${other.toFixed(4)}`).toBeGreaterThan(other);
      minMargin = Math.min(minMargin, own - other); compared++;
    }
  }
  test.info().annotations.push({ type: 'cut sensitivity', description: `${compared} comparisons around frames ${cutFrames.join(', ')}; smallest own - neighbour SSIM margin ${minMargin.toFixed(4)}` });
  expect(compared, 'at least one neighbour comparison per row').toBeGreaterThan(0);
}

test.describe('R10 T03 edit ops in the export', () => {
  test.beforeEach(async ({ page }) => { await skipTour(page); });
  for (const e of EDITS) {
    test(`R10 ${e.name}: every frame matches the T00 oracle over the edited document and each cut is on the right frame (formula oracle; frames = ceil(dur x fps); a neighbour frame scores lower)`, async ({ page }) => {
      await editRow(page, e, testClip('t16-feat-edit.mp4', { seconds: 3 }), { width: 160, height: 90 }, 'all');
    });
    if (e.name === 'insert') continue; // R10 insert on S1 moved, unwaived and unchanged, to T43 as its red-first test (Author item 46 Q4b).
    test(`R10 ${e.name} on S1 (store, 1080x1920 source frame-number clip; formula oracle at the cut frames)`, async ({ page }) => {
      test.skip(!hasStore, NO_STORE);
      test.skip(!haveFile(S1()), 'S1 is not in the fixture store');
      await editRow(page, e, tag709(S1(), 't16-feat-s1-709.mp4'), { width: 180, height: 320 }, 'cuts');
    });
  }
});

// ---- R17: T06 shapes on export --------------------------------------------------------------------------------------------------------
const BOX = 64, GAP = 8;
const pt = (x: number, y: number) => ({ x, y });
const POLYGON: PathPoint[] = [pt(32, 0), pt(64, 24), pt(52, 64), pt(12, 64), pt(0, 24)].map(anchor => ({ anchor }));
// Pen paths in the box's local px (a handle is an offset from its anchor): an open arch, and a closed rounded blob.
const PEN_OPEN: PathPoint[] = [{ anchor: pt(0, 64), handleOut: pt(20, -50) }, { anchor: pt(32, 0), handleIn: pt(-16, 0), handleOut: pt(16, 0) }, { anchor: pt(64, 64), handleIn: pt(-20, -50) }];
const PEN_CLOSED: PathPoint[] = [
  { anchor: pt(32, 0), handleIn: pt(-18, 0), handleOut: pt(18, 0) }, { anchor: pt(64, 32), handleIn: pt(0, -18), handleOut: pt(0, 18) },
  { anchor: pt(32, 64), handleIn: pt(18, 0), handleOut: pt(-18, 0) }, { anchor: pt(0, 32), handleIn: pt(0, 18), handleOut: pt(0, -18) },
];
const STROKE = { strokeColor: '#ffffff', strokeWidth: 4, strokeOpacity: 1 };
type Shape = { name: string; type: string; points: PathPoint[]; closed: boolean; style: Record<string, unknown>; minInside: number };
const SHAPES: Shape[] = [
  { name: 'rectangle', type: 'rectangle', points: presetPoints('rectangle', BOX, BOX), closed: true, style: { fillColor: '#ff0000' }, minInside: 3600 },
  { name: 'ellipse', type: 'ellipse', points: presetPoints('ellipse', BOX, BOX), closed: true, style: { fillColor: '#00c000' }, minInside: 2800 },
  { name: 'star', type: 'star', points: presetPoints('star', BOX, BOX), closed: true, style: { fillColor: '#ffff00' }, minInside: 900 },
  { name: 'polygon', type: 'polygon', points: POLYGON, closed: true, style: { fillColor: '#00ffff' }, minInside: 1800 },
  { name: 'pen open (stroke only)', type: 'custom', points: PEN_OPEN, closed: false, style: { fillColor: 'none', ...STROKE }, minInside: 150 },
  { name: 'pen closed', type: 'custom', points: PEN_CLOSED, closed: true, style: { fillColor: '#ff00ff' }, minInside: 2500 },
  { name: 'ellipse stroke only', type: 'ellipse', points: presetPoints('ellipse', BOX - 8, BOX - 8), closed: true, style: { fillColor: 'none', ...STROKE }, minInside: 250 },
  { name: 'pentagon fill + stroke', type: 'pentagon', points: presetPoints('pentagon', BOX, BOX), closed: true, style: { fillColor: '#ff8000', ...STROKE }, minInside: 1800 },
];
const SHAPE_FPS = 10, SW = 320, SH = 180;
const boxAt = (n: number) => ({ x: 8 + 80 * (n % 4), y: 13 + 90 * Math.floor(n / 4) });
function shapeDoc() {
  const tracks = SHAPES.map((_, n) => ({ id: `o${n + 1}`, name: `O${n + 1}`, kind: 'overlay', muted: false, solo: false, locked: false, hidden: false, volume: 1 }));
  return {
    schemaVersion: 4, rev: 0, groups: {}, duration: 1000, fps: SHAPE_FPS, size: { width: SW, height: SH }, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
    tracks, layerOrder: tracks.map(t => ({ type: 'track', id: t.id })),
    items: SHAPES.map((s, n) => {
      // A path stored fitted to its own bounds: the box is the points' bounds, drawn at the cell's top-left.
      const xs = s.points.map(p => p.anchor.x), ys = s.points.map(p => p.anchor.y), w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys), b = boxAt(n);
      return shapeRecord({ id: `s${n + 1}`, trackId: `o${n + 1}`, display: { from: 0, to: 1000 }, shapeType: s.type, points: s.points, closed: s.closed, x: b.x, y: b.y, width: w, height: h, style: s.style });
    }),
  };
}

test.describe.serial('R17 T06 shapes on export', () => {
  let page: Page, frames: Uint8Array[], previews: Uint8Array[], notRendered: unknown;
  test.beforeAll(async ({ browser }) => {
    test.setTimeout(240_000);
    page = await browser.newPage(); await skipTour(page);
    const { id } = await setup(page, shapeDoc(), {}, 'T16 W11 shapes');
    const run = await runExport(page, id), r = completed(run);
    expect(r.frames).toBe(10); notRendered = r.notRendered;
    frames = decodeRgba(run.file!, SW, SH).map(f => u8(f));
    previews = [];
    for (const k of [0, 5, 9]) previews.push(await previewCapture(page, id, SW, SH, k * 1000 / SHAPE_FPS));
  });
  test.afterAll(async () => { await page?.close(); });

  test('R17 all 8 shapes: frames 0, 5, 9 match the preview capture of the same stored project (preview capture oracle; no shape is listed as not rendered)', () => {
    expect(JSON.stringify(notRendered ?? []), 'shapes are rendered, not pending').not.toMatch(/shape|T06/i);
    expectMatch('R17 shapes', [0, 5, 9].map((k, n) => score(k, frames[k], previews[n], SW, SH)));
  });

  for (const [n, s] of SHAPES.entries()) {
    test(`R17 coverage ${s.name}: shape pixels inside its box, none ${GAP} px outside it (formula: box geometry; the preview capture agrees on the count)`, () => {
      const b = boxAt(n), lit = (f: Uint8Array, x: number, y: number) => Math.max(f[(y * SW + x) * 4], f[(y * SW + x) * 4 + 1], f[(y * SW + x) * 4 + 2]) > 60;
      const count = (f: Uint8Array, x0: number, y0: number, x1: number, y1: number) => { let c = 0; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) if (lit(f, x, y)) c++; return c; };
      const f = frames[5], inside = count(f, b.x, b.y, b.x + BOX, b.y + BOX);
      // The own box's ring, from GAP px outside the box to the cell edge, must be black (the 4 px stroke reaches 2 px past the path).
      const x0 = Math.max(0, b.x - GAP), y0 = Math.max(0, b.y - GAP), x1 = Math.min(SW, b.x + BOX + GAP), y1 = Math.min(SH, b.y + BOX + GAP);
      const ring = count(f, x0, y0, x1, y1) - count(f, b.x - 2, b.y - 2, b.x + BOX + 2, b.y + BOX + 2);
      test.info().annotations.push({ type: 'coverage', description: `${s.name}: ${inside} lit px inside the box (min ${s.minInside}), ${ring} in the ring ${GAP} px outside` });
      expect(inside, `${s.name}: lit pixels inside the box`).toBeGreaterThanOrEqual(s.minInside);
      expect(ring, `${s.name}: lit pixels in the ring outside the box`).toBe(0);
      expect(Math.abs(inside - count(previews[1], b.x, b.y, b.x + BOX, b.y + BOX)), `${s.name}: lit pixels, export vs preview`).toBeLessThanOrEqual(Math.ceil(inside * 0.03));
    });
  }
});

// ---- R26: T10 effects on export -----------------------------------------------------------------------------------------------------------
const EFFECT_MS = 1100, EFFECT_FRAMES = 33, ESIZE = { width: 160, height: 90 };
const effectClip = () => testClip('t16-feat-fx.mp4', { seconds: 3 });
const effectDoc = (effects?: unknown[]) => mkDoc([{ id: 'v', from: 0, to: EFFECT_MS, sourceDuration: 3000, ...(effects ? { effects } : {}) }], { fps: FPS, size: ESIZE });

/** Exports the item with the effect stack set by `setEffects` (tool calls through the runtime, or none when the doc already holds them) against oracleRenderer. */
async function effectRow(page: Page, label: string, o: { effects?: unknown[]; setEffects?: () => Promise<void>; idx?: number[] }) {
  const file = effectClip(), { id } = await setup(page, effectDoc(o.effects), { v: file });
  const doc = o.setEffects ? await editAndSave(page, id, async () => { await o.setEffects!(); }) : await storedDoc(page, id);
  expect(doc.items[0].effects?.length, 'the stored item holds the effect stack').toBeGreaterThan(0);
  const x = await exportAgainstOracle(page, id, doc, () => file, ESIZE.width, ESIZE.height);
  expect(x.frames.length, 'frames = ceil(duration x fps)').toBe(EFFECT_FRAMES);
  const idx = o.idx ?? [...x.frames.keys()];
  expectMatch(label, scoreFrames(x, idx, ESIZE.width, ESIZE.height));
  // The effect is visible: the export is closer to the oracle with the stack than to the oracle without it.
  const bare = oracleRenderer({ ...x.project, items: x.project.items.map((i: any) => ({ ...i, effects: [] })) } as never, x.dir);
  const own = mean(idx.map(k => ssim(x.frames[k], x.oracle.frame(k), ESIZE.width, ESIZE.height))), without = mean(idx.map(k => ssim(x.frames[k], bare.frame(k), ESIZE.width, ESIZE.height)));
  test.info().annotations.push({ type: 'effect visible', description: `${label}: mean SSIM with the stack ${own.toFixed(4)}, against the oracle without it ${without.toFixed(4)}` });
  expect(own, `${label}: export vs oracle with the effect must beat the oracle without it`).toBeGreaterThan(without);
  return x;
}
const addEffect = (page: Page, effectId: string, initialParameters: Record<string, unknown>) => () => runtime(page, 'call', ['writeEffects', { itemId: 'v', add: [{ effectId, initialParameters }] }]).then(() => undefined);

test.describe('R26 T10 effects on export', () => {
  test.beforeEach(async ({ page }) => { await skipTour(page); });
  const CASES: { kind: string; effectId: string; params: Record<string, unknown> }[] = [
    { kind: 'colour', effectId: 'sepia', params: { amount: 80 } },
    { kind: 'blur', effectId: 'gaussian-blur', params: { radius: 3 } },
    { kind: 'distort', effectId: 'lens-distortion', params: { distortion: 40 } },
    { kind: 'stylize', effectId: 'edge-detection', params: { strength: 100, threshold: 10, mix: 70 } },
    { kind: 'colour block', effectId: 'color-wheels', params: { exposure: 0.4, contrast: 1.3, saturation: 30, temperature: 20 } },
    { kind: 'colour block', effectId: 'curves', params: { masterShadowY: 0.1, masterHighlightY: 0.9 } },
  ];
  for (const c of CASES) {
    test(`R26 ${c.effectId} (${c.kind}): all ${EFFECT_FRAMES} frames match the T00 oracle effect kernel (formula oracle: oracleRenderer, parity/oracle ${c.effectId})`, async ({ page }) => {
      await effectRow(page, `R26 ${c.effectId}`, { setEffects: addEffect(page, c.effectId, c.params) });
    });
  }

  test('R26 keyframed grayscale amount 0 to 100 over 1 s: frames 0, 10, 20, 30 follow the sweep (formula oracle: oracleRenderer; colour spread falls)', async ({ page }) => {
    const x = await effectRow(page, 'R26 keyframed grayscale', {
      idx: [0, 10, 20, 30],
      setEffects: async () => {
        await runtime(page, 'call', ['writeEffects', { itemId: 'v', add: [{ effectId: 'grayscale' }] }]);
        await runtime(page, 'call', ['writeKeyframes', { itemId: 'v', effectId: 'grayscale_1', payload: { amount: { replace: [{ time: 0, value: 0, easing: 'linear' }, { time: 1, value: 100, easing: 'linear' }] } } }]);
      },
    });
    const spread = [0, 10, 20, 30].map(k => { let s = 0; const f = x.frames[k]; for (let p = 0; p < ESIZE.width * ESIZE.height; p++) s += Math.abs(f[p * 4] - f[p * 4 + 1]); return s / (ESIZE.width * ESIZE.height); });
    test.info().annotations.push({ type: 'mean |R-G|', description: spread.map(v => v.toFixed(2)).join(' ') });
    expect(spread[0], 'frame 0 is the untouched picture').toBeGreaterThan(10);
    expect(spread[3], 'frame 30 is fully grey (4:2:0 chroma leaves a little)').toBeLessThan(3);
    expect(spread, 'colour spread falls across frames 0, 10, 20, 30').toEqual([...spread].sort((a, b) => b - a));
  });

  test('R26 Lumetri Color (retired, stored instance; own oracle, no Xapp reference): the export matches the section 49.18 kernel T10 tests against', async ({ page }) => {
    const lumetri = {
      temperature: 20, tint: -10, exposure: 0.5, contrast: 15, highlights: -20, shadows: 25, whites: 10, blacks: -10, saturation: 120, vibrance: 30,
      shadowsWheel: { angle: 200, distance: 0.3 }, midtonesWheel: { angle: 40, distance: 0.2 }, highlightsWheel: { angle: 300, distance: 0.4 },
    };
    // A retired effect cannot be added, only rendered from a stored instance, so it goes into the starting document by hand (as t10-render.spec.ts does).
    const instance = { id: 'effect_1730000000000_lumetri01', effectId: 'lumetri-color', enabled: true, order: 0,
      parameters: Object.fromEntries(Object.entries(lumetri).map(([k, v]) => [k, { defaultValue: v, keyframes: [] }])) };
    await effectRow(page, 'R26 lumetri-color', { effects: [instance] });
  });
});
