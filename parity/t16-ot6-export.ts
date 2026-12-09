// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (plan rows A11 and A15 on OT-6): the whole OT-6 timeline exported by Cutframe, against a stored Xapp export of it.
// Lane R runs it (D2: the stored file is private); in the repo only the synthetic self-check tests/t16-parity-export.test.ts runs.
//   npx tsx parity/t16-ot6-export.ts --ref <Xapp OT-6 export .mp4> --out <dir> [--boxes <file>] [--store <dir>] [--port <n>]
// The document is our own rebuild, fixtures/OT-6 export timeline 13.92s (C).json (ot6Document): the three corpus clips on V1 (the
// speech vignette, the 1 s Fade on the first cut, the music clip's linear volume keyframes 1.0 @ 90 ms → 0.0 @ 3590 ms), the
// "Heading" text on O1 and the two default captions on C1. It is exported once in full (parity/g08-export.ts exportRanges, a
// persistent context as golden-export.ts). Then, ours against --ref:
//   - stream facts (golden-export.ts streamFacts / storedDiffs) and the A/V rule on ours (compareFacts: 0 <= audio − video < 21.4 ms
//     for AAC, start within 1 frame);
//   - every frame: SSIM >= 0.98 (A15; transition-metrics.ts) and PSNR >= 30 dB over RGB (EX-P11, F3 l.259);
//   - text boxes by the method of Xapp reference compares and facts (C).md 5.2, the same on both sides: each item's fixture box
//     grown 24 px; captions = the bounding rectangle of pixels with any channel >= 128 (< 50 px: no box); "Heading" = a time mask of
//     pixels near-white (all channels >= 200) on >= 98 % of its frames 0–149, present on a frame when >= 99 % of the mask is near-white.
//     Offset per item and frame = the largest of the four edge differences; gate ±4 px (EX-P11). Each caption's box must be on
//     exactly its displayed frames [ceil(30 × from), ceil(30 × to) − 1] on both sides (RC l.1351: so it is on the stored file). The two
//     captions' grown regions overlap, so on a frame outside caption k's window where caption j shows, k is present if either
//     (i) its count is >= 50 px once j's steady pixels (inked on every frame of j's window, same side) are left out, or (ii) fewer
//     than 50 of k's own steady pixels (from k's window, same side) are unlit (D131, D135). Not caught by either: a stale caption
//     that is moved, re-wrapped or faded through the whole window, or one whose own steady pixels are under 50 px (rule (ii) is
//     then off);
//   - loudness (EX-P09, lane C ruling Q3): ffmpeg ebur128 on both files, integrated within ±0.5 LU of --ref, printed as numbers. Our
//     true peak is reported, not gated: absolute peak and mix-relative loudness are the spec's, Xapp-relative loudness the runner's.
//     A loudness failure with the in-repo mix row green is a fixture or mix finding.
// --boxes <file>: lane R's per-frame boxes of the stored export ({ caption: {<frame>: [left, top, right, bottom, n]}, … }, lane R via
// lane A 24 Nov ~02:05): frame px, left / top inclusive, right / bottom exclusive (max + 1, read as right − 1, bottom − 1), n the
// thresholded pixel count (ignored). Only the caption entries are read: given, they are Xapp's caption boxes and the caption boxes
// measured from --ref are compared with them as a method check; their frames must be exactly the captions' displayed frames (57 + 52
// on OT-6), else a usage error that names counts only. The file's heading entries are a plain per-frame threshold, the method
// RC 5.2 rejects (RC l.1352), so they are never read: Xapp's heading box is always the time-mask box measured from --ref on the heading's
// displayed frames 0–149, and the heading must be present on 0–149 and absent from 150 on, on both sides (RC l.1340, l.1347, l.1353).
// Privacy (RC 5.2): the file is read at its own path only; no Xapp box value is written or printed, only offsets and pass / fail.
// Own provisional choices, not Xapp parity: caption 2's box (the fixture has no width) is the canvas width at x 0, so the line is
// centred at 540 and unbroken, where a measured box would put it too. Fonts (lane A ruling 24 Nov 01:56): the captions' Open Sans
// Regular is served from <store>/fonts by parity/t16-store-fonts.ts, routed on the export browser's context; no request reaches the
// network. Both files are checked against the fixture manifest (size and SHA-256, g08-export.ts storeFile) before the export; a missing
// or different file is a usage error naming the file.
// Exit: 0 passed, 1 compared in full and failed, 2 usage error or no verdict: the export threw or failed, or the comparison threw part
// way (its partial failures are not a verdict). Every path after the export writes report.json, status 'uncompared' with the error.
import { spawnSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Json } from './normalise';
import { atomicJson, inside, resolvedDestination } from './runner';
import { compareFacts, probeFile, storedDiffs, streamFacts } from './golden-export';
import { decodeFrames, exportRanges, MIN_SSIM, ssim, storeFile } from './g08-export';
import { OT6_FIXTURE } from './ot6-fade';
import { routeStoreFonts, STORE_FONTS, type StoreWeight } from './t16-store-fonts';
import type { ProjectDocument } from '../apps/web/src/store/model';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const MIN_PSNR_DB = 30, BOX_TOLERANCE_PX = 4, LOUDNESS_TOLERANCE_LU = 0.5;
/** RC 5.2 method constants. */
export const BOX_GROW_PX = 24, CAPTION_LEVEL = 128, CAPTION_MIN_PIXELS = 50, HEADING_LEVEL = 200, HEADING_MASK_SHARE = 0.98, HEADING_PRESENT_SHARE = 0.99;
/** Frames decoded per ffmpeg call: 24 × 1080 × 1920 × 4 ≈ 200 MB per side. */
export const CHUNK_FRAMES = 24;

