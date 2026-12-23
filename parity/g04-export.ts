// SPDX-License-Identifier: AGPL-3.0-only
// `parity --golden G-04 … --export --frame-name <regex> --frame-time-unit frame --assets <assets.json> [--media S1=<file>]
// [--media S4=<file>]` (tickets T27 Build 3 and 4, "What is stored for G-04"; lane A's rulings of 13 Dec 05:51 and 06:12): the
// replayed project (parity/g04.ts runG04, the state at its exportProject step x001 or at the end) is exported by Cutframe's own export
// in headless Chromium (parity/g08-export.ts exportRanges, one range export per cluster of stored frames). Each stored frame
// frames/export/ex-<group>-<name>-t<s>s-f<f>.png (1080 × 1920, 30 fps) is paired with Cutframe's exported frame f, both decoded by
// ffmpeg to RGBA, and passes at SSIM >= 0.98: the mean SSIM over 8 × 8 windows of Rec. 709 luma (parity/transition-metrics.ts, the
// metric of G-08's and T16a's export checks).
// The frame index: --frame-name's group 4 is f and group 3 is t in seconds; f = round(30 × t) is checked on probe names first, so a
// regex that pairs the wrong group is refused (own provisional reading of the ticket's name layout).
// The media: the stored S1 and S4 asset ids (--assets) are placed as '@S1' / '@S4' and uploaded from --media (SHA-256 recorded, not
// checked) or from the fixture store (manifest-checked). A missing frames/export/ leaves the export uncompared (own provisional), and so
// does a missing stored frame: the frames there are compared, but the export never passes on them alone (l.552; main session, item 132).
// Run by Author on D2 only; implementers test it with an injected exporter (tests/t27-g04-export.test.ts).
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';
import { inside } from './runner';
import { sha256 } from './fixtures';
import { clusters, decodeFrames, exportRanges, MIN_SSIM, ssim, storeFile, videoSize, type RangeRun } from './g08-export';
import { frameSpan } from './g06-export';
import { exportPlan, fpsOf } from '../apps/web/src/render/model';
import type { ProjectDocument } from '../apps/web/src/store/model';

export type G04FrameDiff = { part: 'frame'; path: string; frame: number; expected: Json; actual: Json; note?: string };
export type G04ExportResult = { diffs: G04FrameDiff[]; summary: { [key: string]: any }; uncompared?: string };
/** The export comparison runG04 calls (`export` option) with the exported state, where it was taken and the report directory. */
export type G04Export = (doc: ProjectDocument, at: string, out: string) => Promise<G04ExportResult>;
/** Exports frames a…b of `doc` per range (exportRanges' contract). */
export type G04Exporter = (doc: ProjectDocument, media: Record<string, string>, ranges: [number, number][], out: string) => Promise<RangeRun[]>;

const FPS = 30;
const STORE: Record<string, string> = { S1: 'synthetic/S1-framecount-1080x1920-30fps-10s.mp4', S4: 'synthetic/S4-black-1080x1920-3s.mp4' };
const PROBES = [{ name: 'ex-s-rectangle-t0.5s-f15.png', frame: 15 }, { name: 'ex-mm-ellipse-subtract-t12s-f360.png', frame: 360 }];
/** --frame-name and --frame-time-unit: group 4 = f, group 3 = t (s), f = round(30 × t); probe names first, then every stored name. */
export function g04FrameMapping(frameName: string, unit: string) {
  if (unit !== 'frame') throw Error(`--frame-time-unit must be frame for G-04 (got '${unit}'): the stored frames are paired by f (tickets T27, "What is stored for G-04")`);
  let re: RegExp;
  try { re = new RegExp(frameName); } catch (e) { throw Error(`--frame-name is not a valid regular expression: ${(e as Error).message}`); }
  const frameOf = (name: string) => {
    const m = re.exec(name), t = Number(m?.[3]), f = Number(m?.[4]);
    return m && Number.isFinite(t) && Number.isInteger(f) && f >= 0 && f === Math.round(FPS * t) ? f : null;
  };
  const wrong = PROBES.filter(p => frameOf(p.name) !== p.frame).map(p => `${p.name} → ${frameOf(p.name)} (want ${p.frame})`);
  if (frameOf('tampered.png') !== null) wrong.push('tampered.png gives a frame index');
  if (wrong.length) throw Error(`--frame-name does not map the G-04 frame names to f (group 3 = t in seconds, group 4 = f, f = round(30 × t)): ${wrong.join('; ')}`);
  return { pattern: frameName, unit: 'frame', fps: FPS, frameOf };
}

