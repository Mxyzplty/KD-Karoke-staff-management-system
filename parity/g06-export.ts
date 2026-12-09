// SPDX-License-Identifier: AGPL-3.0-only
// `parity --g06-export --sequence <tl-B-scenario.json> --xapp-ref <ref-export dir> [--not-scored <times.json>] [--output <dir>]`
// (T16 W13; plan row R19; lane A ruling 14 Nov, option A): the stored G-06 motion-graphic suite through Cutframe's real export
// (I420 + H.264), the path the `--sequence` runner never reaches. It replaces research's private g06_export.mts once its per-frame
// SSIMs equal the script's to 4 decimals (RC 5.4; lane R runs that compare on ssim.tsv). It does the script's four things:
//   1. The calls stay T08's: the timeline scenario (RC 5.6 part 4: tl-B, agent tools on a real timeline) is replayed on T08's MG
//      adapter (apps/web/src/mg/adapter.ts) and only its timeline document is exported. No EditorAdapter, no parity/runner.ts change.
//      Graphics placed with mg.add sit on the adapter's own layer, not in the document, so the export has none of them; their count
//      is reported (notExported).
//   2. Xapp's off-by-one graphic frames (RC 1.3 item 4, 5.6 part 4): for a sample at t ms, N = round(t × fps / 1000) is Xapp's
//      export frame; the graphic drawn at frame N whose project.itemFrameOverrides entry for t is the printed frame p gives our
//      export frame M = N − (natural − p), natural being the graphic frame our timeline gives at N. No entry: M = N.
//   3. Our frames are decoded by ffmpeg with the stream's tags (g08-export.ts decodeFrames) and scored with the runner's
//      compareFrames against the reference's 16-bit PNGs; the gate is the scenario's tolerance (minSsim, maxPixelError).
//   4. --not-scored names sample times in ms that are left out (RC 5.6 part 2: Xapp's black 04 / 05 / 14, Q5, Q6, Q7, and D29's
//      two). 06 without the tint (D25) is already in the timeline scenario's code (RC 5.6 part 3): one reference, no switch.
// The reference is the runner layout (RC 5.6 part 1): frames.json version 2 and frames/NNNN.png, entry i at sampleTimesMs[i].
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';
import { compareFrames, inside, type Frame, type Scenario } from './runner';
import { decodePng16, sha256, validateFramesMeta } from './frames';
import { clusters, decodeFrames, exportRanges, type RangeRun } from './g08-export';
import { exportPlan, fpsOf, framePlan, frameTime } from '../apps/web/src/render/model';
import type { ProjectDocument } from '../apps/web/src/store/model';

type Rec = { [key: string]: Json };
type Overrides = Record<string, Record<string, number>>;

// ---- 2. The off-by-one match.
/** Xapp's frame N for the sample at timeMs and our export frame M for it (header item 2). `owners` are the items whose override
 *  table has timeMs; `note` says when none of them is drawn at N (then M = N). Two drawn graphics that need different shifts
 *  cannot share one export frame: refused. */
export function ourFrame(doc: ProjectDocument, timeMs: number, overrides: Overrides = {}) {
  const fps = fpsOf(doc), N = Math.round(timeMs * fps / 1000), key = String(timeMs);
  const owners = Object.keys(overrides).filter(id => overrides[id][key] !== undefined).sort(), shifts = new Map<number, string[]>();
  for (const d of framePlan(doc, frameTime(N, fps)).draws) {
    const printed = overrides[d.item.id]?.[key];
    if (d.kind !== 'motionGraphic' || printed === undefined || !d.graphic) continue;
    const s = d.graphic.frame - printed;
    shifts.set(s, [...shifts.get(s) ?? [], d.item.id]);
  }
  if (shifts.size > 1) throw Error(`Sample ${timeMs} ms: the graphics drawn at frame ${N} need different frame shifts (${[...shifts].map(([s, ids]) => `${ids.join(', ')}: ${s}`).join('; ')}); one export frame cannot match them all`);
  const [shift, items] = [...shifts][0] ?? [0, []];
  const note = owners.length && !items.length ? `override item(s) ${owners.join(', ')} not drawn at frame ${N}; M = N` : undefined;
  return { N, M: N - shift, shift, items: owners, ...note ? { note } : {} };
}