// ---- Arguments ----------------------------------------------------------------------------------------------------------------
export class UsageError extends Error { readonly exitCode = 2; }
export const USAGE = 'Use npx tsx parity/t16-ot6-export.ts --ref <Xapp OT-6 export .mp4> --out <dir> [--boxes <file>] [--store <dir>] [--port <n>]';
export type Ot6Args = { ref: string; out: string; boxes?: string; store?: string; port?: number };
const FLAGS = ['--ref', '--out', '--boxes', '--store', '--port'] as const;
/** Every flag takes one value; an unknown flag, a repeated flag, a missing value or a missing --ref / --out is a usage error. */
export function parseArgs(argv: string[]): Ot6Args {
  const got: Partial<Record<(typeof FLAGS)[number], string>> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] as (typeof FLAGS)[number], v = argv[i + 1];
    if (!FLAGS.includes(flag)) throw new UsageError(`Unknown argument ${argv[i]}. ${USAGE}`);
    if (got[flag] !== undefined) throw new UsageError(`${flag} is given twice. ${USAGE}`);
    if (v === undefined || v.startsWith('--')) throw new UsageError(`${flag} needs a value. ${USAGE}`);
    got[flag] = v;
  }
  if (!got['--ref'] || !got['--out']) throw new UsageError(`--ref and --out are required. ${USAGE}`);
  const port = got['--port'] === undefined ? undefined : Number(got['--port']);
  if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new UsageError(`--port ${got['--port']} is not a port number. ${USAGE}`);
  return { ref: got['--ref'], out: got['--out'], ...(got['--boxes'] ? { boxes: got['--boxes'] } : {}), ...(got['--store'] ? { store: got['--store'] } : {}), ...(port ? { port } : {}) };
}
/** The real --ref file and the resolved --out directory; --out may not hold, be or sit inside --ref (or --boxes): the run never writes
 *  over its inputs (g06-export.ts's rule). */
export async function checkPaths(a: Ot6Args): Promise<{ ref: string; out: string; boxes?: string }> {
  const real = (f: string, flag: string) => realpath(path.resolve(f)).catch(() => { throw new UsageError(`${flag} ${f} does not exist. ${USAGE}`); });
  const ref = await real(a.ref, '--ref'), boxes = a.boxes === undefined ? undefined : await real(a.boxes, '--boxes'), out = await resolvedDestination(path.resolve(a.out));
  for (const [flag, f] of [['--ref', ref], ['--boxes', boxes]] as const) if (f && (inside(out, f) || inside(f, out))) throw new UsageError(`--out and ${flag} overlap: the run would write next to or over its input. ${USAGE}`);
  return { ref, out, ...(boxes ? { boxes } : {}) };
}

// ---- The OT-6 document (pure) ---------------------------------------------------------------------------------------------------
type Fx = { project: { canvas: { width: number; height: number }; fps: number; background: string; durationMs: number; expectedExportVideoFrames: number };
  items: any[]; captionStyles: Record<string, any>; transitions: any[] };
