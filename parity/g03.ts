// SPDX-License-Identifier: AGPL-3.0-only
// `parity --golden G-03 --xapp-ref <dir> …`: replays the stored text-animation capture G-03 (agent tool results §7; tickets T27
// Build 1 and 4; RC 5.10) through the direct-call harness, one call at a time in the explicit --calls order (lane R's run order;
// ts and plan.json never order the calls), as parity/g18.ts does: the helper's schema check first (apps/helper/src/schemas.ts
// validate: a refusal there is INVALID_TOOL_INPUT and the tab never sees the call), then the tool, on one in-memory project.
// T27 first slice: call scope only.
// What is compared: each stored call result's success / error / code, with field presence kept (a field on one side only is a
// difference). Messages and data payloads carry Xapp ids and Cutframe's own wordings, so they are not compared; their ids are
// learnt (Xapp id → Cutframe id) when both sides succeeded, so later inputs remap, and a pairing that contradicts an earlier one is
// a map difference. Results rebuilt by script (RC 5.10: c013, c023, the 61 transformItem) are compared and marked rebuilt from
// the record's note.
// T27 slice 2 (lane A, item 86, 18:00). c001: a getAgentOverview before the first replayed call is the tool's own refusal with no
// project open (guides/pre-open.ts, the function overview.ts calls), compared as a call; a later one needs the open project's
// store (T23) and is a named uncompared row. Reads: no tracked note names c023's tool, so every `context` and `viewItemDetails`
// read is compared as G-01 compares them (g01.ts compareContext / compareDetails on Cutframe's in-memory document at that point;
// executor.ts serves both reads in the app); a viewItemDetails read is compared on the items it asked for. Like g01 and g18, the
// reads skip the helper's schema check. They have no success / error / code trio of their own.
// Coverage stays explicit, never passed: a listed id with no results/<id>.json is missing (not replayed); a record with no result
// is run but not compared; a tool with no direct-call route is not replayed; a stored record the list leaves out is unlisted.
// Not in this slice (later T27 work): --export (the replayed project's export, T05's check, A15's SSIM), the preview JPEGs and
// the parity font switches.
// Run by Author on D2 only; implementers test it on synthetic folders (parity/g03-synthetic.ts).
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { atomicJson, inside, resolvedDestination } from './runner';
import type { Json } from './normalise';
import { callResult, compareContext, compareDetails, contextL, contextOf, detailsOf, IdMap, isObj, learnContext, learnDetails, loadStored, type Diff } from './g01';
import { validate } from '../apps/helper/src/schemas';
import { preOpenRefusal } from '../apps/web/src/agent/guides/pre-open';
import { createEditor } from '../apps/web/src/timeline/harness';
import { setIdSource } from '../apps/web/src/timeline/model';
import { TOOLS } from '../apps/web/src/timeline/tools';
import type { ProjectDocument, RecordData } from '../apps/web/src/store/model';

type Rec = { [key: string]: Json };
export type G03Options = { calls: unknown; toolField: string; inputField: string; frameName: string; frameTimeUnit: string; output?: string };
type StepReport = { id: string; tool: string | null; status: 'passed' | 'failed' | 'uncompared'; replayed: boolean; compared: boolean; rebuilt?: boolean; storedNote?: string;
  stored?: Rec; ours?: Rec; diffs: Diff[]; note?: string };

// ---- Frame names (tickets T27 Build 4): N = 60 × (slot − 1) + k, slot 61 is 3600 + k, t = N / 30. Checked on probe names, as the
// export comparison that reads them is later T27 work; a name that gives no frame index is refused.
const FPS = 30;
const PROBES = [{ name: 'slot01-fade-x1-latin-k00.png', frame: 0 }, { name: 'slot43-slide-right-x0.5-emoji-k10.png', frame: 2530 }, { name: 'slot61-pop-x1-latin-k45.png', frame: 3645 }];
export function g03FrameMapping(frameName: string, unit: string) {
  if (unit !== 'frame') throw Error(`--frame-time-unit must be frame for G-03 (got '${unit}'): N = 60 × (slot − 1) + k is a frame index and t = N / 30 (tickets T27 Build 4)`);
  let re: RegExp;
  try { re = new RegExp(frameName); } catch (e) { throw Error(`--frame-name is not a valid regular expression: ${(e as Error).message}`); }
  const frameOf = (name: string) => {
    const m = re.exec(name), slot = Number(m?.[1]), k = Number(m?.[5]);
    return m && Number.isInteger(slot) && slot >= 1 && Number.isInteger(k) && k >= 0 ? 60 * (slot - 1) + k : null;
  };
  const wrong = PROBES.filter(p => frameOf(p.name) !== p.frame).map(p => `${p.name} → ${frameOf(p.name)} (want ${p.frame})`);
  if (frameOf('tampered.png') !== null) wrong.push('tampered.png gives a frame index');
  if (wrong.length) throw Error(`--frame-name does not map the G-03 frame names to their frame index (group 1 = slot, group 5 = k; N = 60 × (slot − 1) + k): ${wrong.join('; ')}`);
  return { pattern: frameName, unit: 'frame', fps: FPS, formula: 'N = 60 × (slot − 1) + k; t = N / 30', probes: PROBES.map(p => ({ ...p, seconds: Math.round(p.frame / FPS * 1000) / 1000 })) };
}