// ---- 4. The not-scored list.
/** --not-scored: a JSON array of sample times in ms, each one of the scenario's sample times, none twice. */
export function notScored(json: unknown, sampleTimesMs: number[]): Set<number> {
  if (!Array.isArray(json) || !json.every(t => typeof t === 'number' && Number.isFinite(t))) throw Error('--not-scored must be a JSON array of sample times in ms');
  const unknown = json.filter(t => !sampleTimesMs.includes(t)), twice = json.filter((t, i) => json.indexOf(t) !== i);
  if (unknown.length) throw Error(`--not-scored names ${unknown.join(', ')} ms, which are not sample times of the scenario`);
  if (twice.length) throw Error(`--not-scored names ${[...new Set(twice)].join(', ')} ms more than once`);
  return new Set(json as number[]);
}

// ---- Media: the scenario's project.assets (agent id → data URL) as files, in the order the project store gives the same agent
// ids (store/database.ts: `<type>_<n>`, counted per type from 1), so each graphic's getAssetUrl("<id>") reaches its asset.
const EXT: Record<string, string> = { 'video/mp4': 'mp4', 'image/png': 'png', 'image/jpeg': 'jpg', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };
export function assetOrder(assets: Record<string, string>): { id: string; mime: string; bytes: Buffer }[] {
  const rows = Object.entries(assets).map(([id, url]) => {
    const m = /^(video|image|audio)_(\d+)$/.exec(id), d = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    if (!m) throw Error(`project.assets ${id}: not an agent id <video|image|audio>_<n>, so the project store cannot give it back`);
    if (!d || !EXT[d[1]]) throw Error(`project.assets ${id}: not a base64 data URL of ${Object.keys(EXT).join(', ')}`);
    if (d[1].split('/')[0] !== m[1]) throw Error(`project.assets ${id}: a ${d[1]} file under a ${m[1]} id`);
    return { id, type: m[1], n: Number(m[2]), mime: d[1], bytes: Buffer.from(d[2], 'base64') };
  }).sort((a, b) => a.type.localeCompare(b.type) || a.n - b.n);
  for (const type of new Set(rows.map(r => r.type))) {
    const ns = rows.filter(r => r.type === type).map(r => r.n);
    if (ns.some((n, i) => n !== i + 1)) throw Error(`project.assets: the ${type} ids must be ${type}_1 … ${type}_${ns.length} (the store counts from 1), not ${ns.map(n => `${type}_${n}`).join(', ')}`);
  }
  return rows.map(({ id, mime, bytes }) => ({ id, mime, bytes }));
}
async function mediaFiles(assets: Record<string, string>, out: string): Promise<Record<string, string>> {
  const dir = path.join(out, 'media'), files: Record<string, string> = {};
  await mkdir(dir, { recursive: true });
  for (const a of assetOrder(assets)) { const f = path.join(dir, `${a.id}.${EXT[a.mime]}`); await writeFile(f, a.bytes); files[a.id] = f; }
  return files;
}