export type SourceMs = { speech: number; action: number; music: number };
const value = (v: unknown) => ({ defaultValue: v, keyframes: [] });
const track = (id: string, kind: string) => ({ id, name: id, kind, muted: false, solo: false, locked: false, hidden: false, volume: 1 });
const MEDIA: Record<string, keyof SourceMs> = { 'v1-speech': 'speech', 'v1-action': 'action', 'v1-music': 'music' };
/** The caption box each caption item gets: the fixture's, or for a caption without a width (caption 2) the canvas width at x 0. */
export const captionBox = (fx: Fx, c: any) => c.box.width === null ? { x: 0, y: c.box.y, width: fx.project.canvas.width, height: c.box.height } : { ...c.box };
/** OT-6 as a schema-4 document: clips name their media '@speech' / '@action' / '@music' (exportRanges uploads and swaps them). */
export function ot6Document(fx: Fx, sourceMs: SourceMs): ProjectDocument {
  const byId = (id: string) => { const i = fx.items.find(x => x.id === id); if (!i) throw Error(`${OT6_FIXTURE} has no item ${id}`); return i; };
  const clip = (id: string) => {
    const s = byId(id), p = s.properties, key = MEDIA[id];
    const volume = Array.isArray(s.volumeKeyframes) && s.volumeKeyframes.length
      ? { volume: { defaultValue: s.volumeKeyframes[0].value, keyframes: s.volumeKeyframes.map((k: { atItemMs: number; value: number }, n: number) => ({ id: `${id}-volume-${n}`, time: s.trimMs.from + k.atItemMs, value: k.value, easing: 'linear' })) } }
      : p.volume === undefined ? {} : { volume: value(p.volume) };
    return { id, type: 'video', trackId: 'V1', display: { ...s.displayMs }, trim: { ...s.trimMs }, playbackRate: s.speed, sourceDuration: sourceMs[key], details: { name: s.source }, metadata: { assetId: `@${key}` },
      properties: { positionX: value(p.x), positionY: value(p.y), width: value(p.width), height: value(p.height), scale: value(p.scale), opacity: value(p.opacity), ...volume },
      ...(s.effects.length ? { effects: s.effects.map((e: { kind: string; params: Record<string, number> }, order: number) => ({ id: `${id}-${e.kind}`, effectId: e.kind, enabled: true, order,
        parameters: Object.fromEntries(Object.entries(e.params).map(([k, v]) => [k, value(v)])) })) } : {}) };
  };
  const t = byId('o1-text'), tp = t.properties;
  const text = { id: t.id, type: 'text', trackId: 'O1', display: { ...t.displayMs }, trim: { from: 0, to: t.displayMs.to - t.displayMs.from }, playbackRate: 1, masks: [], effects: [],
    details: { text: t.text, fontFamily: 'Roboto-Bold', fontFamilyDisplay: tp.fontFamily },
    properties: { opacity: value(1), scale: value(1), rotation: value(0), fontSize: value(tp.fontSize), fontWeight: value(tp.fontWeight), fontStyle: value(tp.fontStyle), color: value(tp.color),
      backgroundColor: value('transparent'), textAlign: value(tp.textAlign), wordWrap: value('break-word'), borderWidth: value(tp.strokeWidth), borderColor: value('#000000'),
      positionX: value(tp.x), positionY: value(tp.y), width: value(tp.width), height: value(tp.height) } };
  const caption = (id: string) => {
    const c = byId(id), st = fx.captionStyles[c.style], box = captionBox(fx, c), from = c.displayMs.from, src = byId(c.generatedFrom), srcAt = (ms: number) => ms - src.displayMs.from + src.trimMs.from;
    const words = c.words.map((w: { text: string; fromMs: number; toMs: number }) => ({ text: w.text, startMs: w.fromMs - from, endMs: w.toMs - from, sourceStartMs: srcAt(w.fromMs), sourceEndMs: srcAt(w.toMs) }));
    return { id, type: 'caption', trackId: 'C1', display: { ...c.displayMs }, trim: { from: 0, to: c.displayMs.to - from }, playbackRate: 1, masks: [], effects: [], metadata: { captionMode: 'detached' },
      details: { text: c.text, words, fontFamily: 'OpenSans-Regular', fontFamilyDisplay: st.fontFamily, renderMode: st.renderMode, renderConfig: {} },
      properties: { fontSize: value(st.fontSize), fontWeight: value(String(st.fontWeight)), fontStyle: value(st.fontStyle), color: value(st.color), backgroundColor: value(st.background),
        borderWidth: value(st.strokeWidth), borderColor: value(st.strokeColor), textAlign: value(st.textAlign), textTransform: value(st.textTransform), letterSpacing: value(st.letterSpacing),
        opacity: value(1), scale: value(1), rotation: value(0), positionX: value(box.x), positionY: value(box.y), width: value(box.width), height: value(box.height) } };
  };
  const tr = fx.transitions.find(x => x.id === 't1');
  if (!tr) throw Error(`${OT6_FIXTURE} has no transition t1`);
  const tracks = [track('V1', 'video'), track('O1', 'overlay'), track('C1', 'caption')]; // bottom first (render/model.ts §53.5): V1, O1, C1
  return { schemaVersion: 4, rev: 0, groups: {}, duration: fx.project.durationMs, fps: fx.project.fps, size: { ...fx.project.canvas }, background: { type: 'color', value: fx.project.background },
    markers: [], tracks, layerOrder: tracks.map(x => ({ type: 'track', id: x.id })),
    items: [clip('v1-speech'), clip('v1-action'), clip('v1-music'), text, caption('c1-caption-1'), caption('c1-caption-2')],
    transitions: [{ id: tr.id, trackId: 'V1', fromId: tr.fromItem, toId: tr.toItem, kind: tr.kind, durationMs: tr.durationMs, alignment: tr.alignment }] } as unknown as ProjectDocument;
}

// ---- Measurements (pure) ------------------------------------------------------------------------------------------------------
export type Region = { x0: number; y0: number; x1: number; y1: number };              // [x0, x1) × [y0, y1)
export type Box = { left: number; top: number; right: number; bottom: number };        // inclusive px
/** A layout box grown by `grow` px each side, clipped to the frame. */
export const grown = (b: { x: number; y: number; width: number; height: number }, W: number, H: number, grow = BOX_GROW_PX): Region =>
  ({ x0: Math.max(0, Math.floor(b.x - grow)), y0: Math.max(0, Math.floor(b.y - grow)), x1: Math.min(W, Math.ceil(b.x + b.width + grow)), y1: Math.min(H, Math.ceil(b.y + b.height + grow)) });
/** PSNR over the RGB channels (alpha ignored), in dB; identical frames → Infinity. */
export function psnr(a: Uint8Array, b: Uint8Array): number {
  let se = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; se += d * d; n++; }
  return se === 0 ? Infinity : 10 * Math.log10(255 * 255 / (se / n));
}
/** RC 5.2 step 3, per frame: which pixels of `region` have any channel >= CAPTION_LEVEL, row-major in the region. */
export function captionInk(frame: Uint8Array, W: number, r: Region): Uint8Array {
  const w = r.x1 - r.x0, out = new Uint8Array(w * (r.y1 - r.y0));
  for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) { const i = (y * W + x) * 4; out[(y - r.y0) * w + x - r.x0] = frame[i] >= CAPTION_LEVEL || frame[i + 1] >= CAPTION_LEVEL || frame[i + 2] >= CAPTION_LEVEL ? 1 : 0; }
  return out;
}
/** The smallest rectangle (frame px) holding every inked pixel of `r` in the captionInk map `ink` of `band` (r inside band), leaving out
 *  the pixels set in `drop` (a band-sized map); null under CAPTION_MIN_PIXELS. */
