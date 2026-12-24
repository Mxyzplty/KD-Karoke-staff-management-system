// SPDX-License-Identifier: AGPL-3.0-only
// `parity --golden G-03 … --export --assets <assets.json> [--media S4=<file>]` (tickets T27 Build 2 and 4; lane A's rulings of
// 13 Dec 05:51 and 06:12): the replayed project (parity/g03.ts: the last successful exportProject's state, or the end) is exported
// by Cutframe's own export in headless Chromium (parity/g08-export.ts exportRanges, one range export per cluster of stored frames)
// with the parity switches on: weightFace 'keep' and fontChain 'bundled' (apps/web/src/text/parity-switches.ts). The page gets
// 'keep' from a context route on that module's Vite body: exactly one `weightFace: 'switch'` default is replaced per served body
// (Q1). Proof counters: served at least once, and exactly one replacement and one `fontChain: 'bundled'` default per body, else the
// export is uncompared, never passed.
// Each stored frame frames/export/slotNN-<preset>-x<speed>-<script>-kNN.png (N = 60 × (slot − 1) + k, t = N / 30) is paired with
// Cutframe's exported frame N, both decoded by ffmpeg to RGBA:
//   - Ink is a pixel with max(R, G, B) >= 8 (the settled alpha threshold 8 / 255). Consecutive ink columns form one band: the box
//     of one grapheme. Own provisional reading of T05's per-grapheme check.
//   - The band counts of the two frames must match (a `count` difference otherwise). Both 0: nothing is drawn on either side;
//     in the slot's last stored frame, where its text must show, that is an open line.
//     Equal to the non-whitespace graphemes of the text shown at t: each band is checked; equal to another number, the bands do
//     not segment into graphemes and the frame's per-grapheme checks are uncompared (scope §5).
//   - Latin: each grapheme's position (x0, y0) within ±1 px, size (width, height) within ±1 %, mean alpha within ±0.01 (T05), then
//     SSIM >= 0.98 on the whole frame (A15; parity/runner.ts compareFrames, the global SSIM of the T00 harness).
//   - Emoji and CJK (timing and motion only, G-03 decision 2; never in A15's count). The two sides draw them with different fonts in
//     text boxes of different heights, and the motion is a fraction of the box. So each side is measured against itself: its own settled
//     graphemes (the slot's last stored frame) and its own box (the stored and Cutframe's drawnBox), moved by the preset's channels
//     (parity/oracle/text.ts). What is left over must agree: each grapheme's centre (weighted by its light, so it moves as the text
//     does whatever the glyph's shape) within ±1 px, its light relative to the settled frame within ±0.01. A band count differs only
//     where the font cannot explain it. Everything else is an open line (uncompared).
//   - CJK frames are compared only when a Noto Sans SC file sits in <store>/fonts (T05's check: tests/ui/t05-text.spec.ts l.303) and
//     the page fetched it through T05's routes (fonts.cjk > 0) and loaded it (fonts.loaded: a file that was fetched but not decoded
//     leaves the system font); else they skip (T05's notice or CJK_UNSERVED): uncompared (ruling 3). The report names the file and its SHA-256.
//     Every other Google Fonts request gets a 404 from a catch-all route, registered first so that T05's two routes win (fix 2).
// The media: the stored S4 asset id (--assets) is placed as '@S4' and uploaded from --media S4=<file> (SHA-256 recorded, not
// checked) or from the fixture store (manifest-checked). A missing frames/export/ leaves the export uncompared (own provisional), and so
// does a missing stored frame: the frames there are compared, but the export never passes on them alone (l.552; main session, item 132).
// Run by Author on D2 only; implementers test it with an injected exporter (tests/t27-g03-export.test.ts) and the wiring in Chromium.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';
import { compareFrames, inside } from './runner';
import { sha256 } from './fixtures';
import { clusters, decodeFrames, exportRanges, MIN_SSIM, storeFile, videoSize, type RangeRun } from './g08-export';
import { frameSpan } from './g06-export';
import { apply, boxMatrix } from './oracle/item';
import { applyTextChannels, graphemes, graphemeStates, textChannels, type Channels, type TextAnimation } from './oracle/text';
import { exportPlan, fpsOf, itemBox } from '../apps/web/src/render/model';
import type { ProjectDocument, RecordData } from '../apps/web/src/store/model';

