// SPDX-License-Identifier: AGPL-3.0-only
// A synthetic G-13 stored-reference folder for testing the replay support (parity/g13.ts) without Xapp captures.
// It is NOT the G-13 reference and says nothing about Xapp parity. It is a written-spec oracle: every stored result below is
// written by hand from agent tool results §4 (G-13: schema first, code-less failures, the surprises table, the skipped ids,
// the parallel race) and the §2 blocks of the tools it calls (TrackSummary, addMedia, trimItem, slipItem, moveItem,
// reorderItems, cloneItem, deleteItems, addMotionGraphic, editMotionGraphic patchCode, applyTransition), not produced by the
// Cutframe code. Where the spec gives no text or value, the stored result leaves the field out, so it is not compared (the
// cloneItem unknown-id text, the transformItem refusal text, the schema refusals' messages). The layout is the stored one (RC 8.1
// H1–H3): `results.jsonl` lines (id, tool, input_template, input, recorded_at, isError, result_text, expected, redactions,
// notes, matched, plus result_json / actual_code), `results/<id>.json` per line without those two, and `plan.json` placeholders.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';

type Rec = { [key: string]: Json };
const TRK = 'trk_v1', OV = 'trk_ov1', A = 'clip-a', B = 'clip-b', A2 = 'clip-a-copy', MG = 'mg-hello';
/** TrackSummary (results §2 manageTrack): a lone track reports layer "bottom". */
const summary = (locked: boolean, itemCount: number, id = TRK, kind = 'video'): Rec => ({ id, name: kind === 'video' ? 'Video 1' : 'Overlay 1', kind, groupId: null, order: kind === 'video' ? 0 : 1,
  layerIndex: kind === 'video' ? 1 : 0, layer: kind === 'video' ? 'bottom' : 'top', muted: false, solo: false, locked, hidden: false, volume: 1, itemCount });
const trim = (start: number, end: number) => ({ start, end, duration: end - start });
const schema = (tool: string, ...paths: string[]): Rec => ({ success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, details: { errors: paths.map(p => ({ path: p })) } });
const CODE = 'export const Hello = () => null;';

/** Writes `<dir>/results.jsonl`, `<dir>/results/<id>.json`, `<dir>/plan.json` and `<dir>/parallel.json`. The timeline is A (S1)
 *  0–10 s and B (S1) 10–20 s on one video track; S1 is `video_1` here (passed as `assets`); the replay learns every id from the
 *  stored results. */