export function inkBox(ink: Uint8Array, band: Region, r: Region, drop?: Uint8Array): Box | null {
  const w = band.x1 - band.x0;
  let n = 0, left = Infinity, top = Infinity, right = -1, bottom = -1;
  for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) {
    const i = (y - band.y0) * w + x - band.x0;
    if (ink[i] && !drop?.[i]) { n++; left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  }
  return n < CAPTION_MIN_PIXELS ? null : { left, top, right, bottom };
}
/** RC 5.2 step 3: the smallest rectangle holding every pixel of `region` with any channel >= CAPTION_LEVEL; null under CAPTION_MIN_PIXELS. */
export const captionInkBox = (frame: Uint8Array, W: number, r: Region): Box | null => inkBox(captionInk(frame, W, r), r, r);
/** RC 5.2 step 4, per frame: which pixels of `region` are near-white (all channels >= HEADING_LEVEL), row-major in the region. */
export function nearWhite(frame: Uint8Array, W: number, r: Region): Uint8Array {
  const w = r.x1 - r.x0, out = new Uint8Array(w * (r.y1 - r.y0));
  for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) { const i = (y * W + x) * 4; out[(y - r.y0) * w + x - r.x0] = frame[i] >= HEADING_LEVEL && frame[i + 1] >= HEADING_LEVEL && frame[i + 2] >= HEADING_LEVEL ? 1 : 0; }
  return out;
}
/** RC 5.2 step 4: the time mask over the item's displayed frames (near-white on >= HEADING_MASK_SHARE of them), its box in frame
 *  px (null for an empty mask), and per frame of `all` whether >= HEADING_PRESENT_SHARE of the mask is near-white there. */
