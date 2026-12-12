// SPDX-License-Identifier: AGPL-3.0-only
// A synthetic G-03 stored-reference folder for the T27 first slice: the call replay of `parity --golden G-03` (parity/g03.ts),
// with no Xapp capture. It is NOT the G-03 reference and says nothing about Xapp parity. Every record and expected result is
// written by hand from the tool contracts (apps/helper/src/schemas.ts manageTrack / addText / editProperties / transformItem /
// writeKeyframes / splitItem; apps/web/src/text/tools.ts; apps/web/src/timeline/tools.ts) in RC 5.10's record shape
// {id, tool, input, ts, is_error, result, note?}, with declared synthetic ids. It does not import the replay.
// Ten rows, to be replayed in the explicit calls.json order. ts is out of order on purpose for c013 and c017 (earlier than the
// calls they depend on): the list wins, never ts (tickets T27 Build 4).
//   c007 an overlay track; s04 / s05 / s06 / s61 addText ("AB", an emoji/ZWJ string, a CJK string, "CD") at 6, 8, 10 and 120 s,
//   2 s each, Roboto 120 px, pop at speed 1; c013 editProperties on all four (rebuilt); s61 centring (rebuilt); c015 two opacity
//   keyframes on slot 61; c017 a split of slot 61 at 121.5 s (the left piece keeps the id); a schema refusal (addText with no
//   duration: the helper refuses it before the tool runs, INVALID_TOOL_INPUT).
// Faults: 'mismatch' stores a refusal as the centring row's result (the same input succeeds in the editor); 'missing' leaves out
// the centring row's file while its id stays in the list; 'no-outcome' stores c015 with no result; 'conflict' stores c017's right
// piece as s04's id, which s04-addText already paired with another Cutframe id (a map conflict).
// T27 slice 2 adds an opt-in variant ({preOpenAndReads: true}); without it the ten rows above are written byte for byte as before.
// The variant puts c001 first (getAgentOverview before a project opens, stored as RC's refusal: reference compares and facts
// l.3083, [S G-03 c001]) and two rebuilt reads last: a context read and a viewItemDetails read of s04 and s05. Their results come
// from Cutframe's own editor run of the edit rows' stored inputs in list order, written by g01-synthetic.ts's layout L / Details
// writers (no code shared with parity/g01.ts's compares) with every created id renamed to its declared synthetic id. Variant
// faults: 'context-mismatch' moves s04's end in the context read to 8.5 s; 'details-mismatch' moves s04's startTime in the
// details read to 6.5 s; 'late-overview' adds a getAgentOverview row after c007, once the project is open.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { writeContext, writeDetails } from './g01-synthetic';
import { createEditor } from '../apps/web/src/timeline/harness';
import { setIdSource } from '../apps/web/src/timeline/model';
import type { RecordData } from '../apps/web/src/store/model';

export type G03Fault = 'mismatch' | 'missing' | 'no-outcome' | 'conflict' | 'context-mismatch' | 'details-mismatch' | 'late-overview';
const VARIANT_FAULTS: G03Fault[] = ['context-mismatch', 'details-mismatch', 'late-overview'];
/** The stored record's field names (RC 5.10: --tool-field tool --input-field input). */
export const G03_FIELDS = { toolField: 'tool', inputField: 'input' } as const;
/** The stored export frame names (tickets T27 Build 4): group 1 = slot, group 5 = k; N = 60 × (slot − 1) + k. */
export const G03_FRAME_NAME = String.raw`^slot(\d{2})-(.+)-x([0-9.]+)-(latin|emoji|cjk)-k(\d{2})\.png$`;
export const G03_ORDER = ['c007-manageTrack', 's04-addText', 's05-addText', 's06-addText', 's61-addText', 'c013-editProperties',
  's61-transformItem-center', 'c015-writeKeyframes', 'c017-splitItem', 'syn-schema-refusal'] as const;
