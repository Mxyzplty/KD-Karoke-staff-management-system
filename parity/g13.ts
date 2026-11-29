// SPDX-License-Identifier: AGPL-3.0-only
// `parity --golden G-13 --xapp-ref <dir> …`: replays the stored golden tool suite G-13 (agent tool results §4: the 265 planned
// calls over all 64 tools; tickets T18 "Golden tool suite") one call at a time through the served path: the helper's schema
// check first (apps/helper/src/schemas.ts validate: a refusal there is INVALID_TOOL_INPUT and the tab never sees the call),
// then the tab's dispatcher (apps/web/src/agent/executor.ts: ledger, stale-read gate, the tool) over the direct-call harness.
// Per call it compares with `results/<id>.json`: `success`; `code`, or `error` where Xapp's result has no code (Cutframe's
// added code is ignored, documented improvement 1); the result shape (every key path of Xapp's result exists in Cutframe's
// with the same JSON type; paths only Cutframe has are listed, not failed); and for a schema refusal `details.errors[].path`
// (as a set). A text / image result (§4 rule 6) compares its block kinds. `message` and values are not compared.
// Reported, not failed (documentedDiffs): a code on every failure, patchCode failing on no match, the transition id in
// applyTransition data, D32's TRACK_LOCKED on a locked-track transition (T11 notes l.108), and any outcome of a call Xapp ran
// in a parallel block (serialised mutating calls; --parallel). Atomic writeMaskPoints and syncAndSwap placement (tickets l.293)
// change state, not the call result: syncAndSwap is uncompared here (analysis), a later diff after a failed writeMaskPoints
// is a real diff to read in context. Uncompared, each with a reason: tools not served yet (they fill in as T18 units land),
// calls the harness cannot run (browser renders, smart-mask transport, the export, asset analysis), the 7 skipped calls and
// the contract-checked ones (allowed-folder listing / import, background-removal completion). A schema refusal is compared
// even there: it happens before the tab. Run by Author on D2 only; implementers test it on synthetic folders
// (parity/g13-synthetic.ts). The stored layout (results.jsonl lines, result_text, placeholders, setup, extra lines) is lane R's part H (RC 8.1):
// everything that depends on it sits in "Stored layout" below.
import { mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, inside, resolvedDestination } from './runner';
import type { Json } from './normalise';
import { IdMap, isObj, learnCall, type Diff } from './g01';
import { validate } from '../apps/helper/src/schemas';
import { Executor } from '../apps/web/src/agent/executor';
import { SERVED_TOOLS } from '../apps/web/src/agent/protocol';
import type { AnalysisDeps } from '../apps/web/src/agent/tools/types';
import { usesTranscriptRange } from '../apps/web/src/analysis/ranges';
import { compileMotionGraphic } from '../apps/web/src/mg/compiler';
import { createEditor } from '../apps/web/src/timeline/harness';
import { setIdSource } from '../apps/web/src/timeline/model';
import type { Asset, AssetLink, RecordData } from '../apps/web/src/store/model';

type Rec = { [key: string]: Json };
export type G13Options = { assets?: Record<string, string>; parallel?: string[][]; output?: string };
export type Reason = 'not-served' | 'harness' | 'contract' | 'skipped' | 'no-xapp-result' | 'timing' | 'attempt-applied';
type StepReport = { id: string; tool: string; status: 'passed' | 'failed' | 'uncompared'; reason?: Reason; compared: string[]; diffs: Diff[]; documentedDiffs?: Diff[]; extraPaths?: string[]; note?: string };

// ---- Stored layout (lane R's part H, RC 8.1 H1–H6).
/** One `results.jsonl` line (H1); `results/<id>.json` hold the same fields. `input` is the input as sent (placeholders
 *  resolved, so it holds Xapp's generated values); `input_template` keeps the `<kind:name>` tokens (null on 2 extra lines). */
