// SPDX-License-Identifier: AGPL-3.0-only
// A synthetic G-04 stored-reference folder for testing the replay support (parity/g04.ts) without Xapp captures.
// It is NOT the G-04 reference and says nothing about Xapp parity. It is a written-spec oracle: every stored point list below
// is written from the preset formulas of findings part 5 §54.2 1.5 (rectangle corners, triangle apex top-centre, ellipse with
// κ = 0.5522847498 handles, star regular with R = min(w, h) / 2 and inner ratio 0.4, first vertex up) and results l.1325–l.1327
// (metadata.shapeType, fullDetails {points, closed} in canvas px), not produced by the Cutframe code.
// Provisional choices, not Xapp parity (the spec gives no value): the addShape success envelope `data {itemId, trackId}`, the
// viewItemDetails envelope `data.results[]`, the schema refusal's text (only its path and code are compared),
// the star's points stored at 0.1 px (so the area check, not exact anchors, decides it).
// T27 slice 3 adds an opt-in ({exportFrames: true}) for `--export` (parity/g04-export.ts); without it nothing above changes. After C00
// it appends a video track, the black S4 clip at 0 s and S1 at 3 s (V00–V02), an ellipse mask on S1 (M02, createMask), the
// exportProject step x001 and one more shape after it (A07, not in the exported state); it writes assets.json (the stored asset ids
// → S1 / S4) and the stored export frames frames/export/ex-<group>-<name>-t<s>s-f<f>.png (G04_EXPORT, 1080 × 1920). Each frame is
// drawn by drawG04Frame: the shapes on screen at t = f / 30 filled white with the formula oracle's coverage (parity/oracle/masks.ts
// buildPath + fillCoverage) over the S1 mask's ellipse filled grey 128 while S1 is on screen (3–13 s), on black. S1's own picture
// is not drawn: the frames test the comparator, never the renderer. `exportFault` stores the star frame with its bottom fifth grey
// (below SSIM 0.98); the frames a test exporter returns stay clean.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';
import type { G01Step } from './g01';
import { SYNTHETIC_FIELDS } from './g01-synthetic';
import { png8 } from './g03-synthetic';
import { buildPath, fillCoverage, type MaskPoint } from './oracle/masks';

type Rec = { [key: string]: Json };
type P = { anchor: { x: number; y: number }; handleIn?: { x: number; y: number }; handleOut?: { x: number; y: number } };
const TRACK = 'track_ov1', K = 0.5522847498;
const xy = (x: number, y: number) => ({ x, y });
const r = (v: number, d = 100) => Math.round(v * d) / d + 0;
/** The star in a w × h box at (x, y): 10 anchors, outer R, inner 0.4 R, first vertex up, clockwise, at 0.1 px. */
const star = (x: number, y: number, w: number, h: number): P[] => Array.from({ length: 10 }, (_, k) => {
  const R = Math.min(w, h) / 2, rk = k % 2 ? 0.4 * R : R, t = (-90 + 36 * k) * Math.PI / 180;
  return { anchor: xy(r(x + w / 2 + rk * Math.cos(t), 10), r(y + h / 2 + rk * Math.sin(t), 10)) };
});
/** The ellipse in a w × h box at (x, y): right, bottom, left, top, each with κ handles. */
const ellipse = (x: number, y: number, w: number, h: number): P[] => {
  const a = w / 2, b = h / 2, kx = r(K * a), ky = r(K * b);
  return [
    { anchor: xy(x + w, y + b), handleIn: xy(0, -ky), handleOut: xy(0, ky) },
    { anchor: xy(x + a, y + h), handleIn: xy(kx, 0), handleOut: xy(-kx, 0) },
    { anchor: xy(x, y + b), handleIn: xy(0, ky), handleOut: xy(0, -ky) },
    { anchor: xy(x + a, y), handleIn: xy(-kx, 0), handleOut: xy(kx, 0) },
  ];
};
const CUSTOM: P[] = [xy(600, 600), xy(700, 560), xy(800, 600), xy(800, 700), xy(700, 740), xy(600, 700)].map(anchor => ({ anchor }));
const RECT: P[] = [xy(100, 200), xy(420, 200), xy(420, 440), xy(100, 440)].map(anchor => ({ anchor }));
const TRI: P[] = [xy(960, 440), xy(1110, 640), xy(810, 640)].map(anchor => ({ anchor }));

