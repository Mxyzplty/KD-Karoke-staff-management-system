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
// T27 slice 3 adds a second opt-in ({exportFrames: true}) for `--export` (parity/g03-export.ts); without it nothing above changes.
// It appends two rows (a video track and the black S4 clip at 0 s, so the export has no leading gap), writes assets.json (the S4
// asset id → S4) and the stored export frames frames/export/slotNN-pop-x1-<script>-kNN.png (tickets T27 Build 4 names; N =
// 60 × (slot − 1) + k) for slots 4 (Latin), 5 (emoji), 6 (CJK) and 61 (Latin, both sides of the 121.5 s split). Each frame is drawn
// by drawG03Frame from the formula oracle (parity/oracle/text.ts pop timing): every non-whitespace grapheme is a filled 90 × 120
// box, 30 px apart, the row centred on the canvas and scaled about its centre by the pop scale, at 8-bit value round(255 × pop
// opacity × the slot's keyframed opacity), on black. Slot 61: opacity 0.2 at 120 s to 1 at 121.9 s (c015, linear); the split's right
// piece replays the pop from 121.5 s. Not Cutframe's render: the frames test the comparator, never the renderer. `exportFault`
// writes one stored frame wrong (G03_EXPORT_FAULTS, Build 5's seeded frame faults); the frames a test exporter returns stay clean.
// Two more rows centre s05 and s06 and store their drawnBox (canvas px), as the reference's transformItem results do. `cjk` gives slot 6
// another preset and draws it with two different fonts, as in the real run (Xapp's system font against ours): the stored frames
// with STORED_GLYPHS, the test exporter's with its own glyphs in Cutframe's text box (drawCjkFrame; anti-aliased, every preset). The
// frame names keep 'pop'.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { writeContext, writeDetails } from './g01-synthetic';
import { apply, boxMatrix, invert } from './oracle/item';
import { applyTextChannels, graphemes, graphemeStates, textChannels } from './oracle/text';
import { createEditor } from '../apps/web/src/timeline/harness';
import { setIdSource } from '../apps/web/src/timeline/model';
import { PARITY } from '../apps/web/src/text/parity-switches';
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
/** The `exportFrames` rows (last) and the stored S4 asset id assets.json names. */
export const G03_EXPORT_ROWS = ['syn-video-track', 'syn-s4-addMedia'] as const, G03_S4_ASSET = 'syn-asset-s4';
/** The `exportFrames` rows that centre s05 and s06, with the stored drawnBox of their two 90 px glyphs. */
export const G03_CENTRED = ['s05-transformItem-center', 's06-transformItem-center'] as const;
const BOX_210 = { x: 435, y: 900, width: 210, height: 120 };
export const G03_EXPORT_STEPS = { ok: 'syn-export-ok', refused: 'syn-export-refused' } as const;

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
/** The two read results, from Cutframe's editor run of the edit rows (every base row but the schema refusal) in list order, under
 *  the parity switch the replay uses (weightFace 'keep', T27 slice 3). */
function readResults(rows: Row[]) {
  const syn = new Map<string, string>(); // synthetic id → Cutframe id
  let n = 0;
  const face = PARITY.weightFace;
  PARITY.weightFace = 'keep';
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
  } finally { setIdSource(null); PARITY.weightFace = face; }
}