// ---- The reference (RC 5.6 part 1): frames.json version 2 and frames/NNNN.png, read and hash-checked before any export.
export type G06Reference = { sampleTimesMs: number[]; frame: (i: number) => Promise<Frame> };
export async function readReference(dir: string, sampleTimesMs: number[], size: { width: number; height: number }): Promise<G06Reference> {
  const base = await realpath(dir), meta = JSON.parse(await readFile(path.join(base, 'frames.json'), 'utf8').catch(() => { throw Error(`No frames.json in ${dir}`); }));
  validateFramesMeta(meta);
  if (JSON.stringify(meta.sampleTimesMs) !== JSON.stringify(sampleTimesMs)) throw Error('The reference sampleTimesMs differ from the scenario\'s (RC 5.6: both are the same 180 times in the same order)');
  const files = await Promise.all(meta.frames.map(async (f, i) => {
    if (f.width !== size.width || f.height !== size.height) throw Error(`Reference entry ${i} is ${f.width}×${f.height}, the document ${size.width}×${size.height}`);
    const file = await realpath(path.join(base, f.file));
    if (!inside(base, file)) throw Error(`Reference entry ${i} escapes the reference directory`);
    if (sha256(await readFile(file)) !== f.sha256) throw Error(`Reference frame file hash mismatch: ${f.file}`);
    return file;
  }));
  return { sampleTimesMs: meta.sampleTimesMs, frame: async i => {
    const bytes = await readFile(files[i]);
    if (sha256(bytes) !== meta.frames[i].sha256) throw Error(`Reference frame file changed during the run: ${meta.frames[i].file}`);
    return decodePng16(bytes);
  } };
}

// ---- 3. Scoring.
export type G06Row = { index: number; timeMs: number; N: number; M: number; shift: number; items: string[]; ssim: number; mse: number; maxPixelError: number; note?: string };
/** RGBA bytes (ffmpeg's decode) as a runner Frame. */
export const toFrame = (rgba: Uint8Array, width: number, height: number): Frame => ({ width, height, rgba: Float64Array.from(rgba, v => v / 255) });
/** One line per scored frame, `index<TAB>timeMs<TAB>N<TAB>ssim` (6 decimals), in sample order: what lane R diffs against the script. */
export const ssimTable = (rows: G06Row[]) => 'index\ttimeMs\tN\tssim\n' + [...rows].sort((a, b) => a.index - b.index).map(r => `${r.index}\t${r.timeMs}\t${r.N}\t${r.ssim.toFixed(6)}`).join('\n') + '\n';

export type Exporter = (doc: ProjectDocument, media: Record<string, string>, ranges: [number, number][], out: string) => Promise<RangeRun[]>;
export type G06Options = { notScored?: number[]; exporter?: Exporter };
/** Scores the document's export against the reference. `scenario` gives the gate, the overrides and the assets. */
export async function scoreExport(doc: ProjectDocument, scenario: Scenario, reference: G06Reference, out: string, o: G06Options = {}) {
  const plan = exportPlan(doc), project = scenario.project as Rec, { width: W, height: H } = doc.size ?? { width: 1080, height: 1920 };
  if (plan.shiftMs > 0) throw Error(`The document starts with a ${plan.shiftMs} ms gap, which Cutframe's full export drops (§53.8.2); stored frames cannot be placed on the timeline`);
  const minSsim = scenario.tolerance?.minSsim, maxPixelError = scenario.tolerance?.maxPixelError;
  if (minSsim === undefined) throw Error('No SSIM gate: the scenario has no tolerance.minSsim');
  const overrides = (project.itemFrameOverrides ?? {}) as unknown as Overrides, skip = notScored(o.notScored ?? [], reference.sampleTimesMs);
  const all = reference.sampleTimesMs.map((t, index) => ({ index, t, ...ourFrame(doc, t, overrides) }));
  const scored = all.filter(s => !skip.has(s.t)), problems: Rec[] = [];
  for (const s of scored.filter(s => s.M < 0 || s.M >= plan.count)) problems.push({ index: s.index, timeMs: s.t, N: s.N, M: s.M, note: `our frame ${s.M} is outside the export (${plan.count} frames)` });
  const inPlan = scored.filter(s => s.M >= 0 && s.M < plan.count);
  await mkdir(out, { recursive: true });
  const media = await mediaFiles((project.assets ?? {}) as Record<string, string>, out);
  const runs = await (o.exporter ?? ((d, m, r, dir) => exportRanges(d, m, r, dir, { title: 'G-06 export' })))(doc, media, clusters([...new Set(inPlan.map(s => s.M))]), out);
  const rows: G06Row[] = [];
  for (const run of runs) {
    const [a, b] = run.range, want = inPlan.filter(s => s.M >= a && s.M <= b);
    if (run.error !== undefined || !run.file) { for (const s of want) problems.push({ index: s.index, timeMs: s.t, N: s.N, M: s.M, note: `the export of frames ${a}-${b} failed`, error: run.error ?? null }); continue; }
    if (run.frames !== b - a + 1) throw Error(`The export of frames ${a}-${b} has ${run.frames} frames`);
    const ours = decodeFrames(run.file, [...new Set(want.map(s => s.M - a))], W, H);
    for (const s of want) rows.push({ index: s.index, timeMs: s.t, N: s.N, M: s.M, shift: s.shift, items: s.items, ...compareFrames(toFrame(ours.get(s.M - a)!, W, H), await reference.frame(s.index)), ...s.note ? { note: s.note } : {} });
  }
  rows.sort((x, y) => x.index - y.index);
  const failed = rows.filter(r => r.ssim < minSsim || maxPixelError !== undefined && r.maxPixelError > maxPixelError).map(r => r.index);
  await writeFile(path.join(out, 'ssim.tsv'), ssimTable(rows));
  const ssims = rows.map(r => r.ssim);
  return { status: failed.length || problems.length ? 'failed' : rows.length ? 'passed' : 'uncompared', tolerance: { minSsim, maxPixelError: maxPixelError ?? null },
    samples: all.length, notScored: [...skip].sort((x, y) => x - y), scored: rows.length, passed: rows.length - failed.length, failed,
    lowestSsim: ssims.length ? Math.min(...ssims) : null, meanSsim: ssims.length ? ssims.reduce((x, y) => x + y, 0) / ssims.length : null,
    problems, media: Object.keys(media), ranges: runs.map(r => ({ range: r.range, file: r.file ?? null, error: r.error ?? null })), rows };
}