// ---- Media: the replay's asset ids g04-S1-<n> / g04-S4-<n> (parity/g04.ts exportAssets) become '@S1' / '@S4'.
const FIXTURE_ID = /^g04-(S1|S4)-\d+$/;
function withPlaceholders(doc: ProjectDocument): { doc: ProjectDocument; used: string[] } {
  const out = structuredClone(doc), used = new Set<string>();
  for (const i of out.items) {
    const id = i.metadata?.assetId;
    if (id === undefined) continue;
    const m = FIXTURE_ID.exec(String(id));
    if (!m) throw Error(`Item ${i.id} shows asset ${id}; the G-04 export runs S1 and S4 only`);
    used.add(m[1]); i.metadata = { ...i.metadata, assetId: `@${m[1]}` };
  }
  return { doc: out, used: [...used].sort() };
}

/** The stored export frames, one per 1 s slot at its mid-point (tickets T27 l.513-514, l.530). A list, not a count: a frame too many must not
 *  stand in for a missing one. `expected` replaces them for a synthetic folder, and the report says so. */
const FRAMES = Array.from({ length: 70 }, (_, i) => 15 + 30 * i);
export type G04CompareOptions = { frameName: string; frameTimeUnit: string; media?: { S1?: string; S4?: string }; store?: string; port?: number; exporter?: G04Exporter; expected?: number[] };
export function compareExport(referenceDir: string, o: G04CompareOptions): G04Export {
  const mapping = g04FrameMapping(o.frameName, o.frameTimeUnit);
  return async (doc, at, out) => {
    const fps = fpsOf(doc), plan = exportPlan(doc), store = o.store ?? process.env.CUTFRAME_FIXTURES;
    const summary: { [key: string]: any } = { at, fps, ssimThreshold: MIN_SSIM, frameName: o.frameName, frameTimeUnit: 'frame' };
    const base = await realpath(referenceDir), folder = await realpath(path.join(base, 'frames', 'export')).catch(() => undefined);
    if (!folder) return { diffs: [], summary, uncompared: `No frames/export/ folder in ${referenceDir}: the stored export frames are missing, so the export is not compared` };
    if (!inside(base, folder)) throw Error('frames/export/ escapes the reference directory');
    if (fps !== FPS) throw Error(`The exported state runs at ${fps} fps; the stored G-04 frames are at ${FPS} fps`);
    if (plan.shiftMs > 0) throw Error(`The exported state starts with a ${plan.shiftMs} ms gap, which Cutframe's full export drops (§53.8.2); stored frame indices cannot be placed on the timeline`);
    const stored: { file: string; frame: number }[] = [], byFrame = new Map<number, string>();
    for (const file of (await readdir(folder)).filter(n => n.toLowerCase().endsWith('.png')).sort()) {
      const frame = mapping.frameOf(file);
      if (frame === null) throw Error(`frames/export/${file}: --frame-name gives no f with f = round(30 × t) (group 3 = t, group 4 = f)`);
      if (byFrame.has(frame)) throw Error(`frames/export/${byFrame.get(frame)} and frames/export/${file} both name frame ${frame}`);
      byFrame.set(frame, file); stored.push({ file, frame });
    }
    stored.sort((a, b) => a.frame - b.frame);
    const expected = o.expected ?? FRAMES, missing = expected.filter(f => !byFrame.has(f));
    summary.expected = { frames: expected.length, list: expected, from: o.expected ? 'the expected option' : 'tickets T27' };
    const diffs: G04FrameDiff[] = [], past = stored.filter(s => s.frame >= plan.count), inPlan = stored.filter(s => s.frame < plan.count);
    for (const s of past) diffs.push({ part: 'frame', path: `frames/export/${s.file}`, frame: s.frame, expected: `frame ${s.frame}`, actual: null, note: `past the end of Cutframe's export (${plan.count} frames)` });

    const placed = withPlaceholders(doc), files: Record<string, string> = {}, mediaRows: Json[] = [];
    const extra = Object.keys(o.media ?? {}).filter(k => !placed.used.includes(k));
    if (extra.length) throw Error(`--media ${extra.join(', ')}: the exported state has no clip of ${extra.join(' or ')}`);
    for (const name of placed.used) {
      const given = o.media?.[name as 'S1' | 'S4'];
      if (given !== undefined) { const f = path.resolve(given); files[name] = f; mediaRows.push({ name, file: f, bytes: (await stat(f)).size, sha256: await sha256(f), check: 'recorded, not checked (--media)' }); continue; }
      const s = await storeFile(STORE[name], store); // throws without CUTFRAME_FIXTURES
      files[name] = s.file; mediaRows.push({ name, ...s, check: 'fixture manifest (size and SHA-256)' });
    }
    summary.media = mediaRows;
    const ranges = clusters(inPlan.map(s => s.frame));
    const exporter = o.exporter ?? ((d, m, r, dir) => exportRanges(d, m, r, dir, { port: o.port, title: 'G-04 export', persistent: true, span: frameSpan }));
    const runs = ranges.length ? await exporter(placed.doc, files, ranges, out) : [];
    summary.ranges = runs.map(r => ({ range: r.range, file: r.file ?? null, error: r.error ?? null }));
    const { width: W, height: H } = doc.size ?? { width: 1080, height: 1920 }, rows: { [key: string]: Json }[] = [];
    for (const run of runs) {
      const [a, b] = run.range, want = inPlan.filter(s => s.frame >= a && s.frame <= b);
      if (run.error !== undefined || !run.file) { for (const s of want) diffs.push({ part: 'frame', path: `frames/export/${s.file}`, frame: s.frame, expected: 'an exported frame', actual: run.error ?? null, note: `the export of frames ${a}-${b} failed` }); continue; }
      if (run.frames !== b - a + 1) throw Error(`The export of frames ${a}-${b} has ${run.frames} frames`);
      const exported = decodeFrames(run.file, want.map(s => s.frame - a), W, H);
      for (const s of want) {
        const png = path.join(folder, s.file), size = videoSize(png), at = `frames/export/${s.file}`, row: { [key: string]: Json } = { file: s.file, frame: s.frame };
        rows.push(row);
        if (size.width !== W || size.height !== H) { diffs.push({ part: 'frame', path: `${at}.size`, frame: s.frame, expected: [W, H], actual: [size.width, size.height] }); continue; }
        const v = row.ssim = ssim(exported.get(s.frame - a)!, decodeFrames(png, [0], W, H).get(0)!, W, H);
        if (v < MIN_SSIM) diffs.push({ part: 'frame', path: `${at}.ssim`, frame: s.frame, expected: `>= ${MIN_SSIM}`, actual: v });
      }
    }
    const values = rows.map(r => r.ssim).filter((v): v is number => typeof v === 'number');
    Object.assign(summary, { frames: values.length, minSsim: values.length ? Math.min(...values) : null, rows });
    return { diffs, summary, ...(missing.length ? { uncompared: `Stored frames are missing from frames/export/ (there: ${expected.length - missing.length} of ${expected.length}; missing: ${missing.map(f => `f${f}`).join(', ')}), so the export cannot pass` } : {}) };
  };
}