// ---- The export frames (T27 slice 3).
export type G03ExportFault = 'box-2px' | 'size-2pct' | 'alpha-0.02' | 'late-1-frame' | 'below-ssim' | 'emoji-alpha-0.02';
type Script = 'latin' | 'emoji' | 'cjk';
const FW = 1080, FH = 1920, BOX_W = 90, BOX_H = 120, GAP = 30;
/** The slots the frames sample: s04 at 6 s is slot 4, s05 slot 5, s06 slot 6, s61 slot 61 (slot = start / 2 + 1). */
const SLOTS: Record<number, { text: string; script: Script; ks: number[] }> = {
  4: { text: 'AB', script: 'latin', ks: [0, 3, 5, 10, 30, 59] },
  5: { text: 'A\u{1F469}\u{1F3FD}‍\u{1F4BB}', script: 'emoji', ks: [0, 3, 5, 10, 30, 59] },
  6: { text: '中文', script: 'cjk', ks: [0, 3, 5, 10, 30, 59] },
  // 0–44 the left piece (opacity curve rising), 45– the right piece (the pop replayed from 121.5 s).
  61: { text: 'CD', script: 'latin', ks: [0, 10, 40, 45, 50, 59] },
};
const frameName = (slot: number, script: Script, k: number) => `slot${String(slot).padStart(2, '0')}-pop-x1-${script}-k${String(k).padStart(2, '0')}.png`;
const names = (script: Script) => Object.entries(SLOTS).filter(([, s]) => s.script === script).flatMap(([slot, s]) => s.ks.map(k => frameName(Number(slot), script, k)));
/** The stored export frame names, by script. */
export const G03_EXPORT = { latin: names('latin'), emoji: names('emoji'), cjk: names('cjk') };
/** Build 5's seeded frame faults: the stored frame each one changes, the check that must catch it, and the grapheme (1-based) it moves. */
export const G03_EXPORT_FAULTS: Record<G03ExportFault, { slot: number; check: string; frame: number; grapheme?: number }> = {
  'box-2px': { slot: 4, check: 'position', frame: 210, grapheme: 2 }, // the second box 2 px right
  'size-2pct': { slot: 61, check: 'size', frame: 3640, grapheme: 1 }, // the first box 2 px wider (90 → 92 px)
  'alpha-0.02': { slot: 4, check: 'alpha', frame: 239, grapheme: 1 }, // the first box 5 / 255 darker
  'late-1-frame': { slot: 5, check: 'offset', frame: 245, grapheme: 1 }, // frame 245 stored as frame 244
  'below-ssim': { slot: 61, check: 'ssim', frame: 3659 }, // the bottom fifth (rows 1536–1919) grey 128
  'emoji-alpha-0.02': { slot: 5, check: 'alpha', frame: 270, grapheme: 2 }, // the emoji's box 5 / 255 darker, in a frame at rest
};
type Box = { x0: number; x1: number; y0: number; y1: number };
/** One box per non-whitespace grapheme, 90 × 120 px, 30 px apart, the row centred on the canvas and scaled about its centre. */
function boxes(text: string, scale: number): Box[] {
  const n = graphemes(text).filter(g => g.trim()).length, left = FW / 2 - (n * BOX_W + (n - 1) * GAP) / 2;
  const sx = (x: number) => Math.round(FW / 2 + (x - FW / 2) * scale);
  return Array.from({ length: n }, (_, i) => { const x = left + i * (BOX_W + GAP); return { x0: sx(x), x1: sx(x + BOX_W), y0: Math.round(FH / 2 - BOX_H / 2 * scale), y1: Math.round(FH / 2 + BOX_H / 2 * scale) }; });
}
/** Frame f as 8-bit RGB (1080 × 1920): each box filled [x0, x1) × [y0, y1) at the slot's value; `tweak` changes one box (faults). */
function draw(f: number, tweak?: (grapheme: number, b: Box, v: number) => [Box, number]): Buffer {
  const out = Buffer.alloc(FW * FH * 3), slot = Math.floor(f / 60) + 1, s = SLOTS[slot];
  if (!s) return out;
  const t = f / 30, start = slot === 61 && t >= 121.5 ? 121.5 : 2 * (slot - 1);
  const ch = textChannels({ version: 1, preset: 'pop', speed: 1 }, (t - start) * 1000);
  // c015: slot 61's opacity 0.2 at 120 s to 1 at 121.9 s (linear, held after); the other slots have no opacity keyframes.
  const key = slot === 61 ? Math.min(1, 0.2 + 0.8 * Math.max(0, t - 120) / 1.9) : 1, v = Math.round(255 * ch.opacity * key);
  boxes(s.text, ch.scale).forEach((b0, i) => {
    const [b, value] = tweak ? tweak(i + 1, b0, v) : [b0, v];
    for (let y = Math.max(0, b.y0); y < Math.min(FH, b.y1); y++) out.fill(value, (y * FW + Math.max(0, b.x0)) * 3, (y * FW + Math.min(FW, b.x1)) * 3);
  });
  return out;
}
/** The oracle's frame f (8-bit RGB, 1080 × 1920): what a clean export of the synthetic rows shows at f. */
export const drawG03Frame = (f: number) => draw(f);
function storedFrame(f: number, fault?: G03ExportFault): Buffer {
  const want = fault ? G03_EXPORT_FAULTS[fault] : undefined;
  if (!want || want.frame !== f) return draw(f);
  if (fault === 'late-1-frame') return draw(f - 1);
  if (fault === 'below-ssim') { const b = draw(f); b.fill(128, 1536 * FW * 3); return b; }
  return draw(f, (g, b, v) => g !== want.grapheme ? [b, v] : fault === 'box-2px' ? [{ ...b, x0: b.x0 + 2, x1: b.x1 + 2 }, v]
    : fault === 'size-2pct' ? [{ ...b, x1: b.x1 + 2 }, v] : [b, v - 5]);
}
// ---- Slot 6 in two fonts (review Major 2).
/** `speed` 1 by default; `gap` between the stored glyphs (px); `drawnAs` [f, g]: the stored frame f shows frame g. */
export type G03Cjk = { preset: string; speed?: number; gap?: number; drawnAs?: [number, number] };
/** One font: glyphs `width` × 120 px, `gap` px apart, their row `dy` px below the middle of the text box `box` (canvas px). */
export type Glyphs = { width: number; gap: number; dy: number; box: { x: number; y: number; width: number; height: number } };
/** Xapp's side: a 192 px high box (Cutframe's is 159 px; agent tool results, G-03, transformItem). */
export const STORED_GLYPHS: Glyphs = { width: 110, gap: 60, dy: 12, box: { x: 400, y: 864, width: 280, height: 192 } };
/** Frame f of slot 6 (8-bit RGB, 1080 × 1920): each glyph a filled box, moved by the oracle's channels and drop as a fraction of
 *  `box`; a pixel's coverage comes from 4 × 4 samples. */