type Line = { id: string; tool: string; input_template: Json; input: Json; result_text: string };
/** results §4 "Not captured" (H4): the 7 calls skipped for unresolved placeholders; their line's text starts "SKIPPED:". */
export const SKIPPED = new Set(['L05', 'L06', 'L08', 'L09', 'L14', 'L15', 'L26']);
/** H1: the lines in file order (the replay order), extra lines (`.attempt1`, `.rerun`, `.undo`, …) included. */
export async function loadLines(dir: string): Promise<Line[]> {
  const text = await readFile(path.join(dir, 'results.jsonl'), 'utf8').catch(() => { throw Error(`${dir} has no results.jsonl (the stored G-13 layout, RC 8.1 H1)`); });
  return text.split(/\r?\n/).filter(l => l.trim()).map((l, i) => {
    const j = JSON.parse(l);
    if (!isObj(j) || typeof j.id !== 'string' || typeof j.tool !== 'string' || typeof j.result_text !== 'string') throw Error(`results.jsonl line ${i + 1}: needs id, tool and result_text`);
    return { ...j, input: typeof j.input === 'string' ? JSON.parse(j.input) : j.input ?? {} } as Line;
  });
}
/** H1 `result_text`: one JSON text (the call result); else text blocks, each after a `[block N]` header, and image blocks
 *  (`[image block N]` + a JSON naming the file in `frames/`); "SKIPPED: …" (not sent); a client ECONNRESET (no Xapp result).
 *  The code is read from the parsed object, never from `actual_code`. */