export function headingMask(all: Uint8Array[], shown: number[], r: Region): { box: Box | null; present: boolean[]; pixels: number } {
  const w = r.x1 - r.x0, size = w * (r.y1 - r.y0), counts = new Uint16Array(size);
  for (const f of shown) { const m = all[f]; for (let i = 0; i < size; i++) counts[i] += m[i]; }
  const mask: number[] = [];
  for (let i = 0; i < size; i++) if (shown.length && counts[i] >= HEADING_MASK_SHARE * shown.length) mask.push(i);
  if (!mask.length) return { box: null, present: all.map(() => false), pixels: 0 };
  let left = Infinity, top = Infinity, right = -1, bottom = -1;   // a loop, not Math.min(...): the mask can pass the spread argument limit
  for (const i of mask) { const x = i % w, y = Math.floor(i / w); left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
  const box = { left: r.x0 + left, top: r.y0 + top, right: r.x0 + right, bottom: r.y0 + bottom };
  return { box, present: all.map(m => { let on = 0; for (const i of mask) on += m[i]; return on >= HEADING_PRESENT_SHARE * mask.length; }), pixels: mask.length };
}
/** RC 5.2 step 5: the largest of the four edge differences. */
export const boxOffset = (a: Box, b: Box) => Math.max(Math.abs(a.left - b.left), Math.abs(a.top - b.top), Math.abs(a.right - b.right), Math.abs(a.bottom - b.bottom));
/** [ceil(fps × from), ceil(fps × to) − 1]: the frames that show an item displayed over [from, to) ms (RC 5.2). */
export const shownFrames = (d: { from: number; to: number }, fps: number): [number, number] => [Math.ceil(fps * d.from / 1000), Math.ceil(fps * d.to / 1000) - 1];

/** Lane R's boxes file: per frame, [left, top, right, bottom, n], right / bottom exclusive, so the inclusive Box is right − 1,
 *  bottom − 1; n is ignored. Only 'caption' is read (its 'heading' entries are the per-frame threshold RC 5.2 rejects). Malformed
 *  caption entries are refused by name (usage errors). */
export type GivenBoxes = { caption: Map<number, Box> };
export function givenBoxes(json: unknown, label: string): GivenBoxes {
  const o = (json as Record<string, unknown> | null)?.caption;
  if (!o || typeof o !== 'object' || Array.isArray(o)) throw new UsageError(`${label} has no 'caption' object of frame → box`);
  return { caption: new Map(Object.entries(o as Record<string, unknown>).map(([k, v]) => {
    if (!/^\d+$/.test(k) || !Array.isArray(v) || v.length < 4 || !v.slice(0, 4).every(Number.isFinite)) throw new UsageError(`${label}: caption entry '${k}' is not <frame>: [left, top, right, bottom, n]`);
    return [Number(k), { left: v[0], top: v[1], right: v[2] - 1, bottom: v[3] - 1 }];
  })) };
}
/** The given caption frames must be exactly the captions' displayed frames (OT-6: 57 + 52), checked before the export. The refusal
 *  names counts only, never a frame or a box (RC 5.2 privacy). */
export function checkBoxesCoverage(g: GivenBoxes, L: Ot6Layout, label: string) {
  const want = new Set(L.captions.flatMap(({ shown: [a, b] }) => Array.from({ length: b - a + 1 }, (_, k) => a + k)));
  const extra = [...g.caption.keys()].filter(f => !want.has(f)).length, missing = [...want].filter(f => !g.caption.has(f)).length;
  if (extra || missing) throw new UsageError(`${label} has ${g.caption.size} caption frames, ${want.size} expected (${L.captions.map(c => c.shown[1] - c.shown[0] + 1).join(' + ')}): ${missing} missing, ${extra} outside the captions' displayed frames. ${USAGE}`);
}

// ---- The frame comparison (pure but for the frame sources) -----------------------------------------------------------------------
/** Where the text items are and when they show, in frames. */
export type Ot6Layout = { width: number; height: number; frames: number; heading: { region: Region; shown: [number, number] }; captions: { id: string; region: Region; shown: [number, number] }[] };
export function ot6Layout(fx: Fx): Ot6Layout {
  const { width: W, height: H } = fx.project.canvas, fps = fx.project.fps, t = fx.items.find(x => x.id === 'o1-text');
  return { width: W, height: H, frames: fx.project.expectedExportVideoFrames,
    heading: { region: grown(t.properties, W, H), shown: shownFrames(t.displayMs, fps) },
    captions: fx.items.filter(x => x.type === 'caption').map(c => ({ id: c.id, region: grown(captionBox(fx, c), W, H), shown: shownFrames(c.displayMs, fps) })) };
}
/** Decodes the given frame numbers (0-based) of one side as RGBA at the layout size. */
export type FrameSource = (frames: number[]) => Map<number, Uint8Array>;
export const fileFrames = (file: string, W: number, H: number): FrameSource => frames => decodeFrames(file, frames, W, H);
type Failure = { check: string; frame?: number; item?: string; expected: Json; actual: Json };
/** Every frame: SSIM and PSNR; the caption ink boxes and the heading near-white maps of both sides; then the box offsets. */
export function compareFrames(L: Ot6Layout, ours: FrameSource, theirs: FrameSource, given?: GivenBoxes, chunk = CHUNK_FRAMES) {
  const rows: { frame: number; ssim: number; psnrDb: number | null }[] = [], failures: Failure[] = [];
  const caps = { ours: L.captions.map(() => [] as (Box | null)[]), theirs: L.captions.map(() => [] as (Box | null)[]) }, white = { ours: [] as Uint8Array[], theirs: [] as Uint8Array[] };
  // One ink map per frame and side over the band that holds every caption region (the regions overlap: caption 2's is full width).
  const band: Region = L.captions.length ? { x0: Math.min(...L.captions.map(c => c.region.x0)), y0: Math.min(...L.captions.map(c => c.region.y0)), x1: Math.max(...L.captions.map(c => c.region.x1)), y1: Math.max(...L.captions.map(c => c.region.y1)) }
    : { x0: 0, y0: 0, x1: 0, y1: 0 };
  const ink = { ours: [] as Uint8Array[], theirs: [] as Uint8Array[] };
  for (let a = 0; a < L.frames; a += chunk) {
    const list = Array.from({ length: Math.min(chunk, L.frames - a) }, (_, k) => a + k), mine = ours(list), given_ = theirs(list);
    for (const f of list) {
      const o = mine.get(f), t = given_.get(f);
      if (!o || !t) throw Error(`Frame ${f} did not decode on ${o ? 'the --ref side' : 'our side'}`);
      const s = ssim(o, t, L.width, L.height), p = psnr(o, t);
      rows.push({ frame: f, ssim: s, psnrDb: Number.isFinite(p) ? p : null });
      if (s < MIN_SSIM) failures.push({ check: 'ssim', frame: f, expected: `>= ${MIN_SSIM}`, actual: s });
      if (p < MIN_PSNR_DB) failures.push({ check: 'psnr', frame: f, expected: `>= ${MIN_PSNR_DB} dB`, actual: p });
      ink.ours[f] = captionInk(o, L.width, band); ink.theirs[f] = captionInk(t, L.width, band);
      white.ours[f] = nearWhite(o, L.width, L.heading.region); white.theirs[f] = nearWhite(t, L.width, L.heading.region);
    }
  }
  const range = ([a, b]: [number, number]) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
  // The caption boxes (D131, D135). A caption's steady pixels on a side: those inked on every one of its displayed frames there. On a
  // frame outside caption k's window where another caption j shows, k has a box if either rule finds it:
  //   (i) the steady pixels of each caption shown there are left out before k's count, so the shown caption never counts as k, and
  //       ink that is not on all of j's frames (k stale on part of j's window) still counts;
  //  (ii) fewer than CAPTION_MIN_PIXELS of k's own steady pixels in its region are unlit (k stale through all of j's window, where (i)
  //       takes k's ink as j's); the box is then that of k's steady pixels. It needs k's steady pixels to be a box themselves.
  // On k's own frames and on frames where no other caption shows, nothing is left out: the box is captionInkBox's.
  const inWindow = (c: Ot6Layout['captions'][number], f: number) => f >= c.shown[0] && f <= c.shown[1];
  const bandW = band.x1 - band.x0;
  /** Pixels set in `m` inside `r` (band-sized maps), not counting those set in `minus`. */
  const countIn = (m: Uint8Array, r: Region, minus?: Uint8Array) => {
    let n = 0;
    for (let y = r.y0; y < r.y1; y++) for (let x = r.x0; x < r.x1; x++) { const i = (y - band.y0) * bandW + x - band.x0; if (m[i] && !minus?.[i]) n++; }
    return n;
  };
  for (const side of ['ours', 'theirs'] as const) {
    const own = L.captions.map(c => {
      const frames = range(c.shown).filter(f => f < L.frames);
      if (!frames.length) return null;
      const m = ink[side][frames[0]].slice();
      for (const f of frames.slice(1)) { const a = ink[side][f]; for (let i = 0; i < m.length; i++) m[i] &= a[i]; }
      return m;
    });
    L.captions.forEach((c, k) => {
      const mine = own[k], steadyBox = mine ? inkBox(mine, band, c.region) : null;
      for (let f = 0; f < L.frames; f++) {
        const otherShown = !inWindow(c, f) && L.captions.some((d, j) => j !== k && inWindow(d, f));
        const others = otherShown ? L.captions.flatMap((d, j) => j !== k && inWindow(d, f) && own[j] ? [own[j]!] : []) : [];
        let drop: Uint8Array | undefined;
        if (others.length) { drop = others[0].slice(); for (const m of others.slice(1)) for (let i = 0; i < drop.length; i++) drop[i] |= m[i]; }
        caps[side][k][f] = inkBox(ink[side][f], band, c.region, drop)
          ?? (otherShown && mine && steadyBox && countIn(mine, c.region, ink[side][f]) < CAPTION_MIN_PIXELS ? steadyBox : null);
      }
    });
  }
  const items: Record<string, Json> = {};
  // Captions: on each side a box on exactly the displayed frames; on the shown frames the offset to Xapp's box (given, else measured).
  L.captions.forEach((c, k) => {
    const shown = new Set(range(c.shown)), offsets: number[] = [], method: number[] = [];
    for (let f = 0; f < L.frames; f++) {
      const mine = caps.ours[k][f], measured = caps.theirs[k][f], xapp = given ? given.caption.get(f) ?? null : measured;
      for (const [check, box] of [['caption-frames', mine], ['caption-frames-ref', measured]] as const)
        if (!!box !== shown.has(f)) failures.push({ check, item: c.id, frame: f, expected: shown.has(f) ? 'a box (displayed frame)' : 'no box', actual: box ? 'a box' : 'no box' });
      if (!shown.has(f)) continue;
      if (given && xapp && measured) method.push(boxOffset(xapp, measured));
      if (!mine || !xapp) { if (mine) failures.push({ check: 'caption-box', item: c.id, frame: f, expected: 'a box on the --ref side', actual: 'none' }); continue; }
      const d = boxOffset(mine, xapp); offsets.push(d);
      if (d > BOX_TOLERANCE_PX) failures.push({ check: 'caption-box', item: c.id, frame: f, expected: `offset <= ${BOX_TOLERANCE_PX} px`, actual: d });
    }
    items[c.id] = { shownFrames: c.shown, oursBox: caps.ours[k][c.shown[0]] as unknown as Json, scoredFrames: offsets.length, maxOffsetPx: offsets.length ? Math.max(...offsets) : null,
      ...(given ? { methodCheckMaxOffsetPx: method.length ? Math.max(...method) : null } : {}) } as unknown as Json;
  });
  // Heading: one time-mask box per side over its displayed frames (0–149 on OT-6), Xapp's always measured from --ref (--boxes has
  // no heading reference); presence per frame on each side equals the displayed frames.
  const shownH = range(L.heading.shown), mineH = headingMask(white.ours, shownH, L.heading.region), theirsH = headingMask(white.theirs, shownH, L.heading.region);
  const setH = new Set(shownH);
  for (let f = 0; f < L.frames; f++) for (const [check, side] of [['heading-frames', mineH], ['heading-frames-ref', theirsH]] as const)
    if (side.present[f] !== setH.has(f)) failures.push({ check, item: 'o1-text', frame: f, expected: setH.has(f) ? 'present' : 'absent', actual: side.present[f] ? 'present' : 'absent' });
  const offsetsH: number[] = [];
  for (const f of shownH) {
    const xapp = theirsH.present[f] ? theirsH.box : null;
    if (!mineH.box || !xapp) { failures.push({ check: 'heading-box', item: 'o1-text', frame: f, expected: 'a box on both sides', actual: `${mineH.box ? '' : 'none on ours'}${!mineH.box && !xapp ? ', ' : ''}${xapp ? '' : 'none on --ref'}` }); continue; }
    const d = boxOffset(mineH.box, xapp); offsetsH.push(d);
    if (d > BOX_TOLERANCE_PX) failures.push({ check: 'heading-box', item: 'o1-text', frame: f, expected: `offset <= ${BOX_TOLERANCE_PX} px`, actual: d });
  }
  items['o1-text'] = { shownFrames: L.heading.shown, oursBox: mineH.box as unknown as Json, maskPixels: { ours: mineH.pixels, ref: theirsH.pixels }, scoredFrames: offsetsH.length,
    maxOffsetPx: offsetsH.length ? Math.max(...offsetsH) : null } as unknown as Json;
  const ssims = rows.map(r => r.ssim), psnrs = rows.map(r => r.psnrDb ?? Infinity);
  return { rows, failures, items, lowestSsim: Math.min(...ssims), lowestPsnrDb: Number.isFinite(Math.min(...psnrs)) ? Math.min(...psnrs) : null };
}

// ---- Loudness -----------------------------------------------------------------------------------------------------------------
/** The integrated loudness (LUFS) and true peak (dBFS) of ffmpeg ebur128's summary (the last "I:" and "Peak:" lines). */
export function parseEbur128(stderr: string): { integratedLufs: number; truePeakDbfs: number } {
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const i = /\bI:\s*(-?[\d.]+|-inf)\s*LUFS/.exec(summary), pk = /\bPeak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(summary);
  if (!stderr.includes('Summary:') || !i || !pk) throw Error('ffmpeg ebur128 printed no summary with "I: … LUFS" and "Peak: … dBFS"');
  const num = (s: string) => s === '-inf' ? -Infinity : Number(s);
  return { integratedLufs: num(i[1]), truePeakDbfs: num(pk[1]) };
}
export function loudness(file: string) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', file, '-vn', '-af', 'ebur128=peak=true', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw Error(`ffmpeg ebur128 ${file}: ${String(r.stderr ?? r.error).slice(-400)}`);
  return parseEbur128(r.stderr);
}
type Loudness = ReturnType<typeof parseEbur128>;
/** The runner's loudness gate: integrated within ±LOUDNESS_TOLERANCE_LU of --ref. True peak is reported, never a failure here: the
 *  absolute peak gate is the spec's (ruling: absolute peak and mix-relative loudness in the spec, Xapp-relative loudness in the runner). */