// ---- The ordered call list: one block of stored call ids (the G-18 calls.json shape), each naming results/<id>.json.
const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
export function g03Order(calls: unknown): string[] {
  if (!Array.isArray(calls) || calls.length !== 1 || !Array.isArray(calls[0])) throw Error('--calls must hold one ordered block of stored call ids, [["c001", "c002", …]] (lane R\'s run order, RC 5.10)');
  const list: unknown[] = calls[0], seen = new Set<string>();
  if (!list.length) throw Error('--calls is empty: an empty list compares nothing and cannot pass');
  for (const id of list) {
    if (typeof id !== 'string' || !CALL_ID.test(id)) throw Error(`--calls: invalid call id ${JSON.stringify(id)} (letters, digits, '.', '_' and '-' only; it names results/<id>.json)`);
    if (seen.has(id)) throw Error(`--calls: duplicate call id '${id}'`);
    seen.add(id);
  }
  return list as string[];
}

// ---- Comparison and id learning.
const FIELDS = ['success', 'error', 'code'] as const;
const has = (r: Rec, f: string) => r[f] !== undefined;
const trio = (r: Rec): Rec => Object.fromEntries(FIELDS.filter(f => has(r, f)).map(f => [f, r[f]]));
function compareCall(v: Rec, o: Rec, diffs: Diff[]) {
  for (const f of FIELDS) {
    if (has(v, f) !== has(o, f)) diffs.push({ part: 'call', path: f, expected: v[f] ?? null, actual: o[f] ?? null, note: has(v, f) ? `Cutframe's result has no ${f}` : `the stored result has no ${f}` });
    else if (has(v, f) && JSON.stringify(v[f]) !== JSON.stringify(o[f])) diffs.push({ part: 'call', path: f, expected: v[f], actual: o[f] });
  }
}
/** A record carries a result the stored-file loader can read (g01.ts loadStored `own`). A record without one is missing evidence:
 *  it is never sent to the loader's same-as fallback (RC 5.10's `note` is provenance, not a pointer). */
const hasOutcome = (r: Rec) => typeof r.result_text === 'string' && r.result_text.length > 0
  || Array.isArray(r.result_blocks) && r.result_blocks.length > 0
  || typeof r.result === 'string' && r.result.length > 0
  || Array.isArray(r.result) && r.result.length > 0
  || isObj(r.result) && (Array.isArray(r.result.content) && 'isError' in r.result && Object.keys(r.result).length === 2 ? r.result.content.length > 0 : Object.keys(r.result).length > 0);
const ID_KEY = /(^id|Id|Ids)$/;
/** Pairs every id-named string of the stored result with Cutframe's at the same place; IdMap.pair records a contradiction. */
function learn(map: IdMap, v: Json | undefined, o: Json | undefined, known: Set<string>, at = '', key = '') {
  if (typeof v === 'string' && typeof o === 'string') { if (ID_KEY.test(key) && known.has(o)) map.pair(v, o, `call${at}`); }
  else if (Array.isArray(v) && Array.isArray(o)) v.forEach((x, i) => learn(map, x, o[i], known, `${at}[${i}]`, key));
  else if (isObj(v) && isObj(o)) for (const k of Object.keys(v)) if (k in o) learn(map, v[k], o[k], known, `${at}.${k}`, k);
}

// ---- Reads (T27 slice 2): each compared as G-01 compares it, after learning any id the read pairs by position.
const READS = new Set(['context', 'viewItemDetails']);
function compareRead(tool: string, blocks: string[], args: Json, doc: ProjectDocument, map: IdMap, diffs: Diff[]): boolean {
  if (tool === 'context') {
    const v = contextOf(blocks);
    if (!v) return false;
    const ours = contextL(doc);
    learnContext(map, v, ours);
    compareContext(map.translate(v) as Rec, ours, diffs, false);
    return true;
  }
  const v = detailsOf(blocks);
  if (!v.length) return false;
  learnDetails(map, v, doc);
  const details = map.translate(v) as Rec[], a = isObj(args) ? args : {};
  // viewItemDetails answers the items it was asked for: Cutframe items outside the request are not missing from the read.
  const asked = new Set([a.itemId, ...Array.isArray(a.itemIds) ? a.itemIds : []].filter((x): x is string => typeof x === 'string')), listed = new Set(details.map(d => d.id));
  compareDetails(details, asked.size ? { ...doc, items: doc.items.filter(i => asked.has(i.id) || listed.has(i.id)) } : doc, diffs);
  return true;
}