export type Parsed = { kind: 'call'; call: Rec } | { kind: 'blocks'; blocks: string[] } | { kind: 'skipped' } | { kind: 'reset' };
const HEADER = /^\[(image )?block \d+\]\s*$/;
export function parseResult(text: string): Parsed {
  if (text.startsWith('SKIPPED:')) return { kind: 'skipped' };
  try { const j = JSON.parse(text); if (isObj(j)) return { kind: 'call', call: j }; } catch { /* blocks or a transport failure */ }
  if (/ECONNRESET/.test(text) && !text.split(/\r?\n/).some(l => HEADER.test(l))) return { kind: 'reset' };
  const blocks: string[] = [];
  let body: string[] | null = null, image = false;
  const close = () => { if (body) blocks.push(image ? 'image' : isJson(body.join('\n').trim()) ? 'json' : 'text'); };
  for (const l of text.split(/\r?\n/)) { const m = HEADER.exec(l); if (m) { close(); body = []; image = !!m[1]; } else (body ??= []).push(l); }
  close();
  return { kind: 'blocks', blocks };
}
/** H2: `<kind:name>` tokens of the template → Xapp's value at the same place in `input`. */
const TOKEN = /^<([a-zA-Z]+):[^<>]+>$/;
function tokens(t: Json, v: Json, out: Map<string, Json>) {
  if (typeof t === 'string' && TOKEN.test(t)) out.set(t, v);
  else if (Array.isArray(t) && Array.isArray(v)) t.forEach((x, i) => tokens(x, v[i] ?? null, out));
  else if (isObj(t) && isObj(v)) for (const k of Object.keys(t)) tokens(t[k], v[k] ?? null, out);
}
/** H5: the placeholder kinds whose values are made per run (ids, UUIDs); the replay maps them through the ids it learned. */
const GENERATED = new Set(['track', 'item', 'items', 'group', 'effectInst', 'libasset', 'render']);
/** H6: why Xapp refused each `.attempt1` with STALE_READ_REFRESHED (reported when Cutframe's gate does not refuse it). */
const STALE_WHY: Record<string, string> = {
  E25: 'Xapp refused the first timeline write after applyPreset E22: it counts the applyPreset change like a user change for the read check (RC 8.1 H6, an inference from this one case; U2\'s gate is unchanged)',
  K08: 'Xapp refused a mask write to an item whose masks this session had not read or written (RC 8.1 H6)',
};
/** A schema error path in one form on both sides: `$.a.b[0]`, `/a/b/0` and `a.b.0` all read `a.b.0`. */
export const errorPath = (p: Json): string => String(p).replace(/^\$\.?/, '').replace(/^\//, '').replace(/\[(\d+)\]/g, '.$1').replace(/\//g, '.').replace(/^\./, '');
/** H3: the 4 uploads (speech = video_1, S1 = video_2, S3c = image_1, S3a = image_2); no tracks, stock, reference or allowed folder. */
export const G13_ASSETS: Record<string, string> = { video_1: 'tos-speech-45s', video_2: 'S1', image_1: 'S3c', image_2: 'S3a' };

// ---- Fixture media (fixtures/Cutframe test fixtures (C).md: S1 l.33 entry of G-01, S3a / S3c l.55–57, tos-speech-45s l.35).
const MEDIA: Record<string, { file: string; bytes: number; width: number; height: number; fps?: number; ms?: number; audio?: boolean }> = {
  S1: { file: 'S1-framecount-1080x1920-30fps-10s.mp4', bytes: 13871655, width: 1080, height: 1920, fps: 30, ms: 10000, audio: false },
  S3a: { file: 'S3a-gradient-1080x1920.png', bytes: 12612, width: 1080, height: 1920 },
  S3c: { file: 'S3c-text-on-alpha-1080x1920.png', bytes: 24596, width: 1080, height: 1920 },
  'tos-speech-45s': { file: 'tos-speech-45s.mp4', bytes: 8057475, width: 1280, height: 534, fps: 24, ms: 45000, audio: true },
};
/** One asset per entry (Xapp agent asset id → S1, S3a, S3c or tos-speech-45s, H3); the link's agent id is the Xapp id. */
export function suiteAssets(assets: Record<string, string>): { assets: Asset[]; links: AssetLink[] } {
  const out: { assets: Asset[]; links: AssetLink[] } = { assets: [], links: [] };
  for (const [xappId, name] of Object.entries(assets)) {
    const m = MEDIA[name];
    if (!m) throw Error(`--assets: unknown fixture '${name}' for ${xappId} (use ${Object.keys(MEDIA).join(', ')})`);
    const id = `g13-${name}-${out.assets.length + 1}`, video = m.ms !== undefined, type = video ? 'video' : 'image', mime = video ? 'video/mp4' : 'image/png';
    out.assets.push({ id, name: m.file, type, sizeBytes: m.bytes, mimeType: mime, folderId: null, created_at: '', recorded_at: null, location: null, durationMs: m.ms ?? null,
      processing_status: 'ready', last_error_code: null,
      media: { container: video ? 'mp4' : 'png', mimeType: mime, durationMs: m.ms ?? null, image: video ? null : { width: m.width, height: m.height },
        video: video ? { displayWidth: m.width, displayHeight: m.height, codedWidth: m.width, codedHeight: m.height, fps: m.fps, rotation: 0 } : null,
        audio: m.audio ? { codec: 'aac', sampleRate: 44100, channels: 2 } : null } } as unknown as Asset);
    out.links.push({ id: `g13:${id}`, projectId: 'g13', assetId: id, agent_id: xappId, content_type: type, added_at: '', deleted_at: null });
  }
  return out;
}

// ---- What the replay does not compare, and why.
const words = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? v.split(',') : []).map(s => s.trim());
/** Calls the direct-call harness cannot run: the reason, or null. */
function harnessReason(tool: string, input: Rec): string | null {
  if (tool === 'captureFrame') return 'browser-only render: the preview frame is drawn by the browser preview engine';
  if (tool === 'exportProject' || tool === 'getExportStatus') return 'the export runs in the browser (T16); results §4 needed only its result shape';
  if (['viewMaskFrame', 'previewSmartMask', 'trackSmartMask'].includes(tool)) return 'smart-mask transport: the source-frame decode and the segmentation run in the browser';
  if (tool === 'syncAndSwap' || tool === 'addCaptions' || tool === 'searchProjectAssets' || tool === 'searchUserLibrary' || (tool === 'addMedia' && usesTranscriptRange(input))
    || (tool === 'viewItemDetails' && words(input.include).some(w => w === 'transcript' || w === 'beats')))
    return 'needs the stored asset analysis (transcripts, beats, search; T19), which the direct-call harness does not have';
  if (['viewProjectAssets', 'addAssetToProject', 'searchExternalMedia', 'addExternalToProject'].includes(tool))
    return 'needs the project asset store and library (IndexedDB) and, for stock, the stock API key, which the direct-call harness does not have; contract-checked in tests/t18-*';
  if (tool === 'workspace' || tool === 'getAgentOverview')
    return 'needs the open project and its store (IndexedDB: template state, memory, project rows; T23), which the direct-call harness does not have: with none open, workspace answers WORKSPACE_UNAVAILABLE and getAgentOverview PROJECT_FORBIDDEN';
  return null;
}
/** results §4: checked against the contracts (tests/t18-*), not against G-13. */
const CONTRACT: Record<string, string> = {
  listAllowedDir: 'Xapp returned only allowed_dir_not_configured (results §4); the listing shape stays contract-checked',
  importFromAllowedDir: 'Xapp returned only allowed_dir_not_configured (results §4); the import shape stays contract-checked',
  removeBackground: 'the background-removal job never finished in Xapp\'s run (results §4); its completion stays contract-checked',
};

