// SPDX-License-Identifier: AGPL-3.0-only
// `parity --g06-export --sequence <tl-B-scenario.json> --xapp-ref <tl-ref dir> [--output <dir>]`
// (--xapp-ref is tl-B's own reference, tl-ref: the replay is checked edit by edit against its command-results.json, 29 results.
// ref-export holds the mg.add scenario's 24 and is refused on count; review r3 R3-1.)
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
//   4. The sample times left out come from parity/g06-not-scored.json, the one source (RC 5.6 part 2: Xapp's black 04 / 05 / 14,
//      Q5, Q6, Q7, and D29's two; 37 of 180). --not-scored is retired and refused. 06 without the tint (D25) is already in the timeline scenario's code (RC 5.6 part 3): one reference, no switch.
// The reference is the runner layout (RC 5.6 part 1): frames.json version 2 and frames/NNNN.png, entry i at sampleTimesMs[i].
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Json } from './normalise';
import { compareFrames, inside, resolvedDestination, type Frame, type Scenario } from './runner';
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
/** A list of sample times in ms, each one of the scenario's sample times, none twice. */
export function notScored(json: unknown, sampleTimesMs: number[]): Set<number> {
  if (!Array.isArray(json) || !json.every(t => typeof t === 'number' && Number.isFinite(t))) throw Error('The not-scored list must be an array of sample times in ms');
  const unknown = json.filter(t => !sampleTimesMs.includes(t)), twice = json.filter((t, i) => json.indexOf(t) !== i);
  if (unknown.length) throw Error(`The not-scored list names ${unknown.join(', ')} ms, which are not sample times of the scenario`);
  if (twice.length) throw Error(`The not-scored list names ${[...new Set(twice)].join(', ')} ms more than once`);
  return new Set(json as number[]);
}
/** The one source of the frames left out (RC 5.6 §2, with D29's two): 37 of the 180 samples. */
export const NOT_SCORED_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'g06-not-scored.json');
/** The 180-sample reference whose indices g06-not-scored.json's entries are (RC 5.6 part 1). */
export const FULL_SAMPLES = 180;
/** The times of g06-not-scored.json's entries that this reference has. Times are the key. For the 180-sample reference each
 *  entry's index must give its time in sampleTimesMs; a partial reference (a bisecting part) takes the entries whose time it has,
 *  with no index check (review N4, D26). Every failure names the file (N6). */