export async function writeSyntheticG13(dir: string) {
  const assets = { video_1: 'S1' }, parallel = [['P01', 'P02']], lines: Rec[] = [];
  const line = (id: string, tool: string, input: Rec, text: string, template: Json = input) => {
    let json: Json | undefined;
    try { json = JSON.parse(text); } catch { json = undefined; }
    const isError = typeof json === 'object' && json !== null && !Array.isArray(json) && json.success === false;
    lines.push({ id, tool, input_template: template, input, recorded_at: '2026-11-14T12:00:00+08:00', isError, result_text: text, expected: null, redactions: [], notes: '', matched: null,
      ...(json !== undefined ? { result_json: json } : {}), ...(isError ? { actual_code: (json as Rec).code ?? null } : {}) });
  };
  const store = (id: string, tool: string, input: Rec, result: Rec, template?: Rec) => line(id, tool, input, JSON.stringify(result, null, 2), template);

  // Setup: an extra context read that hit a client ECONNRESET (H1: no Xapp result), then read first (the stale-read gate,
  // §4 rule 4), a video track, two S1 clips (the template names the track `<track:V1>`, H2), an overlay track.
  line('S01.attempt1', 'context', {}, 'Error: read ECONNRESET');
  store('S01', 'context', {}, { success: true });
  store('S02', 'manageTrack', { action: 'create', kind: 'video' }, { success: true, message: 'Created video track \'Video 1\'.', data: { track: summary(false, 0) } });
  store('S03', 'addMedia', { trackId: TRK, items: [{ assetId: 'video_1' }, { assetId: 'video_1' }] }, { success: true, message: 'Successfully added 2 media items to timeline',
    data: { results: [{ assetId: 'video_1', success: true, itemId: A, resolvedTrim: trim(0, 10) }, { assetId: 'video_1', success: true, itemId: B, resolvedTrim: trim(0, 10) }], addedItemIds: [A, B] } },
    { trackId: '<track:V1>', items: [{ assetId: 'video_1' }, { assetId: 'video_1' }] });
  store('S04', 'manageTrack', { action: 'create', kind: 'overlay', position: 'top' }, { success: true, message: 'Created overlay track \'Overlay 1\' at the top.', data: { track: summary(false, 0, OV, 'overlay') } });
  // §4 surprises: trim / slip clamp (success), COLLISION, TARGET_INVALID, PROPERTY_VALIDATION_FAILED; a code-less unknown id (rule 2).
  store('T01', 'trimItem', { itemId: A, handle: 'start', deltaSeconds: 20 }, { success: true, data: { itemId: A, appliedDeltaSeconds: 9.967, shiftedItemIds: [] } });
  store('T02', 'slipItem', { itemId: A, slipSeconds: -30 }, { success: true, data: { itemId: A, slippedSeconds: -9.967 } });
  store('T03', 'moveItem', { itemId: B, to: 5 }, { success: false, error: 'Move failed: COLLISION', code: 'COLLISION' });
  store('T04', 'reorderItems', { itemIds: [B], beforeItemId: 'no-such-item' }, { success: false, error: 'Reorder failed: TARGET_INVALID', code: 'TARGET_INVALID' });
  store('T05', 'transformItem', { itemId: A, scale: 2, scaleBy: 1.5 }, { success: false, code: 'PROPERTY_VALIDATION_FAILED' });
  store('T06', 'cloneItem', { itemId: 'no-such-item', trackId: TRK }, { success: false });
  // §4 rule 5: a parallel block raced in Xapp (TRACK_OVERLAP against a clean slot); Cutframe runs them one at a time.
  store('P01', 'cloneItem', { itemId: B, trackId: TRK, at: 30 }, { success: false, error: 'Clone failed: TRACK_OVERLAP', code: 'TRACK_OVERLAP' });
  store('P02', 'cloneItem', { itemId: A, trackId: TRK, at: 40 }, { success: true, data: { itemId: A2, trackId: TRK, from: 40, to: 40.033 } });
  // §4 rule 1: schema refusals before the tab, compared by details.errors[].path.
  store('E01', 'moveItem', { itemId: A, by: 'x' }, schema('moveItem', '$.by'));
  store('E02', 'addMedia', { insertAfterItemId: A, trackId: TRK, assetId: 'video_1' }, schema('addMedia', '$.insertAfterItemId'));
  // patchCode with no match: Xapp succeeds and reports NOT FOUND (results §2); Cutframe fails (documented improvement).
  store('M01', 'addMotionGraphic', { code: CODE, summary: 'Empty graphic', width: 1080, height: 1920, x: 0, y: 0, trackId: OV, duration: 2 }, { success: true, message: `Motion graphic '${MG}' added to track '${OV}' at 0s`,
    data: { itemId: MG, trackId: OV, duration: 2, timelineStart: 0 } });
  store('M02', 'editMotionGraphic', { itemId: MG, action: 'patchCode', patches: [{ old_string: 'no such text', new_string: 'x' }] }, { success: true, message: 'Motion graphic code patched',
    data: { agentId: MG, patches: ['NOT FOUND: "no such text..."'], codeLength: CODE.length, summary: 'Empty graphic' } });
  // A locked track (§4): applyTransition succeeds in Xapp (D32: Cutframe refuses), trimItem refuses code-less, deleteItems deletes.
  store('K01', 'manageTrack', { action: 'lock', trackId: TRK }, { success: true, message: `Updated locked on track '${TRK}'.`, data: { track: summary(true, 3) } });
  store('K02', 'applyTransition', { action: 'add', betweenItems: [A, B] }, { success: true, message: `Added fade transition on ${A} → ${B} at 10.00s.`, data: { transition: { kind: 'fade', durationSeconds: 0.033, alignment: 'center' } } });
  store('K03', 'trimItem', { itemId: B, handle: 'end', deltaSeconds: -1 }, { success: false, error: 'Trim was not applied: TRACK_LOCKED' });
  store('K04', 'deleteItems', { itemIds: [B] }, { success: true, data: { deletedItemIds: [B] } });
  // Not compared (g13.ts): not served yet, the harness cannot run it, contract-checked, skipped. U04 is a schema refusal: compared.
  store('U01', 'workspace', { command: 'cat', path: 'memory/missing.md' }, { success: false, error: 'File not found', code: 'WORKSPACE_FILE_NOT_FOUND' });
  line('U02', 'captureFrame', { timestamps: [1] }, '[image block 1]\n{"file":"U02-1.jpg","mimeType":"image/jpeg"}');
  store('U03', 'viewMaskFrame', { itemId: A, timelineSeconds: 9.98 }, { success: true });
  store('U04', 'viewMaskFrame', { itemId: A }, schema('viewMaskFrame', '$.timelineSeconds'));
  store('U05', 'viewItemDetails', { itemId: A, include: 'transcript' }, { success: true });
  store('U06', 'listAllowedDir', {}, { success: false, error: 'allowed_dir_not_configured' });
  line('L05', 'previewSmartMask', { frameRef: '<frameRef:L04>', strokes: [] }, 'SKIPPED: unresolved <frameRef:L04>');
  store('X01', 'exportProject', {}, { success: true });

  await mkdir(path.join(dir, 'results'), { recursive: true });
  await writeFile(path.join(dir, 'results.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  for (const l of lines) {
    const record = { ...l };
    delete record.result_json; delete record.actual_code;
    await writeFile(path.join(dir, 'results', `${record.id}.json`), JSON.stringify(record, null, 2));
  }
  await writeFile(path.join(dir, 'plan.json'), JSON.stringify({ conventions: { placeholder: '<kind:name>' },
    placeholders: { '<track:V1>': { from: 'S02', rule: 'data.track.id' }, '<frameRef:L04>': { from: 'L04', rule: 'data.frameRef' } } }, null, 2));
  await writeFile(path.join(dir, 'parallel.json'), JSON.stringify(parallel, null, 2));
  return { assets, parallel, ids: { TRK, OV, A, B, A2, MG } };
}