// ---- The call result.
type Shape = Map<string, string>;
const kind = (v: Json): string => v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
/** Every key path → its JSON type; array elements share one `[]` path (the union of their shapes). */
export function shape(v: Json, at = '', out: Shape = new Map()): Shape {
  const prior = out.get(at), k = kind(v);
  out.set(at, prior && prior !== k ? `${prior}|${k}` : k);
  if (Array.isArray(v)) v.forEach(x => shape(x, `${at}[]`, out));
  else if (isObj(v)) for (const [key, x] of Object.entries(v)) shape(x, at ? `${at}.${key}` : key, out);
  return out;
}
const parent = (p: string) => p.endsWith('[]') ? p.slice(0, -2) : p.includes('.') ? p.slice(0, p.lastIndexOf('.')) : '';
/** Text / image results (§4 rule 6): the kinds of their content blocks. */
const ourKinds = (o: Rec) => Array.isArray(o.content) ? o.content.map(c => isObj(c) && typeof c.type === 'string' ? (c.type === 'text' && typeof c.text === 'string' && isJson(c.text) ? 'json' : String(c.type)) : 'json') : ['json'];
const isJson = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };
const errorPaths = (x: Rec) => isObj(x.details) && Array.isArray(x.details.errors) ? x.details.errors.map(e => errorPath(isObj(e) ? e.path ?? null : null)).sort() : undefined;
/** Documented Cutframe-only result paths (tickets l.293 improvement 5, results §2 applyTransition note). */
const DOCUMENTED_PATHS: Record<string, string[]> = { applyTransition: ['data.transition.id'] };