export function loudnessFailures(loud: { ours: Loudness; ref: Loudness }): { integratedDifferenceLu: number; failures: Json[] } {
  const dI = loud.ours.integratedLufs - loud.ref.integratedLufs;
  return { integratedDifferenceLu: dI, failures: Math.abs(dI) <= LOUDNESS_TOLERANCE_LU ? []
    : [{ check: 'loudness', expected: `|ours − ref| <= ${LOUDNESS_TOLERANCE_LU} LU`, actual: dI, note: 'a fixture or mix finding if the in-repo mix row is green (lane C ruling Q3)' }] };
}

// ---- The run ------------------------------------------------------------------------------------------------------------------
const sourceMsOf = (file: string) => {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  if (r.status !== 0) throw Error(`ffprobe ${file}: ${String(r.stderr)}`);
  return Math.round(Number(String(r.stdout).trim()) * 1000);
};
/** The store's Open Sans files, each checked against the fixture manifest (size and SHA-256, storeFile; manifestFiles maps the Fonts
 *  section to fonts/). No store, a missing file or a different file is a usage error naming the file. */
export async function storeFontFiles(store: string | undefined): Promise<Record<StoreWeight, string>> {
  const files = {} as Record<StoreWeight, string>;
  for (const [w, name] of Object.entries(STORE_FONTS) as [StoreWeight, string][]) {
    try { files[w] = (await storeFile(`fonts/${name}`, store)).file; }
    catch (e) { throw new UsageError(`The fixture store's ${name} cannot be used: ${e instanceof Error ? e.message : String(e)} (the captions' font is served from <store>/fonts, checked against the fixture manifest; never the network). ${USAGE}`); }
  }
  return files;
}
export type Ot6Report = Record<string, Json>;
/** Runs one stage after the export is under way. A throw writes report.json { status 'uncompared', export: { ...exp, error }, failures:
 *  `partial` } and returns it as `report` (exit 2: the failures found before the throw are kept but are not a verdict). */