// ---- The export frames (T27 slice 3).
const FW = 1080, FH = 1920, MASK_BOUNDS = { x: 290, y: 710, width: 500, height: 500 };
/** The stored export frame names (tickets T27, "What is stored for G-04"): group 1 = s / m / mm / m2, 2 = name, 3 = t (s), 4 = f. */
export const G04_FRAME_NAME = String.raw`^ex-(s|m|mm|m2)-(.+)-t(\d+(?:\.\d+)?)s-f(\d+)\.png$`;
/** The stored frames, the shapes and the masked items in the exported state (at x001). */
export const G04_EXPORT = { frames: ['ex-s-rectangle-t0.5s-f15.png', 'ex-m-ellipse-add-t4.5s-f135.png', 'ex-s-triangle-t5.5s-f165.png', 'ex-s-ellipse-t10.5s-f315.png',
  'ex-s-star-t15.5s-f465.png', 'ex-s-custom+5-t20.5s-f615.png'], shapes: 5, masked: 1 };
/** The seeded fault: the star frame's bottom fifth (rows 1536–1919) grey 128. */
export const G04_EXPORT_FAULT = { file: 'ex-s-star-t15.5s-f465.png', frame: 465 };
export const G04_REFUSED_EXPORT = 'syn-export-refused';
/** The shapes of the exported state, each on screen for 5 s from `from` (W01 left the custom path 5 anchors). */
const ON_SCREEN: { from: number; points: P[] }[] = [{ from: 0, points: RECT }, { from: 5, points: TRI }, { from: 10, points: ellipse(0, 0, 400, 200) },
  { from: 15, points: star(1000, 100, 320, 240) }, { from: 20, points: CUSTOM.slice(0, 5) }];
const MASK = ellipse(MASK_BOUNDS.x, MASK_BOUNDS.y, MASK_BOUNDS.width, MASK_BOUNDS.height);
const planes = new Map<P[], Float32Array>();
const plane = (points: P[]) => { let c = planes.get(points); if (!c) planes.set(points, c = fillCoverage(buildPath(points as MaskPoint[], true).map(s => s.pts), FW, FH)); return c; };
/** The oracle's frame f (8-bit RGB, 1080 × 1920): what a clean export of the synthetic rows up to x001 shows at f. */
export function drawG04Frame(f: number): Buffer {
  const t = f / 30, out = Buffer.alloc(FW * FH * 3), layers: [Float32Array, number][] = [];
  if (t >= 3 && t < 13) layers.push([plane(MASK), 128]);
  for (const s of ON_SCREEN) if (t >= s.from && t < s.from + 5) layers.push([plane(s.points), 255]);
  for (const [c, v] of layers) for (let k = 0; k < c.length; k++) if (c[k] > 0) { const p = k * 3; out[p] = out[p + 1] = out[p + 2] = Math.round(c[k] * v + (1 - c[k]) * out[p]); }
  return out;
}

/** Writes `<dir>/results/*` and `<dir>/calls.json`; the replay learns the track and item ids from the stored results. With
 *  `exportFrames`, also the export rows, `<dir>/assets.json` and `<dir>/frames/export/*.png`. */