/** The scenario replayed on T08's MG adapter; returns its timeline document and the mg.add graphics it leaves out of the export. */
export async function replayDocument(scenario: Scenario): Promise<{ doc: ProjectDocument; notExported: number }> {
  const { createAdapter } = await import('../apps/web/src/mg/adapter'), adapter = createAdapter();
  try {
    await adapter.open(structuredClone(scenario.project), { noProvider: true });
    for (const step of scenario.edits) await adapter.execute(step.tool, structuredClone(step.input));
    const project = await adapter.project() as Rec;
    if (!project.document) throw Error('The scenario made no timeline call, so the MG adapter holds no document to export (use the timeline scenario, RC 5.6 part 4)');
    return { doc: project.document as unknown as ProjectDocument, notExported: Array.isArray(project.graphics) ? project.graphics.length : 0 };
  } finally { await adapter.close?.(); }
}

/** The whole run: reference read and checked first, then the replay, the export and the score; report.json and ssim.tsv in `output`. */
export async function runG06Export(scenarioFile: string, referenceDir: string, o: G06Options & { output?: string; notScoredFile?: string } = {}) {
  const scenario = JSON.parse(await readFile(scenarioFile, 'utf8')) as Scenario, out = path.resolve(o.output ?? 'parity-reports/g06-export');
  const size = { width: Number((scenario.project as Rec).width ?? 1080), height: Number((scenario.project as Rec).height ?? 1920) };
  const reference = await readReference(referenceDir, scenario.sampleTimesMs, size);
  const skip = o.notScored ?? (o.notScoredFile ? JSON.parse(await readFile(o.notScoredFile, 'utf8')) : []);
  notScored(skip, reference.sampleTimesMs);
  const { doc, notExported } = await replayDocument(scenario);
  const report = { version: 1, golden: 'G-06', export: 'real (I420, H.264)', scenario: scenario.name,
    notExported: { graphics: notExported, note: 'mg.add graphics sit on the adapter\'s own layer, not in the document, so the export has none of them' },
    ...await scoreExport(doc, scenario, reference, out, { ...o, notScored: skip }) };
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}