export function drawCjkFrame(f: number, o: G03Cjk, g: Glyphs): Buffer {
  const out = Buffer.alloc(FW * FH * 3), a = { version: 1 as const, preset: o.preset, speed: o.speed ?? 1 }, tau = f * 1000 / 30 - 10_000, ch = textChannels(a, tau);
  const b = applyTextChannels({ ...g.box, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, opacity: 1 }, ch);
  const m = boxMatrix({ x: b.x, y: b.y, W: b.width, H: b.height, sx: b.scaleX, sy: b.scaleY, rotation: b.rotation, skew: b.skewX, flipX: false, flipY: false }), back = invert(m);
  graphemeStates(a, SLOTS[6].text, tau).forEach((s, i, all) => {
    const v = s.visible ? 255 * ch.opacity * s.opacity : 0, step = g.width + g.gap;
    const x0 = (g.box.width - all.length * step + g.gap) / 2 + i * step, y0 = (g.box.height - BOX_H) / 2 + g.dy + s.drop * g.box.height, x1 = x0 + g.width, y1 = y0 + BOX_H;
    const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([x, y]) => apply(m, x, y)), xs = corners.map(c => c[0]), ys = corners.map(c => c[1]);
    for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(FH, Math.max(...ys)); y++) for (let x = Math.max(0, Math.floor(Math.min(...xs))); x < Math.min(FW, Math.max(...xs)); x++) {
      let hit = 0;
      for (let k = 0; k < 16; k++) { const [px, py] = apply(back, x + (k % 4 + .5) / 4, y + ((k >> 2) + .5) / 4); if (px >= x0 && px < x1 && py >= y0 && py < y1) hit++; }
      const p = (y * FW + x) * 3, value = Math.round(v * hit / 16);
      if (value > out[p]) out.fill(value, p, p + 3);
    }
  });
  return out;
}
/** An 8-bit RGB PNG (filter 0, no interlace). */
export function png8(width: number, height: number, rgb: Uint8Array): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, 'latin1');
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
    return Buffer.concat([head, data, crc]);
  };
  const stride = width * 3 + 1, raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * stride + 1);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Writes `<dir>/results/<id>.json` per row and `<dir>/calls.json` (one ordered block); returns the block. With `exportFrames`, also
 *  the S4 rows, `<dir>/assets.json` and `<dir>/frames/export/*.png`. */