export async function loadNotScored(sampleTimesMs: number[], file = NOT_SCORED_FILE): Promise<{ times: number[]; skippedIndexCheck: boolean }> {
  const text = await readFile(file, 'utf8').catch(() => { throw Error(`No not-scored list at ${file}`); });
  let json: unknown;
  try { json = JSON.parse(text); } catch (e) { throw Error(`${file} is not valid JSON (${(e as Error).message})`); }
  const entries = json && typeof json === 'object' && !Array.isArray(json) ? (json as Rec).entries : undefined;
  if (!Array.isArray(entries) || !entries.every(e => { const x = e as Rec; return !!x && typeof x === 'object' && typeof x.index === 'number' && typeof x.timeMs === 'number'; }))
    throw Error(`${file}: not { entries: [{ index, timeMs, … }, …] }`);
  const rows = entries as unknown as { index: number; timeMs: number }[], full = sampleTimesMs.length === FULL_SAMPLES;
  if (full) {
    const bad = rows.filter(e => sampleTimesMs[e.index] !== e.timeMs).map(e => JSON.stringify(e));
    if (bad.length) throw Error(`${file}: ${bad.length} entries whose index does not give their timeMs in the reference's sampleTimesMs: ${bad.join(', ')}`);
  }
  const times = rows.map(e => e.timeMs).filter(t => full || sampleTimesMs.includes(t));
  try { notScored(times, sampleTimesMs); } catch (e) { throw Error(`${file}: ${(e as Error).message}`); }
  return { times, skippedIndexCheck: !full };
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
/** Frames a…b in seconds, asked at mid-frame times [(a + 0.25) / fps, (b + 0.75) / fps]: floor(start × fps) = a and
 *  ceil(end × fps) − 1 = b with or without rangeFrameSpan's 1e-9, as Xapp rounds a range with no slack (lane R). One frame when
 *  a = b (g08-export's rangeOf gives [a, a] an empty range, which the export refuses). Capped at the timeline. */
export const frameSpan = ([a, b]: [number, number], fps: number, durationMs: number) => ({ startS: (a + 0.25) / fps, endS: Math.min((b + 0.75) / fps, durationMs / 1000) });

/** Scores the document's export against the reference. `scenario` gives the gate, the overrides and the assets. */
export async function scoreExport(doc: ProjectDocument, scenario: Scenario, reference: G06Reference, out: string, o: G06Options = {}) {
  // Our range frame M is timeline frame M (a range has shiftMs 0), but the reference is Xapp's full export, which drops a leading
  // gap (§53.8.2): with a gap, its frame N shows a later timeline frame. Refused, not guessed (review N3, D26).
  const shiftMs = exportPlan(doc).shiftMs;
  if (shiftMs > 0) throw Error(`The document starts with a ${shiftMs} ms gap. The reference is Xapp's full export, which drops it (§53.8.2), so its frames cannot be placed on our timeline`);
  const plan = exportPlan(doc, { startS: 0, endS: (doc.duration ?? 8000) / 1000 }), project = scenario.project as Rec, { width: W, height: H } = doc.size ?? { width: 1080, height: 1920 };
  const minSsim = scenario.tolerance?.minSsim, maxPixelError = scenario.tolerance?.maxPixelError;
  if (minSsim === undefined) throw Error('No SSIM gate: the scenario has no tolerance.minSsim');
  const overrides = (project.itemFrameOverrides ?? {}) as unknown as Overrides, skip = notScored(o.notScored ?? [], reference.sampleTimesMs);
  const all = reference.sampleTimesMs.map((t, index) => ({ index, t, ...ourFrame(doc, t, overrides) }));
  const scored = all.filter(s => !skip.has(s.t)), problems: Rec[] = [];
  for (const s of scored.filter(s => s.M < 0 || s.M >= plan.count)) problems.push({ index: s.index, timeMs: s.t, N: s.N, M: s.M, note: `our frame ${s.M} is outside the export (${plan.count} frames)` });
  const inPlan = scored.filter(s => s.M >= 0 && s.M < plan.count);
  await mkdir(out, { recursive: true });
  const media = await mediaFiles((project.assets ?? {}) as Record<string, string>, out);
  const runs = await (o.exporter ?? ((d, m, r, dir) => exportRanges(d, m, r, dir, { title: 'G-06 export', span: frameSpan })))(doc, media, clusters([...new Set(inPlan.map(s => s.M))]), out);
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

/** The reference's command-results.json: one stored result per scenario edit, edit i at index i (as runner.ts reads it). */
export async function readStoredResults(base: string, edits: number): Promise<Json[]> {
  const file = path.join(base, 'command-results.json');
  const text = await readFile(file, 'utf8').catch(() => { throw Error(`No command-results.json at ${file}: the replay cannot be checked against the stored results`); });
  let json: unknown;
  try { json = JSON.parse(text); } catch (e) { throw Error(`${file} is not valid JSON (${(e as Error).message})`); }
  if (!Array.isArray(json) || json.length !== edits) throw Error(`${file} holds ${Array.isArray(json) ? `${json.length} results` : 'no results array'}, the scenario ${edits} edits`);
  return json as Json[];
}
/** Our results against the stored ones, edit by edit (review N0): the same success, and the same code when both refuse. tl-B refuses
 *  6 edits on purpose (16, 19, 22, 24, 26, 27) and Xapp refused them too, so only a difference counts. One line per difference: the
 *  edit's index and tool, ours and theirs. runner.ts compares the whole JSON inline (ids and messages included), so it is not reused. */
export function resultMismatches(edits: Scenario['edits'], ours: Json[], stored: Json[]): string[] {
  const said = (r: Json) => { const o = (r && typeof r === 'object' && !Array.isArray(r) ? r : {}) as Rec; return o.success === true ? 'success' : `refused ${String(o.code ?? '(no code)')}`; };
  return ours.flatMap((r, i) => said(r) === said(stored[i]) ? [] : [`edit ${i} ${edits[i].tool}: ours ${said(r)}, theirs ${said(stored[i])}`]);
}
type MgAdapter = ReturnType<typeof import('../apps/web/src/mg/adapter').createAdapter>;
/** The scenario replayed on T08's MG adapter; returns its timeline document and the mg.add graphics it leaves out of the export.
 *  A result that differs from the stored one stops the run: a dropped graphic would otherwise show up only as low SSIM blamed on
 *  the export. `adapter` is for tests. */
export async function replayDocument(scenario: Scenario, stored: Json[], adapter?: MgAdapter): Promise<{ doc: ProjectDocument; notExported: number }> {
  adapter ??= (await import('../apps/web/src/mg/adapter')).createAdapter();
  try {
    await adapter.open(structuredClone(scenario.project), { noProvider: true });
    const results: Json[] = [];
    for (const step of scenario.edits) results.push(await adapter.execute(step.tool, structuredClone(step.input)));
    const differ = resultMismatches(scenario.edits, results, stored);
    if (differ.length) throw Error(`The replay of ${scenario.name} differs from the stored results at ${differ.length} of ${results.length} edits, so its document is not the scenario's: ${differ.join('; ')}`);
    const project = await adapter.project() as Rec;
    if (!project.document) throw Error('The scenario made no timeline call, so the MG adapter holds no document to export (use the timeline scenario, RC 5.6 part 4)');
    return { doc: project.document as unknown as ProjectDocument, notExported: Array.isArray(project.graphics) ? project.graphics.length : 0 };
  } finally { await adapter.close?.(); }
}

/** The whole run: reference read and checked first, then the replay, the export and the score; report.json and ssim.tsv in `output`. */
export async function runG06Export(scenarioFile: string, referenceDir: string, o: { exporter?: Exporter; output?: string; notScoredFile?: string; adapter?: MgAdapter } = {}) {
  if (o.notScoredFile !== undefined) throw Error('--not-scored is retired; the list comes from parity/g06-not-scored.json');
  const scenario = JSON.parse(await readFile(scenarioFile, 'utf8')) as Scenario, out = await resolvedDestination(path.resolve(o.output ?? 'parity-reports/g06-export'));
  const base = await realpath(referenceDir).catch(() => { throw Error(`No reference directory ${referenceDir}`); });
  if (inside(base, out) || inside(out, base)) throw Error('--output and --xapp-ref overlap or alias: the run would write into the reference (as runner.ts refuses)');
  const size = { width: Number((scenario.project as Rec).width ?? 1080), height: Number((scenario.project as Rec).height ?? 1920) };
  const reference = await readReference(base, scenario.sampleTimesMs, size);
  const stored = await readStoredResults(base, scenario.edits.length), skip = await loadNotScored(reference.sampleTimesMs);
  const { doc, notExported } = await replayDocument(scenario, stored, o.adapter);
  const report = { version: 1, golden: 'G-06', export: 'real (I420, H.264)', scenario: scenario.name,
    notExported: { graphics: notExported, note: 'mg.add graphics sit on the adapter\'s own layer, not in the document, so the export has none of them' },
    ...await scoreExport(doc, scenario, reference, out, { exporter: o.exporter, notScored: skip.times }),
    // In report.json too, so each partial reference's applied count can be quoted (N4, lane R).
    notScored: { applied: skip.times.length, times: [...skip.times].sort((x, y) => x - y), skippedIndexCheck: skip.skippedIndexCheck } };
  await writeFile(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
  return report;
}