export const G03_REBUILT = ['c013-editProperties', 's61-transformItem-center'];
export const G03_IDS = { track: 'syn-track-overlay', s04: 'syn-item-s04', s05: 'syn-item-s05', s06: 'syn-item-s06', s61: 'syn-item-s61', s61Right: 'syn-item-s61-right' } as const;
/** The variant's extra rows: c001 first, the late overview after c007 ('late-overview' only), the two rebuilt reads last. */
export const G03_PRE_OPEN = 'c001-getAgentOverview', G03_LATE_OVERVIEW = 'syn-late-overview';
export const G03_READS = ['syn-read-context', 'syn-read-details'] as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rec = { [key: string]: Json };
type Row = { id: string; tool: string; input: Rec; ts: string; result?: Rec | string; note?: string };
const T0 = Date.UTC(2026, 9, 23, 10, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const TEXT = { duration: 2, font: 'Roboto', fontSize: 120, textAnimation: { preset: 'pop', speed: 1 } };
const REBUILT = 'synthetic: result rebuilt by script';

/** The ids each edit row creates, by their place in Cutframe's result, named with the declared synthetic id. */
const CREATED: Record<string, [string[], string][]> = {
  'c007-manageTrack': [[['data', 'track', 'id'], G03_IDS.track]], 's04-addText': [[['data', 'itemId'], G03_IDS.s04]], 's05-addText': [[['data', 'itemId'], G03_IDS.s05]],
  's06-addText': [[['data', 'itemId'], G03_IDS.s06]], 's61-addText': [[['data', 'itemId'], G03_IDS.s61]], 'c017-splitItem': [[['data', 'rightItemId'], G03_IDS.s61Right]],
};
/** The two read results, from Cutframe's editor run of the edit rows (every base row but the schema refusal) in list order. */
function readResults(rows: Row[]) {
  const syn = new Map<string, string>(); // synthetic id → Cutframe id
  let n = 0;
  setIdSource(() => `g03w${++n}z`); // the closing z keeps one id from being the start of another
  try {
    const e = createEditor();
    const remap = (v: Json): Json => typeof v === 'string' ? syn.get(v) ?? v : Array.isArray(v) ? v.map(remap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, c]) => [k, remap(c)])) : v;
    for (const r of rows.filter(x => G03_ORDER.includes(x.id as typeof G03_ORDER[number]) && x.id !== 'syn-schema-refusal')) {
      const res = e.call(r.tool, remap(r.input) as RecordData) as unknown as Rec;
      if (res.success !== true) throw Error(`synthetic G-03: ${r.id} did not succeed in the editor: ${JSON.stringify(res)}`);
      for (const [where, name] of CREATED[r.id] ?? []) {
        const id = where.reduce<Json | undefined>((v, k) => v && typeof v === 'object' && !Array.isArray(v) ? v[k] : undefined, res);
        if (typeof id !== 'string') throw Error(`synthetic G-03: ${r.id} returned no ${where.join('.')}`);
        syn.set(name, id);
      }
    }
    const ours = [...syn].sort((a, b) => b[1].length - a[1].length);
    const rename = (v: Json): Json => {
      const text = ours.reduce((s, [name, id]) => s.split(id).join(name), JSON.stringify(v));
      if (/g03w\d+z/.test(text)) throw Error('synthetic G-03: a Cutframe id in a read has no synthetic name');
      return JSON.parse(text) as Json;
    };
    return { context: rename(writeContext(e.doc)) as Rec, details: rename(writeDetails(e.doc, [syn.get(G03_IDS.s04)!, syn.get(G03_IDS.s05)!])) as Rec[] };
  } finally { setIdSource(null); }
}