export async function writeSyntheticG03(dir: string, o: { fault?: G03Fault; preOpenAndReads?: boolean; exportFrames?: boolean; exportFault?: G03ExportFault; exportSteps?: 'ok-then-refused' | 'refused'; cjk?: G03Cjk } = {}) {
  if (o.fault && VARIANT_FAULTS.includes(o.fault) && !o.preOpenAndReads) throw Error(`synthetic G-03: the '${o.fault}' fault needs {preOpenAndReads: true}`);
  if (o.exportFault && !o.exportFrames) throw Error(`synthetic G-03: the '${o.exportFault}' fault needs {exportFrames: true}`);
  if (o.exportSteps && !o.exportFrames) throw Error('synthetic G-03: exportSteps needs {exportFrames: true}');
  if (o.cjk && !o.exportFrames) throw Error('synthetic G-03: cjk needs {exportFrames: true}');
  const { track, s04, s05, s06, s61, s61Right } = G03_IDS;
  const rows: Row[] = [
    { id: 'c007-manageTrack', tool: 'manageTrack', input: { action: 'create', kind: 'overlay' }, ts: at(0),
      result: { success: true, data: { track: { id: track, kind: 'overlay' } } } },
    { id: 's04-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: 'AB', timelineStart: 6 }, ts: at(10),
      result: { success: true, data: { itemId: s04, type: 'text', trackId: track } } },
    { id: 's05-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: 'A\u{1F469}\u{1F3FD}‍\u{1F4BB}', timelineStart: 8 }, ts: at(20),
      result: { success: true, data: { itemId: s05, type: 'text', trackId: track } } },
    { id: 's06-addText', tool: 'addText', input: { ...TEXT, trackId: track, textContent: '中文', timelineStart: 10, ...o.cjk ? { textAnimation: { preset: o.cjk.preset, speed: o.cjk.speed ?? 1 } } : {} }, ts: at(30),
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
  if (o.exportFrames) {
    // The black S4 clip (3 s) on a video track under the overlay, from 0 s: the export then starts at 0 s, so the stored frame
    // indices are timeline frames (a full export drops a leading gap, §53.8.2).
    rows.push({ id: G03_EXPORT_ROWS[0], tool: 'manageTrack', input: { action: 'create', kind: 'video', position: 'bottom' }, ts: at(95),
      result: { success: true, data: { track: { id: 'syn-track-video', kind: 'video' } } } },
    { id: G03_EXPORT_ROWS[1], tool: 'addMedia', input: { trackId: 'syn-track-video', timelineStart: 0, items: [{ assetId: G03_S4_ASSET }] }, ts: at(96),
      result: { success: true, data: { addedItemIds: ['syn-item-s4'] } } },
    ...([[G03_CENTRED[0], s05, BOX_210], [G03_CENTRED[1], s06, o.cjk ? STORED_GLYPHS.box : BOX_210]] as const).map(([id, itemId, drawnBox]) => ({ id, tool: 'transformItem', input: { itemId, center: true }, ts: at(96.5),
      result: { success: true, data: { itemId, drawnBox: { ...drawnBox } } }, note: REBUILT })));
    if (o.exportSteps) rows.push(...(o.exportSteps === 'refused' ? [] : [{ id: G03_EXPORT_STEPS.ok, tool: 'exportProject', input: {}, ts: at(97), result: { success: true } }]),
      { id: G03_EXPORT_STEPS.refused, tool: 'exportProject', input: {}, ts: at(98), result: { success: false, error: 'a refused export (synthetic)', code: 'SEEDED' } });
    await mkdir(path.join(dir, 'frames', 'export'), { recursive: true });
    await writeFile(path.join(dir, 'assets.json'), JSON.stringify({ [G03_S4_ASSET]: 'S4' }, null, 2));
    for (const [slot, s] of Object.entries(SLOTS)) for (const k of s.ks) {
      const f = 60 * (Number(slot) - 1) + k;
      await writeFile(path.join(dir, 'frames', 'export', frameName(Number(slot), s.script, k)), png8(FW, FH, o.cjk && slot === '6' ? drawCjkFrame(f === o.cjk.drawnAs?.[0] ? o.cjk.drawnAs[1] : f, o.cjk, { ...STORED_GLYPHS, gap: o.cjk.gap ?? STORED_GLYPHS.gap }) : storedFrame(f, o.exportFault)));
    }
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
