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
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type G03Fault = 'mismatch' | 'missing' | 'no-outcome' | 'conflict';
/** The stored record's field names (RC 5.10: --tool-field tool --input-field input). */
export const G03_FIELDS = { toolField: 'tool', inputField: 'input' } as const;
/** The stored export frame names (tickets T27 Build 4): group 1 = slot, group 5 = k; N = 60 × (slot − 1) + k. */
export const G03_FRAME_NAME = String.raw`^slot(\d{2})-(.+)-x([0-9.]+)-(latin|emoji|cjk)-k(\d{2})\.png$`;
export const G03_ORDER = ['c007-manageTrack', 's04-addText', 's05-addText', 's06-addText', 's61-addText', 'c013-editProperties',
  's61-transformItem-center', 'c015-writeKeyframes', 'c017-splitItem', 'syn-schema-refusal'] as const;
export const G03_REBUILT = ['c013-editProperties', 's61-transformItem-center'];
export const G03_IDS = { track: 'syn-track-overlay', s04: 'syn-item-s04', s05: 'syn-item-s05', s06: 'syn-item-s06', s61: 'syn-item-s61', s61Right: 'syn-item-s61-right' } as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Rec = { [key: string]: Json };
const T0 = Date.UTC(2026, 9, 23, 10, 0, 0);
const at = (seconds: number) => new Date(T0 + seconds * 1000).toISOString();
const TEXT = { duration: 2, font: 'Roboto', fontSize: 120, textAnimation: { preset: 'pop', speed: 1 } };

/** Writes `<dir>/results/<id>.json` per row and `<dir>/calls.json` (one ordered block); returns the block. */
export async function writeSyntheticG03(dir: string, o: { fault?: G03Fault } = {}) {
  const { track, s04, s05, s06, s61, s61Right } = G03_IDS;
  const rows: { id: string; tool: string; input: Rec; ts: string; result?: Rec; note?: string }[] = [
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
  await mkdir(path.join(dir, 'results'), { recursive: true });
  for (const r of rows) {
    if (o.fault === 'missing' && r.id === 's61-transformItem-center') continue;
    const record: Rec = { id: r.id, tool: r.tool, input: r.input, ts: r.ts, is_error: r.result?.success === false, ...r.result ? { result: r.result } : {}, ...r.note ? { note: r.note } : {} };
    await writeFile(path.join(dir, 'results', `${r.id}.json`), JSON.stringify(record, null, 2));
  }
  const calls = [rows.map(r => r.id)];
  await writeFile(path.join(dir, 'calls.json'), JSON.stringify(calls, null, 2));
  return { calls };
}