export async function guarded<T>(out: string, base: Ot6Report, exp: Ot6Report, partial: Json[], stage: () => Promise<T>): Promise<{ value: T } | { report: Ot6Report }> {
  try { return { value: await stage() }; }
  catch (e) { return { report: await uncompared(out, base, { ...exp, error: e instanceof Error ? e.message : String(e) }, partial) }; }
}
export async function uncompared(out: string, base: Ot6Report, exp: Ot6Report, failures: Json[] = []): Promise<Ot6Report> {
  const report = { ...base, status: 'uncompared', export: exp, failures };
  await atomicJson(out, 'report.json', report);
  return report;
}
/** 0 passed, 1 compared in full and failed, 2 no verdict. */
export const exitCodeOf = (r: Ot6Report) => r.status === 'passed' ? 0 : r.status === 'failed' ? 1 : 2;
export async function runOt6Export(a: Ot6Args): Promise<Ot6Report> {
  const p = await checkPaths(a), fx = JSON.parse(await readFile(path.join(REPO, OT6_FIXTURE), 'utf8')) as Fx, L = ot6Layout(fx);
  const store = a.store ?? process.env.CUTFRAME_FIXTURES, fontFiles = await storeFontFiles(store);
  const files = { speech: await storeFile('corpus/tos-speech-45s.mp4', store), action: await storeFile('corpus/tos-action-30s.mp4', store), music: await storeFile('corpus/tos-credits-music-40s.mp4', store) };
  const doc = ot6Document(fx, { speech: sourceMsOf(files.speech.file), action: sourceMsOf(files.action.file), music: sourceMsOf(files.music.file) });
  let given: GivenBoxes | undefined;
  if (p.boxes) {
    let json: unknown;
    try { json = JSON.parse(await readFile(p.boxes, 'utf8')); } catch { throw new UsageError(`--boxes ${p.boxes} is not JSON. ${USAGE}`); }
    given = givenBoxes(json, '--boxes');
    checkBoxesCoverage(given, L, '--boxes');
  }
  const theirs = streamFacts(probeFile(p.ref), '--ref'), served = { '400': 0, '700': 0 };
  const base: Ot6Report = { version: 1, check: 'OT-6 full export against the stored Xapp export (A11, A15 on OT-6; EX-P01, P04, P05, P09, P11)', ref: p.ref, boxes: p.boxes ? 'captions given (--boxes); heading measured from --ref' : 'measured from --ref',
    media: Object.entries(files).map(([name, f]) => ({ name, ...f })) as unknown as Json, gates: { minSsim: MIN_SSIM, minPsnrDb: MIN_PSNR_DB, boxTolerancePx: BOX_TOLERANCE_PX, loudnessToleranceLu: LOUDNESS_TOLERANCE_LU },
    choices: { caption2Box: captionBox(fx, fx.items.find(x => x.id === 'c1-caption-2')), captionFont: 'OpenSans-Regular from the fixture store (manifest-checked, routed; never the network)' } as unknown as Json,
    fonts: { files: fontFiles, servedFromStore: served } as unknown as Json };
  if (theirs.video.width !== L.width || theirs.video.height !== L.height) throw new UsageError(`--ref is ${theirs.video.width} x ${theirs.video.height}, not the OT-6 canvas ${L.width} x ${L.height}`);
  // exportRanges launches its own persistent context and takes no hook, so its launch is wrapped for this one call: the store-font
  // routes go on the context before its first page loads. `routed` proves the wrap reached exportRanges' browser.
  const exported = await guarded(p.out, base, {}, [], async () => {
    const { chromium } = await import('@playwright/test'), launch = chromium.launchPersistentContext;
    let routed = false as boolean, runs: Awaited<ReturnType<typeof exportRanges>>;
    chromium.launchPersistentContext = async (...args: Parameters<typeof launch>) => { const c = await launch.call(chromium, ...args); await routeStoreFonts(c, fontFiles, served); routed = true; return c; };
    try {
      runs = await exportRanges(doc, { speech: files.speech.file, action: files.action.file, music: files.music.file }, [[0, L.frames - 1]], p.out, { port: a.port, title: 'OT-6 export', full: true, persistent: true });
    } finally { chromium.launchPersistentContext = launch; }
    if (!routed) throw Error('The store-font routes were not installed on the export browser (no persistent context was launched through @playwright/test chromium); nothing was compared');
    return runs[0];
  });
  if ('report' in exported) return exported.report;
  const run = exported.value;
  if (!run.file) return uncompared(p.out, base, { error: run.error ?? null });
  const file = run.file, failures: Json[] = [];
  const compared = await guarded(p.out, base, { file, codec: run.codec ?? null }, failures, async () => {
    const ours = streamFacts(probeFile(file), 'our export'), factDiffs = storedDiffs(theirs, ours), avFails = compareFacts(theirs, ours).slice(factDiffs.length);
    failures.push(...[...factDiffs, ...avFails].map(d => ({ check: 'stream', ...d }) as unknown as Json));
    if (!served['400']) failures.push({ check: 'fonts', expected: 'OpenSans-Regular.ttf served from the store for the captions', actual: 'not requested' });
    if (ours.video.frames !== L.frames) failures.push({ check: 'frames', expected: L.frames, actual: ours.video.frames });
    const n = Math.min(L.frames, ours.video.frames, theirs.video.frames);
    const frames = compareFrames({ ...L, frames: n }, fileFrames(file, L.width, L.height), fileFrames(p.ref, L.width, L.height), given);
    failures.push(...frames.failures as unknown as Json[]);
    const loud = { ours: loudness(file), ref: loudness(p.ref) }, gate = loudnessFailures(loud);
    failures.push(...gate.failures);
    const report: Ot6Report = { ...base, status: failures.length ? 'failed' : 'passed', ours: { file, codec: run.codec ?? null }, framesCompared: n,
      facts: { ref: theirs as unknown as Json, ours: ours as unknown as Json, differ: factDiffs.length, avRuleFailures: avFails.length },
      loudness: { ...loud, integratedDifferenceLu: gate.integratedDifferenceLu, truePeak: 'reported, not gated here (the spec gates absolute peak)' } as unknown as Json,
      lowestSsim: frames.lowestSsim, lowestPsnrDb: frames.lowestPsnrDb, items: frames.items, failures, rows: frames.rows as unknown as Json };
    await atomicJson(p.out, 'report.json', report);
    return report;
  });
  return 'report' in compared ? compared.report : compared.value;
}