export type G03FrameDiff = { part: 'frame'; path: string; slot: number; frame: number; grapheme?: number; check: string; expected: Json; actual: Json; note?: string };
export type G03ExportResult = { diffs: G03FrameDiff[]; summary: { [key: string]: any }; uncompared?: string };
/** A text box in canvas px before rotation (transformItem's data.drawnBox). */
export type DrawnBox = { x: number; y: number; width: number; height: number };
/** By Cutframe item id: the box after its last successful transformItem, as stored and as Cutframe's own result gives it. */
export type DrawnBoxes = Map<string, { stored: DrawnBox; ours: DrawnBox }>;
/** The export comparison runG03 calls (`export` option) with the exported state, where it was taken, the report directory and the drawn boxes. */
export type G03Export = (doc: ProjectDocument, at: string, out: string, boxes: DrawnBoxes) => Promise<G03ExportResult>;
/** Per served body of the parity-switches module: the weightFace defaults replaced and the `fontChain: 'bundled'` defaults found. */
export type ParitySwitchProof = { served: number; replaced: number[]; bundled: number[] };
/** `cjk`: how often the page asked for the CJK font file. `loaded`: a Noto Sans SC face was loaded in the page when the export was done. */
export type CjkFontProof = { cjk: number; loaded: boolean };
/** Exports frames a…b of `doc` per range (exportRanges' contract) and reports the parity-switches route's counters. */
export type G03Exporter = (doc: ProjectDocument, media: Record<string, string>, ranges: [number, number][], out: string) => Promise<{ runs: RangeRun[]; switches: ParitySwitchProof; fonts: CjkFontProof }>;

export const ALPHA_THRESHOLD = 8 / 255, INK = 8;
/** Frames per ffmpeg decode call: g08-export's ff() reads at most 1 GiB (maxBuffer 1 << 30, l.141); 129 at 1080 × 1920. */
export const decodeCap = (W: number, H: number) => Math.max(1, Math.floor(2 ** 30 / (W * H * 4)));
export const TOLERANCES = { positionPx: 1, size: 0.01, alpha: 0.01, offsetPx: 1 };
const S4_FILE = 'synthetic/S4-black-1080x1920-3s.mp4';
const CJK_FONT = /NotoSansSC.*\.(ttf|otf|woff2?)$/i;
/** T05's skip notice (tests/ui/t05-text.spec.ts l.304), word for word. */
export const CJK_SKIP = 'The CJK font (Noto Sans SC) is not in $CUTFRAME_FIXTURES/fonts, so the CJK render check is skipped; Chinese, Japanese and Korean characters are drawn with the default sans-serif font: the CJK font (Noto Sans SC) could not be loaded. Check the connection.';
const CJK_UNSERVED = 'The CJK font (Noto Sans SC) is in the fixture store, but the export page never fetched it through the font route or could not load it, so the CJK frames may be drawn with the fallback font: they are not compared (T27 acceptance l.550: CJK is never compared on the fallback font)';
const A15_REASON = 'A15\'s SSIM counts the Latin frames only; emoji and CJK frames are compared for timing and motion (G-03 decision 2)';
type Script = 'latin' | 'emoji' | 'cjk';
type Stored = { file: string; slot: number; k: number; frame: number; script: Script };

/** The stored frames: group 1 = slot, group 4 = script, group 5 = k (G03_FRAME_NAME's groups; runG03 checks the mapping first). */
function storedFrames(names: string[], pattern: string): Stored[] {
  const re = new RegExp(pattern), out: Stored[] = [], byFrame = new Map<number, string>();
  for (const file of names.sort()) {
    const m = re.exec(file), slot = Number(m?.[1]), k = Number(m?.[5]), script = m?.[4];
    if (!m || !Number.isInteger(slot) || slot < 1 || !Number.isInteger(k) || k < 0) throw Error(`frames/export/${file}: --frame-name gives no slot and k (group 1 = slot, group 5 = k)`);
    if (script !== 'latin' && script !== 'emoji' && script !== 'cjk') throw Error(`frames/export/${file}: group 4 must name the script, latin, emoji or cjk (got ${script ?? 'nothing'})`);
    if (k > 59) throw Error(`frames/export/${file}: k is ${k}, but a slot has 60 frames, k00 to k59`);
    const frame = 60 * (slot - 1) + k;
    if (byFrame.has(frame)) throw Error(`frames/export/${byFrame.get(frame)} and frames/export/${file} both name frame ${frame}`);
    byFrame.set(frame, file); out.push({ file, slot, k, frame, script });
  }
  return out.sort((a, b) => a.frame - b.frame);
}