/** Writes `<dir>/results/<id>.json` per row and `<dir>/calls.json` (one ordered block); returns the block. */
export async function writeSyntheticG03(dir: string, o: { fault?: G03Fault; preOpenAndReads?: boolean } = {}) {
  if (o.fault && VARIANT_FAULTS.includes(o.fault) && !o.preOpenAndReads) throw Error(`synthetic G-03: the '${o.fault}' fault needs {preOpenAndReads: true}`);
  const { track, s04, s05, s06, s61, s61Right } = G03_IDS;
  const rows: Row[] = [
    { id: 'c007-manageTrack', tool: 'manageTrack', input: { action: 'create', kind: 'overlay' }, ts: at(0),
      result: { success: true, data: { track: { id: track, kind: 'overlay' } } } },
    { id: 's04-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: 'AB', timelineStart: 6 }, ts: at(10),
      result: { success: true, data: { itemId: s04, type: 'text', trackId: track } } },
    { id: 's05-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: 'A\u{1F469}\u{1F3FD}‍\u{1F4BB}', timelineStart: 8 }, ts: at(20),
      result: { success: true, data: { itemId: s05, type: 'text', trackId: track } } },
    { id: 's06-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: '中文', timelineStart: 10 }, ts: at(30),
      result: { success: true, data: { itemId: s06, type: 'text', trackId: track } } },
    { id: 's61-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: 'CD', timelineStart: 120 }, ts: at(40),
      result: { success: true, data: { itemId: s61, type: 'text', trackId: track } } },
    // ts before every addText: the explicit list orders the replay.
    { id: 'c013-editProperties', tool: 'editProperties', input: { itemIds: [s04, s05, s06, s61], properties: { fontWeight: '700', textAlign: 'center' } }, ts: at(-60),
      result: { success: true }, note: 'synthetic: result rebuilt by script' },
    { id: 's61-transformItem-center', tool: 'transformItem', input: { itemId: s61, center: true }, ts: at(60),
      result: o.fault === 'mismatch' ? { success: false, error: 'seeded refusal (synthetic)', code: 'SEEDED' } : { success: true, data: { itemId: s61 } },
      note: 'synthetic: result rebuilt by script' },
    // Synthetic curve values, inside slot 61's 120–122 s.
    { id: 'c015-writeKeyframes', tool: 'writeKeyframes', input: { itemId: s61, payload: { opacity: { add: [{ time: 120, value: 0.2 }, { time: 121.9, value: 1 }] } } }, ts: at(70),
      ...o.fault === 'no-outcome' ? {} : { result: { success: true } } },
    // ts before the slot-61 addText. The left piece keeps the item's id; the right piece is new.
    { id: 'c017-splitItem', tool: 'splitItem', input: { itemId: s61, timestampS: 121.5 }, ts: at(-30),
      result: { success: true, data: { leftItemId: s61, rightItemId: o.fault === 'conflict' ? s04 : s61Right } } },
    // No duration: the helper schema requires it (the direct-call handler's default never runs).
    { id: 'syn-schema-refusal', tool: 'addText', input: { trackId: track, textContent: 'EF', timelineStart: 122 }, ts: at(90),
      result: { success: false, error: 'Invalid input for addText', code: 'INVALID_TOOL_INPUT' } },
  ];
  if (o.preOpenAndReads) {
    const { context, details } = readResults(rows);
    if (o.fault === 'context-mismatch') {
      const entry = (((context.tracks as Rec)[track] as Rec).items as Rec[]).find(i => i.id === s04);
      if (!entry) throw Error('synthetic G-03: the context read has no s04 entry');
      entry.end = 8.5;
    }
    if (o.fault === 'details-mismatch') details[0].startTime = 6.5; // details[0] is s04
    rows.unshift({ id: G03_PRE_OPEN, tool: 'getAgentOverview', input: {}, ts: at(-120),
      result: { success: false, code: 'PROJECT_FORBIDDEN', error: 'Open a project owned by your signed-in account.' } });
    // Once the project is open, getAgentOverview answers plain text blocks (results §2); the replay does not replay it.
    if (o.fault === 'late-overview') rows.splice(2, 0, { id: G03_LATE_OVERVIEW, tool: 'getAgentOverview', input: {}, ts: at(5), result: 'Synthetic orientation text.' });
    rows.push({ id: G03_READS[0], tool: 'context', input: {}, ts: at(100), result: { success: true, data: context }, note: REBUILT },
      { id: G03_READS[1], tool: 'viewItemDetails', input: { itemIds: [s04, s05] }, ts: at(110), result: { success: true, data: { results: details } }, note: REBUILT });
  }
  await mkdir(path.join(dir, 'results'), { recursive: true });
  for (const r of rows) {
    if (o.fault === 'missing' && r.id === 's61-transformItem-center') continue;
    const refused = typeof r.result === 'object' && r.result.success === false;
    const record: Rec = { id: r.id, tool: r.tool, input: r.input, ts: r.ts, is_error: refused, ...r.result ? { result: r.result } : {}, ...r.note ? { note: r.note } : {} };
    await writeFile(path.join(dir, 'results', `${r.id}.json`), JSON.stringify(record, null, 2));
  }
  const calls = [rows.map(r => r.id)];
  await writeFile(path.join(dir, 'calls.json'), JSON.stringify(calls, null, 2));
  return { calls };
}