async function main() {
  const r = await runOt6Export(parseArgs(process.argv.slice(2))) as Record<string, any>;
  console.log(`OT-6 export: ${r.status}`);
  if (r.status !== 'uncompared') {
    console.log(`frames ${r.framesCompared}; lowest SSIM ${r.lowestSsim.toFixed(4)} (gate ${MIN_SSIM}); lowest PSNR ${r.lowestPsnrDb === null ? 'identical' : `${r.lowestPsnrDb.toFixed(2)} dB`} (gate ${MIN_PSNR_DB})`);
    for (const [id, it] of Object.entries(r.items as Record<string, any>)) console.log(`${id}: max box offset ${it.maxOffsetPx ?? 'none'} px over ${it.scoredFrames} frames (gate ${BOX_TOLERANCE_PX})${it.methodCheckMaxOffsetPx !== undefined ? `; --boxes vs measured ${it.methodCheckMaxOffsetPx ?? 'none'} px` : ''}`);
    console.log(`loudness: ours ${r.loudness.ours.integratedLufs} LUFS, ref ${r.loudness.ref.integratedLufs} LUFS, difference ${r.loudness.integratedDifferenceLu.toFixed(2)} LU (gate ±${LOUDNESS_TOLERANCE_LU}); our true peak ${r.loudness.ours.truePeakDbfs} dBFS (reported, not gated: the spec gates it)`);
    console.log(`stream facts differing: ${r.facts.differ}; A/V rule failures: ${r.facts.avRuleFailures}; failures in all: ${r.failures.length}`);
  } else console.log(`no verdict${r.export.file ? ` (export ${r.export.file}; ${r.failures.length} failures found before the error)` : ''}: ${JSON.stringify(r.export.error)}`);
  console.log(`report: ${path.join(path.resolve(parseArgs(process.argv.slice(2)).out), 'report.json')}`);
  process.exitCode = exitCodeOf(r);
}
// A throw that reaches here came before the export (paths, store, media, --ref probe): nothing was compared, exit 2.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exitCode = 2; });