// ---- Replay.
export async function runG03(referenceDir: string, o: G03Options) {
  if (!o.toolField || !o.inputField) throw Error('--tool-field and --input-field are required (the G-03 folder: --tool-field tool --input-field input, RC 5.10)');
  const frameMapping = g03FrameMapping(o.frameName, o.frameTimeUnit), order = g03Order(o.calls);
  const stored = await loadStored(referenceDir);
  const out = await resolvedDestination(path.resolve(o.output ?? 'parity-reports/g03')), base = await realpath(referenceDir);
  if (inside(base, out) || inside(out, base)) throw Error('Output/reference directories overlap or alias');
  await mkdir(out, { recursive: true });
  const listed = new Set(order), unlisted = stored.files.filter(k => !listed.has(k)).sort();
  const steps: StepReport[] = [], missing: { id: string; file: string }[] = [];
  const e = createEditor(), map = new IdMap(), known = new Set<string>();
  const remember = () => [...e.doc.tracks, ...e.doc.items].forEach(x => known.add(String(x.id)));
  let n = 0, opened = false;
  setIdSource(() => String(++n).padStart(6, '0'));
  try {
    remember();
    for (const id of order) {
      const r = stored.record(id);
      if (!r) {
        missing.push({ id, file: `results/${id}.json` });
        steps.push({ id, tool: null, status: 'uncompared', replayed: false, compared: false, diffs: [], note: `not replayed: results/${id}.json is missing` });
        continue;
      }
      const absent = [o.toolField, o.inputField].find(f => !(f in r));
      if (absent) throw Error(`results/${id}.json has no '${absent}' field; its top-level keys are: ${Object.keys(r).join(', ')}`);
      const tool = String(r[o.toolField]), input = (typeof r[o.inputField] === 'string' ? JSON.parse(r[o.inputField] as string) : r[o.inputField]) as Json;
      const note = [r.note, r.notes].filter((x): x is string => typeof x === 'string' && x.length > 0).join(' ');
      const step: StepReport = { id, tool, status: 'uncompared', replayed: false, compared: false, diffs: [], ...note ? { storedNote: note } : {}, ...(/rebuilt/i.test(note) ? { rebuilt: true } : {}) };
      steps.push(step);
      const overview = tool === 'getAgentOverview';
      if (overview && opened) { step.note = 'not replayed: getAgentOverview after the first replayed call needs the open project and its store (template state, memory, project rows; T23), which the direct-call harness does not have; only its refusal before a project opens is replayed'; continue; }
      if (!TOOLS[tool] && !READS.has(tool) && !overview) { step.note = `not replayed: '${tool}' has no direct-call route (its adapter is later T27 work)`; continue; }
      const args = map.input(input) as RecordData;
      step.replayed = true;
      if (READS.has(tool)) {
        if (!hasOutcome(r)) step.note = 'no stored result: the record has no result, so the read is not compared';
        else if (compareRead(tool, stored.blocks(id), args as Json, e.doc, map, step.diffs)) step.compared = true;
        else step.note = `the stored result holds no ${tool === 'context' ? 'context (tracks and layerOrder)' : 'Details object'}, so it is not compared`;
      } else {
        // Before a project opens, getAgentOverview answers the tool's own refusal (pre-open.ts); the helper's schema check comes first.
        const ours = (validate(tool, args) ?? (overview ? preOpenRefusal(null)! : e.call(tool, args))) as unknown as Rec;
        step.ours = trio(ours);
        remember();
        const v = hasOutcome(r) ? callResult(stored.blocks(id)) : undefined;
        if (!hasOutcome(r)) step.note = 'no stored result: the record has no result, so the call is run but not compared';
        else if (!v) step.note = 'the stored result holds no call result with a boolean success, so it is not compared';
        else {
          step.compared = true; step.stored = trio(v);
          compareCall(v, ours, step.diffs);
          if (v.success === true && ours.success === true) learn(map, v, ours, known);
        }
      }
      if (!overview) opened = true;
      step.diffs.push(...map.conflicts.splice(0));
      step.status = step.diffs.length ? 'failed' : step.compared ? 'passed' : 'uncompared';
    }
  } finally { setIdSource(null); }
  const count = (s: StepReport['status']) => steps.filter(x => x.status === s).length;
  const passed = count('passed'), failed = count('failed'), uncompared = count('uncompared'), compared = steps.filter(x => x.compared).length;
  const status = failed ? 'failed' : uncompared || unlisted.length || !steps.length ? 'uncompared' : 'passed';
  const report = { version: 1, golden: 'G-03', scope: 'calls', status, blockBase: stored.blockBase, steps: steps.length, compared, passed, failed, uncompared,
    rebuilt: steps.filter(x => x.rebuilt).map(x => x.id), missing, unlisted, ids: Object.fromEntries(map.to), frameMapping,
    summary: `${passed} passed, ${failed} failed, ${uncompared} uncompared of ${steps.length} listed calls; ${missing.length} missing result file(s); ${unlisted.length} stored record(s) not in --calls`,
    notCompared: 'messages and data payloads (Xapp ids and Cutframe\'s own wordings), is_error, and every visual output: the export frames, T05\'s per-grapheme check, A15\'s SSIM and frames/preview/ (--export is later T27 work)',
    calls: steps };
  await atomicJson(out, 'report.json', report);
  return report;
}