// ---- Bands: the boxes of the ink columns.
type Band = { x0: number; x1: number; y0: number; y1: number; alpha: number };
export function bands(rgba: Uint8Array, W: number, H: number): Band[] {
  const n = new Uint32Array(W), sum = new Float64Array(W), top = new Int32Array(W).fill(H), bottom = new Int32Array(W).fill(-1);
  for (let y = 0; y < H; y++) for (let x = 0, p = y * W * 4; x < W; x++, p += 4) {
    const m = Math.max(rgba[p], rgba[p + 1], rgba[p + 2]);
    if (m < INK) continue;
    n[x]++; sum[x] += m; if (y < top[x]) top[x] = y; bottom[x] = y;
  }
  const out: (Band & { n: number; s: number })[] = [];
  for (let x = 0; x < W; x++) {
    if (!n[x]) continue;
    const last = out.at(-1);
    if (last && last.x1 === x - 1) { last.x1 = x; last.y0 = Math.min(last.y0, top[x]); last.y1 = Math.max(last.y1, bottom[x]); last.n += n[x]; last.s += sum[x]; }
    else out.push({ x0: x, x1: x, y0: top[x], y1: bottom[x], alpha: 0, n: n[x], s: sum[x] });
  }
  return out.map(({ n: c, s, ...b }) => ({ ...b, alpha: s / c / 255 }));
}
const round = (v: number) => Math.round(v * 1e4) / 1e4;

// ---- Emoji and CJK: what the preset makes of one side's settled text.
/** Below this opacity a dark part of an emoji falls under INK, so the band and its centre are no longer the whole glyph's. */
const FAINT = 0.25;
const EPS = 1e-6;
/** The light in a band's box: the sum of max(R, G, B) and its centre. Every affine move of the glyph moves the centre with it, and the
 *  sum grows with the scale squared and the opacity only. */
type Light = { sum: number; x: number; y: number };
function light(rgba: Uint8Array, W: number, b: Band): Light {
  let sum = 0, x = 0, y = 0;
  for (let r = b.y0; r <= b.y1; r++) for (let c = b.x0, p = (r * W + c) * 4; c <= b.x1; c++, p += 4) { const m = Math.max(rgba[p], rgba[p + 1], rgba[p + 2]); sum += m; x += m * (c + .5); y += m * (r + .5); }
  return { sum, x: x / sum, y: y / sum };
}
/** Where the settled point (x, y) of a text in `box` is under the channels and a per-grapheme drop (§56.3, §56.6; the box matrix of §53.2.2). */
function moved(box: DrawnBox, ch: Channels, drop: number, { x, y }: { x: number; y: number }): [number, number] {
  const a = applyTextChannels({ ...box, scaleX: 1, scaleY: 1, rotation: 0, skewX: 0, opacity: 1 }, ch);
  return apply(boxMatrix({ x: a.x, y: a.y, W: a.width, H: a.height, sx: a.scaleX, sy: a.scaleY, rotation: a.rotation, skew: a.skewX, flipX: false, flipY: false }), x - box.x, y - box.y + drop * box.height);
}
/** The preset's state of a text item at timeline ms: the box channels and each non-whitespace grapheme with its opacity. */
function animated(item: RecordData, tMs: number) {
  const a = (item.details?.textAnimation ?? { version: 1, preset: 'none' }) as TextAnimation, tau = tMs - item.display.from, ch = textChannels(a, tau);
  return { ch, graphemes: graphemeStates(a, String(item.details?.text ?? ''), tau).filter(g => g.grapheme.trim()).map(g => ({ ...g, opacity: g.visible ? ch.opacity * g.opacity : 0 })) };
}
type Animated = ReturnType<typeof animated>;
const upright = ({ ch }: Animated) => Math.abs(ch.rotation) < EPS && Math.abs(ch.skew) < EPS;
const atRest = (s: Animated) => upright(s) && Math.abs(s.ch.scale - 1) < EPS && Math.abs(s.ch.tx) < EPS && Math.abs(s.ch.ty) < EPS && s.graphemes.every(g => g.opacity > 1 - EPS && g.drop < EPS && g.shown === g.grapheme);
/** The narrowest empty space between two bands, in px. */
const narrowest = (b: Band[]) => Math.min(...b.slice(1).map((x, i) => x.x0 - b[i].x1 - 1));

const textsAt = (doc: ProjectDocument, tMs: number) => doc.items.filter(i => i.type === 'text' && i.display.from <= tMs && tMs < i.display.to);
/** The non-whitespace graphemes of the text items shown at t (ms). */
function graphemesAt(doc: ProjectDocument, tMs: number) {
  return textsAt(doc, tMs)
    .reduce((c, i) => c + graphemes(typeof i.details?.text === 'string' ? i.details.text : '').filter(g => g.trim()).length, 0);
}