function compareCall(tool: string, input: Rec, v: Rec, o: Rec, report: StepReport, documented: Diff[], parallel: boolean) {
  const diffs: Diff[] = [], note = (path: string, why: string) => documented.push({ part: 'call', path, expected: (v[path] ?? null) as Json, actual: (o[path] ?? null) as Json, note: `documented improvement: ${why}` });
  const check = (p: string, a: Json | undefined, b: Json | undefined) => { if (JSON.stringify(a ?? null) !== JSON.stringify(b ?? null)) diffs.push({ part: 'call', path: p, expected: a ?? null, actual: b ?? null }); };
  // Outcome-level documented differences: the whole call is reported, not failed.
  if (v.success === true && o.success === false && tool === 'editMotionGraphic' && input.action === 'patchCode' && o.code === 'STRING_NOT_FOUND') { note('success', 'patchCode fails when a patch does not match (tickets l.293; Xapp reports success)'); return; }
  if (v.success === true && o.success === false && tool === 'applyTransition' && o.code === 'TRACK_LOCKED') { note('success', 'D32: applyTransition refuses on a locked track (T11 notes l.108; Xapp has no lock check)'); return; }
  check('success', v.success, o.success);
  if ('code' in v) check('code', v.code, o.code);
  else if (v.success === false) { if ('error' in v) check('error', v.error, o.error); if ('code' in o) note('code', 'a code on every failure (Cutframe keeps Xapp\'s error text and adds a code)'); }
  if (v.code === 'INVALID_TOOL_INPUT') check('details.errors[].path', errorPaths(v), errorPaths(o));
  const vs = shape(v), os = shape(o), extra: string[] = [];
  // A schema error entry's own `details` is null on all 13 lines that carry it (D05–D34; RC 10.1 G5 correction, RC 11.5 Q2),
  // and Cutframe puts null on it for the same 10 tools: the shape compare below checks it like any path. E19's
  // `timelineChanges` (3 items.updated with an unchanged placement, a source refresh during the call, lane R part 2a) is a
  // missing envelope, reported not failed.
  let envelope = false;
  for (const p of [...vs.keys()]) if (tool === 'addExternalToProject' && /^timelineChanges(\.|\[|$)/.test(p) && !os.has(p)) { vs.delete(p); envelope = true; }
  if (envelope) note('timelineChanges', 'Xapp\'s addExternalToProject lists items.updated with no placement change (a source refresh during the call, lane R part 2a); Cutframe sends no timelineChanges');
  for (const [p, t] of vs) if (p && !os.has(p)) diffs.push({ part: 'call', path: p, expected: t, actual: null, note: 'result shape: path missing from Cutframe\'s result' });
    else if (p && !os.get(p)!.split('|').some(x => t.split('|').includes(x))) diffs.push({ part: 'call', path: p, expected: t, actual: os.get(p)!, note: 'result shape: JSON type differs' });
  // Cutframe-only paths, each listed once at its top (its parent is a path Xapp's result has).
  for (const p of os.keys()) if (p && !vs.has(p) && vs.has(parent(p))) {
    if (DOCUMENTED_PATHS[tool]?.includes(p)) note(p, 'Cutframe returns the transition id in data (results §2 applyTransition note)'); else if (p !== 'code') extra.push(p);
  }
  if (extra.length) report.extraPaths = extra;
  if (parallel && diffs.length) { documented.push(...diffs.map(d => ({ ...d, note: 'documented improvement: Xapp ran this call in a parallel block and raced (results §4 rule 5); Cutframe serialises mutating calls' }))); return; }
  report.diffs.push(...diffs);
}
/** Context-style reads key tracks by id: pair them by order where the kinds agree, then their items by order. */
function learnTracks(map: IdMap, v: Json, o: Json) {
  const tracks = (x: Json) => isObj(x) && isObj(x.data) && isObj(x.data.tracks) ? Object.entries(x.data.tracks) : [];
  const vt = tracks(v), ot = tracks(o);
  if (!vt.length || vt.length !== ot.length) return;
  vt.forEach(([id, row], i) => {
    const [oid, orow] = ot[i];
    if (!isObj(row) || !isObj(orow) || row.kind !== orow.kind) return;
    if (!map.to.has(id) && !map.from.has(oid)) map.pair(id, oid, `call.data.tracks[${i}]`);
    if (map.to.get(id) === oid && Array.isArray(row.items) && Array.isArray(orow.items) && row.items.length === orow.items.length)
      row.items.forEach((x, k) => { const y = (orow.items as Json[])[k]; if (isObj(x) && isObj(y) && typeof x.id === 'string' && typeof y.id === 'string' && !map.to.has(x.id) && !map.from.has(y.id)) map.pair(x.id, y.id, `call.data.tracks.${id}.items[${k}]`); });
  });
}

// ---- Replay.
/** The harness's analysis: no stored transcripts, beats or offsets (the calls that need them are uncompared). */
const NO_ANALYSIS: AnalysisDeps = { store: { row: async () => undefined, putRow: async () => {}, media: {} }, service: { rhythm: async () => { throw Error('no analysis in the direct-call harness'); }, syncOffset: async () => { throw Error('no analysis in the direct-call harness'); } } } as unknown as AnalysisDeps;
export async function runG13(referenceDir: string, o: G13Options = {}) {
  const lines = await loadLines(referenceDir);
  const plan = await readFile(path.join(referenceDir, 'plan.json'), 'utf8').then(t => JSON.parse(t) as Rec, () => ({}) as Rec);
  const from = (isObj(plan.placeholders) ? plan.placeholders : {}) as Rec;
  const out = await resolvedDestination(path.resolve(o.output ?? 'parity-reports/g13')), base = await realpath(referenceDir);
  if (inside(base, out) || inside(out, base)) throw Error('Output/reference directories overlap or alias');
  await mkdir(out, { recursive: true });
  const { assets, links } = suiteAssets(o.assets ?? G13_ASSETS), parallel = new Set((o.parallel ?? []).flat()), served = new Set<string>(SERVED_TOOLS);
  const steps: StepReport[] = [], map = new IdMap(), known = new Set<string>(), applied = new Set<string>();
  let n = 0;
  setIdSource(() => String(++n).padStart(6, '0'));
  try {
    const e = createEditor(undefined, { assets, links }), ledger = new Map<string, string>();
    // The tab's dispatcher as served; the sandbox dry run compiles only (its first render needs the browser, results §4 R4).
    const executor = new Executor({ storage: { getItem: k => ledger.get(k) ?? null, setItem: (k, v) => { ledger.set(k, v); } }, current: () => e.runtime, ui: () => ({ selection: [], playheadMs: 0 }),
      dryRun: async (code, assetMap) => compileMotionGraphic(code, assetMap), analysis: async () => NO_ANALYSIS });
    const remember = () => { const d = e.doc; [...d.tracks, ...d.items, ...d.markers, ...d.transitions ?? []].forEach(x => known.add(String(x.id))); Object.keys(d.groups).forEach(g => known.add(g)); };
    remember();
    for (const line of lines) {
      const { id, tool } = line, call = id.split('.')[0], suffix = id.slice(call.length + 1), parsed = parseResult(line.result_text);
      const report: StepReport = { id, tool, status: 'passed', compared: [], diffs: [] }, documented: Diff[] = [];
      steps.push(report);
      const uncompared = (reason: Reason, note: string) => { report.status = 'uncompared'; report.reason = reason; report.note = note; };
      if (parsed.kind === 'skipped' || SKIPPED.has(id)) { uncompared('skipped', 'skipped in Xapp\'s run (unresolved placeholder, RC 8.1 H1); not sent, contract-checked'); continue; }
      if (parsed.kind === 'reset') { uncompared('no-xapp-result', 'client ECONNRESET: the send failed and holds no Xapp result (RC 8.1 H1); not run'); continue; }
      if (applied.has(call) && !suffix) { uncompared('attempt-applied', `Cutframe already applied ${call}.attempt1, which Xapp refused; this re-send is not run`); continue; }
      // H2 / H5: the input as sent, Xapp's generated values replaced by the ids learned so far.
      const xappTokens = new Map<string, Json>();
      if (line.input_template !== null && line.input_template !== undefined) tokens(line.input_template, line.input, xappTokens);
      const unmapped = [...xappTokens].filter(([t, v]) => GENERATED.has(TOKEN.exec(t)![1]) && [v].flat().some(x => typeof x === 'string' && !map.to.has(x)))
        .map(([t]) => { const f = from[t]; return isObj(f) && typeof f.from === 'string' ? `${t} (from ${f.from})` : t; });
      if (unmapped.length) report.note = `unmapped placeholder(s), Xapp's value kept: ${unmapped.join(', ')}`;
      const args = (isObj(line.input) ? map.input(line.input) : {}) as Rec, vCall = parsed.kind === 'call' ? parsed.call : undefined;
      // The helper's schema check, before the tab (§4 rule 1): compared wherever it refuses, contract and harness calls included.
      const refusal = validate(tool, args) as Rec | null, reason: Reason | null = refusal ? null : CONTRACT[tool] ? 'contract' : !served.has(tool) ? 'not-served' : harnessReason(tool, args) ? 'harness' : null;
      if (reason) {
        if (vCall?.code === 'INVALID_TOOL_INPUT' && reason !== 'not-served') { report.compared.push('call(schema)'); report.diffs.push({ part: 'call', path: 'code', expected: 'INVALID_TOOL_INPUT', actual: null, note: 'Xapp\'s schema refused this input; Cutframe\'s schema let it through' }); report.status = 'failed'; continue; }
        uncompared(reason, reason === 'contract' ? CONTRACT[tool] : reason === 'not-served' ? `not served: '${tool}' is not in SERVED_TOOLS yet (its T18 unit has not landed)` : harnessReason(tool, args)!);
        continue;
      }
      const ours = (refusal ?? await executor.execute({ type: 'call', callId: id, executionKey: `g13:${id}`, toolName: tool, input: args as Record<string, unknown>, session: 'g13' })) as unknown as Rec;
      remember();
      if (suffix === 'pre') { uncompared('timing', 'sent while the upload was still processing (RC 8.1 H1); the harness\'s assets are ready from the start, so it is run, not compared'); continue; }
      if (vCall) {
        learnCall(map, vCall, ours, known); learnTracks(map, vCall, ours);
        report.compared.push('call');
        if (suffix === 'attempt1' && vCall.code === 'STALE_READ_REFRESHED' && ours.success === true) {
          applied.add(call);
          report.diffs.push({ part: 'call', path: 'code', expected: 'STALE_READ_REFRESHED', actual: null, note: `Cutframe's read check did not refuse: ${STALE_WHY[call] ?? 'Xapp refused it as a stale read'}` });
        } else compareCall(tool, args, map.translate(vCall) as Rec, ours, report, documented, parallel.has(id) || parallel.has(call));
      } else if (parsed.kind === 'blocks') {
        report.compared.push('blocks');
        const b = ourKinds(ours);
        if (JSON.stringify(parsed.blocks) !== JSON.stringify(b)) report.diffs.push({ part: 'call', path: 'content', expected: parsed.blocks, actual: b, note: 'result blocks (text / json / image) differ' });
      }
      report.diffs.push(...map.conflicts.splice(0));
      if (documented.length) report.documentedDiffs = documented;
      report.status = report.diffs.length ? 'failed' : 'passed';
    }
  } finally { setIdSource(null); }
  const count = (s: StepReport['status']) => steps.filter(x => x.status === s).length, passed = count('passed'), failed = count('failed'), uncompared = count('uncompared');
  const reasons = Object.fromEntries((['not-served', 'harness', 'contract', 'skipped', 'no-xapp-result', 'timing', 'attempt-applied'] as Reason[]).map(r => [r, steps.filter(s => s.reason === r).length]));
  const documented = steps.filter(x => x.documentedDiffs).length, status = failed ? 'failed' : uncompared || !steps.length ? 'uncompared' : 'passed';
  const report = { version: 1, golden: 'G-13', status, steps: steps.length, passed, failed, uncompared, reasons, documented,
    summary: `${passed} passed, ${failed} failed, ${uncompared} uncompared (${Object.entries(reasons).filter(([, k]) => k).map(([r, k]) => `${k} ${r}`).join(', ') || 'none'}); ${documented} step(s) carry documented differences`,
    notCompared: '`message` and result values, generated values included (RC 8.1 H5: only success, code or code-less error text, schema error paths and the result shape are compared); the state after each call; the export download; frames',
    parts: [{ steps, ids: Object.fromEntries(map.to) }] };
  await atomicJson(out, 'report.json', report);
  return report;
}