export async function writeSyntheticG04(dir: string, o: { blockBase?: 0 | 1; exportFrames?: boolean; exportFault?: boolean; refusedExport?: boolean; x001Refused?: boolean } = {}) {
  if (o.exportFault && !o.exportFrames) throw Error('synthetic G-04: exportFault needs {exportFrames: true}');
  if (o.refusedExport && !o.exportFrames) throw Error('synthetic G-04: refusedExport needs {exportFrames: true}');
  if (o.x001Refused && !o.exportFrames) throw Error('synthetic G-04: x001Refused needs {exportFrames: true}');
  const base = o.blockBase ?? 1, files = new Map<string, Rec>(), steps: G01Step[] = [];
  const text = (blocks: string[]) => blocks.join('\n<<<BLOCK>>>\n');
  const store = (id: string, tool: string, input: Rec, result: Rec) => {
    files.set(id, { tool_name: tool, tool_input: input, result_text: text([`${tool} result`, JSON.stringify(result, null, 2)]), notes: '' });
    steps.push(id);
  };
  // Each shape's stored block, kept by hand.
  const shapes = new Map<string, { type: string; from: number; points: P[]; closed: boolean }>();
  const block = (id: string) => { const s = shapes.get(id)!; return { id, type: 'shape', timelineMetadata: { metadata: { shapeType: s.type }, display: { from: s.from, to: s.from + 5 } }, fullDetails: { points: s.points, closed: s.closed } }; };
  const read = (ids: string[]) => ({ success: true, data: { results: ids.map(block) } });
  const vid = (id: string, item: string) => files.set(`${id}.vid`, { result_text: text([`viewItemDetails after ${id}`, JSON.stringify(read([item]))]), notes: '' });
  const add = (id: string, item: string, type: string, from: number, input: Rec, points: P[]) => {
    shapes.set(item, { type, from, points, closed: true });
    store(id, 'addShape', { trackId: TRACK, timelineStart: from, ...input }, { success: true, data: { itemId: item, trackId: TRACK } }); vid(id, item);
  };

  store('S00', 'manageTrack', { action: 'create', kind: 'overlay' }, { success: true, data: { track: { id: TRACK, kind: 'overlay' } } });
  add('A01', 'shape_rect', 'rectangle', 0, { shape: 'rectangle', bounds: { x: 100, y: 200, width: 320, height: 240 } }, RECT);
  add('A02', 'shape_tri', 'triangle', 5, { shape: 'triangle', bounds: { cx: 960, cy: 540, width: 300, height: 200 } }, TRI);
  add('A03', 'shape_ell', 'ellipse', 10, { shape: 'ellipse', bounds: { x: 0, y: 0, width: 400, height: 200 } }, ellipse(0, 0, 400, 200));
  add('A04', 'shape_star', 'star', 15, { shape: 'star', bounds: { x: 1000, y: 100, width: 320, height: 240 } }, star(1000, 100, 320, 240));
  add('A05', 'shape_custom', 'custom', 20, { points: CUSTOM }, CUSTOM);
  // `hexagon` is not a preset: the helper's schema refuses it (tickets T06 runtime fixture 5).
  store('A06', 'addShape', { trackId: TRACK, timelineStart: 25, shape: 'hexagon', bounds: { x: 0, y: 0, width: 100, height: 100 } },
    { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for addShape', message: '$.shape: must be one of rectangle, ellipse, triangle, pentagon, star, heart', details: { errors: [{ path: '$.shape', code: 'ENUM', message: 'must be one of rectangle, ellipse, triangle, pentagon, star, heart' }] } });
  // Remove the custom path's last point: 5 anchors left.
  shapes.get('shape_custom')!.points = CUSTOM.slice(0, 5);
  store('W01', 'writeShapePoints', { itemId: 'shape_custom', remove: [5] }, { success: true }); vid('W01', 'shape_custom');
  // The mask step (T12) and a frame capture: not compared by this replay.
  store('M01', 'writeMaskPoints', { itemId: 'shape_rect', masks: [{ shape: 'ellipse', mode: 'add', feather: 20, expansion: 10 }] }, { success: true });
  store('R00', 'viewItemDetails', { itemIds: [...shapes.keys()] }, read([...shapes.keys()]));
  store('C00', 'captureFrame', { timestamps: [1], quality: 'high' }, { success: true, data: { frames: 1 } });
  if (o.exportFrames) {
    // The media under the shapes: S4 (black, 3 s) at 0 s, so the export starts at 0 s, then S1 (10 s) at 3 s with an ellipse mask.
    store('V00', 'manageTrack', { action: 'create', kind: 'video', position: 'bottom' }, { success: true, data: { track: { id: 'track_vid', kind: 'video' } } });
    store('V01', 'addMedia', { trackId: 'track_vid', timelineStart: 0, items: [{ assetId: 'video_s4' }] }, { success: true, data: { addedItemIds: ['media_s4'] } });
    store('V02', 'addMedia', { trackId: 'track_vid', timelineStart: 3, items: [{ assetId: 'video_s1' }] }, { success: true, data: { addedItemIds: ['media_s1'] } });
    store('M02', 'createMask', { itemId: 'media_s1', shape: 'ellipse', bounds: MASK_BOUNDS, timelineSeconds: 4, mode: 'add' }, { success: true });
    store('x001', 'exportProject', {}, o.x001Refused ? { success: false, code: 'SEEDED', error: 'a refused export (synthetic)' } : { success: true });
    // After x001: replayed and compared, but not in the exported state.
    add('A07', 'shape_after', 'rectangle', 25, { shape: 'rectangle', bounds: { x: 100, y: 1500, width: 200, height: 100 } },
      [xy(100, 1500), xy(300, 1500), xy(300, 1600), xy(100, 1600)].map(anchor => ({ anchor })));
    if (o.refusedExport) store(G04_REFUSED_EXPORT, 'exportProject', {}, { success: false, code: 'SEEDED', error: 'a refused export (synthetic)' });
    await mkdir(path.join(dir, 'frames', 'export'), { recursive: true });
    await writeFile(path.join(dir, 'assets.json'), JSON.stringify({ video_s1: 'S1', video_s4: 'S4' }, null, 2));
    for (const name of G04_EXPORT.frames) {
      const f = Number(new RegExp(G04_FRAME_NAME).exec(name)![4]), rgb = drawG04Frame(f);
      if (o.exportFault && name === G04_EXPORT_FAULT.file) rgb.fill(128, 1536 * FW * 3);
      await writeFile(path.join(dir, 'frames', 'export', name), png8(FW, FH, rgb));
    }
  }

  const calls = [steps];
  await mkdir(path.join(dir, 'results'), { recursive: true });
  for (const [id, record] of files) await writeFile(path.join(dir, 'results', `${id}.json`), JSON.stringify(record, null, 2));
  await writeFile(path.join(dir, 'calls.json'), JSON.stringify(calls, null, 2));
  return { calls, ...SYNTHETIC_FIELDS, blockBase: base };
}