// ---- The browser export (the default exporter).
const SWITCHES_PATH = '/src/text/parity-switches.ts', WEIGHT_FACE = /weightFace\s*:\s*(['"])switch\1/g, FONT_CHAIN = /fontChain\s*:\s*(['"])bundled\1/g;
const CORS = { 'access-control-allow-origin': '*' };
/** Evaluated in the export page, which draws the text itself (text/draw.ts with document.fonts; no worker draws text). A face that
 *  fails to load is taken out of the set again (text/fonts.ts chainFont). */
const CJK_LOADED = `[...document.fonts].some(f => f.family.replace(/["']/g, '') === 'Noto Sans SC' && f.status === 'loaded')`;
const GOOGLE_FONTS = /^https:\/\/fonts\.(googleapis|gstatic)\.com\//;
/** exportRanges launches its own persistent context and takes no hook, so its launch is wrapped for this one call (as
 *  t16-ot6-export.ts): the routes go on the context before its first page loads, and `routed` proves the wrap reached it. */
export function browserExporter(o: { port?: number; cjkFont?: string } = {}): G03Exporter {
  return async (doc, media, ranges, out) => {
    const bytes = o.cjkFont ? readFileSync(o.cjkFont) : undefined;
    const { chromium } = await import('@playwright/test'), launch = chromium.launchPersistentContext;
    const switches: ParitySwitchProof = { served: 0, replaced: [], bundled: [] }, fonts: CjkFontProof = { cjk: 0, loaded: false };
    let routed = false as boolean, runs: RangeRun[];
    chromium.launchPersistentContext = async (...args: Parameters<typeof launch>) => {
      const c = await launch.call(chromium, ...args);
      try {
        await c.route(GOOGLE_FONTS, r => r.fulfill({ status: 404 }));
        await c.route(url => url.pathname === SWITCHES_PATH, async route => {
          const response = await route.fetch(), body = await response.text(), n = body.match(WEIGHT_FACE)?.length ?? 0;
          switches.served++; switches.replaced.push(n); switches.bundled.push(body.match(FONT_CHAIN)?.length ?? 0);
          await route.fulfill({ response, body: n === 1 ? body.replace(WEIGHT_FACE, 'weightFace: $1keep$1') : body });
        });
        if (bytes) {
          // T05's routes (tests/ui/t05-text.spec.ts l.308-309), with t16-store-fonts.ts's CORS header for a font fetched off the page.
          // Registered after the Google Fonts catch-all, so they win: Playwright tries the last registered matching route first.
          await c.route(/fonts\.googleapis\.com\/css2\?family=Noto\+Sans\+SC/, r => r.fulfill({ contentType: 'text/css', headers: CORS, body: `@font-face{font-family:'Noto Sans SC';font-weight:100 900;src:url(https://fonts.gstatic.com/cjk-fixture) format('truetype');}` }));
          await c.route(/fonts\.gstatic\.com\/cjk-fixture/, r => { fonts.cjk++; return r.fulfill({ contentType: 'font/ttf', headers: CORS, body: bytes }); });
          const close = c.close.bind(c);
          c.close = async (...a: Parameters<typeof close>) => { fonts.loaded = await c.pages()[0]?.evaluate(CJK_LOADED).catch(() => false) === true; await close(...a); };
        }
      } catch (e) { await c.close().catch(() => {}); throw e; } // exportRanges never sees this browser, so it cannot close it
      routed = true;
      return c;
    };
    try { runs = await exportRanges(doc, media, ranges, out, { port: o.port, title: 'G-03 export', persistent: true, span: frameSpan }); }
    finally { chromium.launchPersistentContext = launch; }
    if (!routed) throw Error('The parity-switches route was not installed on the export browser (no persistent context was launched through @playwright/test chromium); nothing was compared');
    return { runs, switches, fonts };
  };
}

// ---- Media: the replay's S4 asset ids g03-S4-<n> (parity/g03.ts s4Assets) become '@S4'.
const FIXTURE_ID = /^g03-(S4)-\d+$/;
function withPlaceholders(doc: ProjectDocument): { doc: ProjectDocument; used: string[] } {
  const out = structuredClone(doc), used = new Set<string>();
  for (const i of out.items) {
    const id = i.metadata?.assetId;
    if (id === undefined) continue;
    const m = FIXTURE_ID.exec(String(id));
    if (!m) throw Error(`Item ${i.id} shows asset ${id}; the G-03 export runs S4 only`);
    used.add(m[1]); i.metadata = { ...i.metadata, assetId: `@${m[1]}` };
  }
  return { doc: out, used: [...used].sort() };
}

/** The stored export frames per script (tickets T27 l.549, l.550) and per slot (l.507), so that a frame too many in one slot does not stand in
 *  for a missing one in another. Inside one slot it still would: the frame indices are in the stored plan.json, which this tool does not open.
 *  `expected` replaces them for a synthetic folder, and the report says so. */
type Expected = Record<Script, number> & { slots: Record<number, number> };
const FRAMES: Expected = { latin: 420, emoji: 400, cjk: 400, slots: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [i + 1, 20])) };
export type G03CompareOptions = { frameName: string; media?: { S4?: string }; store?: string; port?: number; maxDecodeFrames?: number; exporter?: G03Exporter; expected?: Expected };
export function compareExport(referenceDir: string, o: G03CompareOptions): G03Export {
  return async (doc, at, out, boxes) => {
    const fps = fpsOf(doc), plan = exportPlan(doc), store = o.store ?? process.env.CUTFRAME_FIXTURES;
    const summary: { [key: string]: any } = { at, fps, alphaThreshold: ALPHA_THRESHOLD, tolerances: TOLERANCES, ssimThreshold: MIN_SSIM, frameName: o.frameName,
      parity: { weightFace: 'keep', fontChain: 'bundled' } };
    const base = await realpath(referenceDir), folder = await realpath(path.join(base, 'frames', 'export')).catch(() => undefined);
    if (!folder) return { diffs: [], summary, uncompared: `No frames/export/ folder in ${referenceDir}: the stored export frames are missing, so the export is not compared` };
    if (!inside(base, folder)) throw Error('frames/export/ escapes the reference directory');
    // A full export drops a leading gap (§53.8.2), so a stored frame index and a timeline frame could differ: refused, not guessed.
    if (plan.shiftMs > 0) throw Error(`The exported state starts with a ${plan.shiftMs} ms gap, which Cutframe's full export drops (§53.8.2); stored frame indices cannot be placed on the timeline`);
    const stored = storedFrames((await readdir(folder)).filter(n => n.toLowerCase().endsWith('.png')), o.frameName);
    const count = (s: Script) => stored.filter(x => x.script === s).length, expected = o.expected ?? FRAMES;
    summary.frames = { latin: count('latin'), emoji: count('emoji'), cjk: count('cjk') };
    summary.expected = { ...expected, from: o.expected ? 'the expected option' : 'tickets T27' };
    const fontsDir = store ? path.join(store, 'fonts') : undefined, cjkName = fontsDir && existsSync(fontsDir) ? readdirSync(fontsDir).find(f => CJK_FONT.test(f)) : undefined;
    if (cjkName) summary.cjkFont = { file: cjkName, sha256: await sha256(path.join(fontsDir!, cjkName)) };
    const skipCjk = !cjkName && summary.frames.cjk > 0, diffs: G03FrameDiff[] = [], open: string[] = [];
    const short = (['latin', 'emoji', 'cjk'] as const).filter(s => count(s) < expected[s]).map(s => `${s} ${count(s)} of ${expected[s]}`);
    for (const [slot, n] of Object.entries(expected.slots)) {
      const there = stored.filter(x => x.slot === Number(slot)), got = new Set(there.map(x => x.frame)).size;
      if (got < n) short.push(`slot ${slot}${there.length ? ` (${there[0].script})` : ''} ${got} of ${n}`);
    }
    if (short.length) open.push(`Stored frames are missing from frames/export/ (there: ${short.join(', ')}), so the export cannot pass`);
    if (skipCjk) { summary.skipped = { cjk: { frames: summary.frames.cjk, notice: CJK_SKIP } }; open.push(CJK_SKIP); }
    const wanted = stored.filter(s => !(skipCjk && s.script === 'cjk'));
    const diff = (s: Stored, check: string, expected: Json, actual: Json, grapheme?: number, note?: string) => diffs.push({ part: 'frame', path: `frames/export/${s.file}${grapheme === undefined ? '' : `.g${grapheme}`}.${check}`,
      slot: s.slot, frame: s.frame, ...(grapheme === undefined ? {} : { grapheme }), check, expected, actual, ...(note ? { note } : {}) });
    const lastFrame = new Map(stored.map(s => [s.slot, s.frame])); // `stored` is sorted by frame, so the largest one stays
    const past = wanted.filter(s => s.frame >= plan.count), inPlan = wanted.filter(s => s.frame < plan.count);
    for (const s of past) diff(s, 'range', `frame ${s.frame}`, null, undefined, `past the end of Cutframe's export (${plan.count} frames)`);

    const placed = withPlaceholders(doc), files: Record<string, string> = {}, mediaRows: Json[] = [];
    const extra = Object.keys(o.media ?? {}).filter(k => !placed.used.includes(k));
    if (extra.length) throw Error(`--media ${extra.join(', ')}: the exported state has no clip of ${extra.join(' or ')}`);
    for (const name of placed.used) {
      const given = o.media?.[name as 'S4'];
      if (given !== undefined) { const f = path.resolve(given); files[name] = f; mediaRows.push({ name, file: f, bytes: (await stat(f)).size, sha256: await sha256(f), check: 'recorded, not checked (--media)' }); continue; }
      const s = await storeFile(S4_FILE, store); // throws without CUTFRAME_FIXTURES
      files[name] = s.file; mediaRows.push({ name, ...s, check: 'fixture manifest (size and SHA-256)' });
    }
    summary.media = mediaRows;
    const exporter = o.exporter ?? browserExporter({ port: o.port, cjkFont: cjkName ? path.join(fontsDir!, cjkName) : undefined });
    const ranges = clusters(inPlan.map(s => s.frame)), { runs, switches, fonts } = ranges.length ? await exporter(placed.doc, files, ranges, out) : { runs: [] as RangeRun[], switches: { served: 0, replaced: [], bundled: [] }, fonts: { cjk: 0, loaded: false } };
    summary.parity = { ...summary.parity, ...switches };
    summary.fontsServed = fonts;
    summary.ranges = runs.map(r => ({ range: r.range, file: r.file ?? null, error: r.error ?? null }));
    if (ranges.length && !(switches.served >= 1 && [switches.replaced, switches.bundled].every(c => c.length === switches.served && c.every(n => n === 1))))
      return { diffs: [], summary, uncompared: [...open, `The parity-switches route proof failed (served ${switches.served}, replacements per body [${switches.replaced.join(', ')}], fontChain 'bundled' per body [${switches.bundled.join(', ')}]; want at least one serve and exactly one weightFace replacement and one fontChain 'bundled' in each): the page may not have run under weightFace 'keep' and fontChain 'bundled', so no frame is compared`].join(' | ') };
    const unserved = !skipCjk && inPlan.some(s => s.script === 'cjk') && !(fonts.cjk > 0 && fonts.loaded);
    if (unserved) { summary.skipped = { cjk: { frames: summary.frames.cjk, notice: CJK_UNSERVED } }; open.push(CJK_UNSERVED); }

    const { width: W, height: H } = doc.size ?? { width: 1080, height: 1920 }, rows: { [key: string]: Json }[] = [];
    type Side = { bands: Band[]; light: Light[]; ok: boolean };
    type Shot = { s: Stored; theirs: Side; ours: Side };
    const motion: Shot[] = [], latinSsim: number[] = [];
    for (const run of runs) {
      const [a, b] = run.range, inRange = inPlan.filter(s => s.frame >= a && s.frame <= b), want = inRange.filter(s => !(unserved && s.script === 'cjk'));
      if (run.error !== undefined || !run.file) { for (const s of inRange) diff(s, 'export', 'an exported frame', run.error ?? null, undefined, `the export of frames ${a}-${b} failed`); continue; }
      if (run.frames !== b - a + 1) throw Error(`The export of frames ${a}-${b} has ${run.frames} frames`);
      if (!want.length) continue;
      let exported = new Map<number, Uint8Array>(); const cap = o.maxDecodeFrames ?? decodeCap(W, H);
      for (const [j, s] of want.entries()) {
        if (j % cap === 0) exported = decodeFrames(run.file, want.slice(j, j + cap).map(x => x.frame - a), W, H);
        const png = path.join(folder, s.file), size = videoSize(png), n = graphemesAt(doc, s.frame * 1000 / fps);
        const row: { [key: string]: Json } = { file: s.file, frame: s.frame, slot: s.slot, k: s.k, script: s.script, graphemes: n };
        rows.push(row);
        if (size.width !== W || size.height !== H) { diff(s, 'dimensions', [W, H], [size.width, size.height]); continue; }
        const theirsPx = decodeFrames(png, [0], W, H).get(0)!, oursPx = exported.get(s.frame - a)!;
        const tb = bands(theirsPx, W, H), ob = bands(oursPx, W, H);
        row.bands = [tb.length, ob.length];
        const side = (x: Band[], px: Uint8Array): Side => ({ bands: x, light: x.map(b => light(px, W, b)), ok: x.length === n && n > 0 });
        if (s.script !== 'latin') motion.push({ s, theirs: side(tb, theirsPx), ours: side(ob, oursPx) });
        if (tb.length !== ob.length) { if (s.script === 'latin') diff(s, 'count', tb.length, ob.length, undefined, `ink bands (max(R, G, B) >= ${INK}) of the stored and the exported frame; ${n} grapheme(s) shown`); }
        else if (tb.length && tb.length !== n) { row.perGrapheme = 'uncompared'; open.push(`frames/export/${s.file}: ${tb.length} ink band(s) for ${n} grapheme(s), so its per-grapheme checks are not compared`); }
        else if (!tb.length && n && lastFrame.get(s.slot) === s.frame) { row.perGrapheme = 'uncompared'; open.push(`frames/export/${s.file}: nothing is drawn on either side in the slot's last stored frame, where ${n} grapheme(s) must show`); }
        if (s.script === 'latin') {
          if (tb.length === ob.length && tb.length === n) tb.forEach((t, i) => {
            const u = ob[i], g = i + 1, tw = t.x1 - t.x0 + 1, th = t.y1 - t.y0 + 1, uw = u.x1 - u.x0 + 1, uh = u.y1 - u.y0 + 1;
            if (Math.abs(u.x0 - t.x0) > TOLERANCES.positionPx || Math.abs(u.y0 - t.y0) > TOLERANCES.positionPx) diff(s, 'position', [t.x0, t.y0], [u.x0, u.y0], g);
            if (Math.abs(uw - tw) / tw > TOLERANCES.size || Math.abs(uh - th) / th > TOLERANCES.size) diff(s, 'size', [tw, th], [uw, uh], g);
            if (Math.abs(u.alpha - t.alpha) > TOLERANCES.alpha) diff(s, 'alpha', round(t.alpha), round(u.alpha), g);
          });
          const f = (px: Uint8Array) => ({ width: W, height: H, rgba: Float32Array.from(px, v => v / 255) });
          const ssim = compareFrames(f(oursPx), f(theirsPx)).ssim;
          row.ssim = ssim; latinSsim.push(ssim);
          if (ssim < MIN_SSIM) diff(s, 'ssim', `>= ${MIN_SSIM}`, ssim, undefined, 'A15');
        }
      }
    }
    // Emoji and CJK: each side against its own settled graphemes, moved as the preset says.
    const timeOf = (s: Stored) => s.frame * 1000 / fps;
    /** What a frame is measured against (the text's state then, and both boxes), or why it cannot be. */
    const basis = (s: Stored, last: Shot): { state: Animated; box: { stored: DrawnBox; ours: DrawnBox } } | string => {
      if (!last.theirs.ok || !last.ours.ok) return `the slot's last stored frame ${last.s.file} does not segment into its graphemes`;
      const shown = textsAt(doc, timeOf(s)), item = shown[0], box = shown.length === 1 ? boxes.get(item.id) : undefined;
      if (!box) return 'no transformItem result with a drawnBox is stored for its text';
      // Everything below pairs the last frame's bands with this text's graphemes by index: `ok` counts the text shown there, so it must be this one.
      const end = textsAt(doc, timeOf(last.s));
      if (end.length !== 1 || end[0].id !== item.id) return `the slot's last stored frame ${last.s.file} shows another text`;
      const same = (at: Stored) => { const b = itemBox(doc, item, timeOf(at) - item.display.from), d = box.ours; return !b.rotation && [b.x - d.x, b.y - d.y, Math.abs(b.W * b.sx) - d.width, Math.abs(b.H * b.sy) - d.height].every(v => Math.abs(v) < 0.1); };
      if (!same(s) || !same(last.s)) return 'its text box was turned, moved or resized after the stored drawnBox';
      if (!atRest(animated(item, timeOf(last.s)))) return `the text is not at rest in the slot's last stored frame ${last.s.file}`;
      return { state: animated(item, timeOf(s)), box };
    };
    for (const { s, theirs, ours } of motion) {
      const name = `frames/export/${s.file}`, nt = theirs.bands.length, no = ours.bands.length;
      if (nt === no && !theirs.ok) continue; // nothing drawn on either side, or its open line is there already
      const last = motion.filter(x => x.s.slot === s.slot && x.s.script === s.script).reduce((x, y) => y.s.k > x.s.k ? y : x), b = basis(s, last);
      if (nt !== no) {
        // The font cannot explain it when no grapheme is visible, or when one side is empty and a grapheme is not: this needs only the
        // text's state in this frame. Nor when the text stands upright, shows its settled letters and keeps their gaps at least 2 px wide
        // on both sides, so that no two can touch, and moves none of them out of the frame: then a side with fewer bands than visible
        // graphemes lacks one, and one with more is wrong if no grapheme can fall apart (fully drawn, not enlarged).
        const seen = textsAt(doc, timeOf(s)).flatMap(i => animated(i, timeOf(s)).graphemes).filter(g => g.opacity >= EPS), few = Math.min(nt, no);
        const settled = (least: number) => seen.every(g => g.opacity >= least && g.shown === g.grapheme);
        const inFrame = ({ state }: { state: Animated }, x: Side, d: DrawnBox) => x.bands.every((q, i) => [[q.x0, q.y0], [q.x1 + 1, q.y1 + 1]].every(([x, y]) => { const [u, v] = moved(d, state.ch, state.graphemes[i].drop, { x, y }); return u >= 0 && v >= 0 && u <= W && v <= H; }));
        const sure = !seen.length || few === 0 && seen.some(g => g.opacity >= FAINT)
          || typeof b !== 'string' && upright(b.state) && Math.min(narrowest(last.theirs.bands), narrowest(last.ours.bands)) * b.state.ch.scale >= 2
            && inFrame(b, last.theirs, b.box.stored) && inFrame(b, last.ours, b.box.ours)
            && (few < seen.length ? settled(FAINT) : b.state.ch.scale <= 1 + EPS && settled(1 - EPS));
        if (sure) diff(s, 'count', nt, no, undefined, `ink bands (max(R, G, B) >= ${INK}) of the stored and the exported frame; the font does not explain the difference`);
        else open.push(`${name}: ${nt} ink band(s) stored and ${no} exported, which the fonts may explain${typeof b === 'string' ? ` (${b})` : ''}, so the frame is not compared`);
        continue;
      }
      if (typeof b === 'string') { open.push(`${name}: ${b}, so its offsets and alpha are not compared`); continue; }
      const { state, box } = b, skipped = new Map<string, number[]>(), cut = (x: Band) => x.x0 === 0 || x.y0 === 0 || x.x1 === W - 1 || x.y1 === H - 1;
      state.graphemes.forEach((g, i) => {
        const skip = (why: string) => { skipped.set(why, [...skipped.get(why) ?? [], i + 1]); };
        if (g.shown !== g.grapheme) return skip('a scramble letter, not the settled one: not compared');
        if ([theirs, ours, last.theirs, last.ours].some(x => cut(x.bands[i]))) return skip('at the edge of the frame, perhaps cut: not compared');
        // `path`: how far the preset moves the settled centre. `rest`: what the frame shows beyond that.
        const measure = (now: Side, settled: Side, d: DrawnBox) => {
          const l = now.light[i], p = settled.light[i], [x, y] = moved(d, state.ch, g.drop, p);
          return { path: [x - p.x, y - p.y], rest: [l.x - x, l.y - y], alpha: l.sum / p.sum / state.ch.scale ** 2 };
        };
        const t = measure(theirs, last.theirs, box.stored), u = measure(ours, last.ours, box.ours);
        if (g.opacity < FAINT) skip('too faint for a centre: offset not compared');
        else if (t.rest.some((v, k) => Math.abs(u.rest[k] - v) > TOLERANCES.offsetPx)) diff(s, 'offset', u.path.map((v, k) => round(v + t.rest[k])), u.path.map((v, k) => round(v + u.rest[k])), i + 1, `centre offset from ${last.s.file}; expected: the stored motion in Cutframe's text box`);
        if (Math.abs(u.alpha - t.alpha) > TOLERANCES.alpha) diff(s, 'alpha', round(t.alpha), round(u.alpha), i + 1, `light relative to ${last.s.file}, the preset's scale taken out`);
      });
      for (const [why, which] of skipped) open.push(`${name}: grapheme(s) ${which.join(', ')} ${why}`);
    }
    summary.a15 = { frames: latinSsim.length, excluded: summary.frames.emoji + summary.frames.cjk, minSsim: latinSsim.length ? Math.min(...latinSsim) : null, reason: A15_REASON };
    summary.rows = rows;
    return { diffs, summary, ...(open.length ? { uncompared: open.join(' | ') } : {}) };
  };
}
