// SPDX-License-Identifier: AGPL-3.0-only
// T16 W14 (plan row A16, notes ledger R37): the findings part 5 §53.7.6 checks on export frames. Oracle = the formula oracle
// parity/oracle/layout.ts (the §53.7 box maths); the frame is the exported MP4 decoded back by ffmpeg (t16a-support decodeRgba).
// No glyph rasteriser is needed: every line is a run of no-break spaces (U+00A0: no ink, no wrap point, not split by the layout's
// single-space word rule) carrying `textDecoration` 'overline' (and 'underline'), so the only pixels drawn are the decoration
// rectangles drawText / drawCaption fill at line top + 0 (overline) and + 0.92·F (underline), max(1, F / 16) px high, across the
// line's width centred on the anchor. A band's centre is the luma-weighted centroid of its rows, so its top = centre − height / 2;
// the pitch is the distance between successive bands. Gates: ±1 px on a top or an anchor (one AA edge plus the YUV420 encode),
// ±0.5 px on a distance between two bands of the same height, ±0.25 px on a pitch fitted over 10 lines.
//   (1) F 100, lineHeight normal, box 300 × 150, centre: pitch 140, first top 20, anchor 150; "A↵B": line 2 at 160, below the box, drawn.
//   (2) borderWidth 1 → pitch 120, top 10.        (3) lineHeight 1.2 → pitch 120, top 10.     (4) lineHeight "36px" → pitch 36, top −32.
//   (5) lineHeight "150%" at F 50 → pitch 150, top 50.                (6) shadow {black, 0, 10, blur 20} → pitch 160.
//   (7) fontSize "48.5px" → 48 and missing → 48 (pitch 67.2 fitted over 11 lines; 48.5 would give 67.9); "2em" → 2 (lineHeight
//       "100px": first top (100 − F) / 2 = 49; 32 px would give 34).
//   (8) underline at F 64: from line top + 58.88, 4 px high.        (9) caption lineHeight "normal" → 1.2·F; 36 → 36·F.
//   (10) stroke borderWidth 4 on white text: ≈ 4 px of outline outside the glyph edge (export; the DOM preview's 2 px is T05's).
//   (11) an empty text item with a red background → nothing drawn (and the same item with text draws the red box).
// Roboto-Bold is bundled. Google Fonts requests never reach the network: parity/t16-store-fonts.ts serves Open Sans 400 / 700 from
// the fixture store and answers every other one 404 (lane A ruling 24 Nov 01:56); the spec is skipped when the store's Open Sans is
// absent. Static 0.2 s documents; frame 0 is read.
import { test, expect, type Page } from '@playwright/test';
import { ffmpegAvailable, STORE } from '../media-fixtures';
import { routeStoreFonts, storeFonts } from '../../parity/t16-store-fonts';
import { skipTour } from './t02-support';
import { completed, decodeRgba, runExport, setup } from './t16a-support';
import { captionFirstTop, captionLinePitch, decorationRect, fontSizePx, strokeOutsidePx, textAnchorX, textLinePitch, textLineTop, type TextStyle } from '../../parity/oracle/layout';

test.skip(!ffmpegAvailable(), 'ffmpeg decodes the exported file');
const FONTS = storeFonts(STORE);
test.skip(FONTS.missing.length > 0, `Open Sans is served from the fixture store, never the network, and is missing: ${FONTS.missing.join(', ')}`);
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => {
  await skipTour(page);
  await routeStoreFonts(page, FONTS.files);
});

const W = 480, H = 960, SIZE = { width: W, height: H };
const BOX = { x: 90, y: 120 };
const p = (v: unknown) => ({ defaultValue: v, keyframes: [] });
const track = (id: string, name: string, kind: string) => ({ id, name, kind, muted: false, solo: false, locked: false, hidden: false, volume: 1 });
const NBSP = ' ';
/** One line of no-break spaces about 150 px wide at size F (Roboto's space advance ≈ 0.25 em), well inside every box width. */
const spaces = (F: number) => NBSP.repeat(Math.max(1, Math.round(600 / F)));
const lines = (F: number, n: number) => Array.from({ length: n }, () => spaces(F)).join('\n');

function doc(item: Record<string, unknown>, kind: 'overlay' | 'caption' = 'overlay') {
  const tracks = [track('o1', 'O1', kind)];
  return {
    schemaVersion: 4, rev: 0, groups: {}, duration: 200, fps: 30, size: SIZE, background: { type: 'color', value: 'transparent' }, transitions: [], markers: [],
    tracks, layerOrder: tracks.map(t => ({ type: 'track', id: t.id })), items: [item],
  };
}
/** A text item `txt` with box 300 × 150 at BOX, centre aligned, white, overline; `props` override (undefined deletes a property). */
function textDoc(text: string, props: Record<string, unknown> = {}, box = { width: 300, height: 150 }) {
  const properties: Record<string, unknown> = {
    opacity: p(1), scale: p(1), rotation: p(0), fontSize: p(100), fontWeight: p(700), color: p('#ffffff'), backgroundColor: p('transparent'),
    textAlign: p('center'), wordWrap: p('break-word'), borderWidth: p(0), borderColor: p('#000000'), textDecoration: p('overline'),
    positionX: p(BOX.x), positionY: p(BOX.y), width: p(box.width), height: p(box.height),
  };
  for (const [k, v] of Object.entries(props)) if (v === undefined) delete properties[k]; else properties[k] = p(v);
  return doc({
    id: 'txt', type: 'text', trackId: 'o1', display: { from: 0, to: 200 }, trim: { from: 0, to: 200 }, playbackRate: 1, masks: [], effects: [],
    details: { text, fontFamily: 'Roboto-Bold', fontFamilyDisplay: 'Roboto' }, properties,
  });
}
/** A caption `cap` of two words (each one no-break-space run, wider than half the break budget W − 0.8·F, so one word per line),
 *  box `box` at BOX, overline (captions render decorations: CAPTION_PARITY.decorations 'render'). */
function captionDoc(F: number, lineHeight: unknown, box: { width: number; height: number }, at = BOX) {
  const word = NBSP.repeat(Math.ceil(0.6 * (box.width - 0.8 * F) / (0.25 * F)));
  const words = [word, word].map(text => ({ text, startMs: 0, endMs: 200, sourceStartMs: 0, sourceEndMs: 200 }));
  return doc({
    id: 'cap', type: 'caption', trackId: 'o1', display: { from: 0, to: 200 }, trim: { from: 0, to: 200 }, playbackRate: 1, masks: [], effects: [],
    metadata: { captionMode: 'detached' },
    details: { text: words.map(w => w.text).join(' '), words, fontFamily: 'Roboto-Bold', fontFamilyDisplay: 'Roboto', renderMode: 'default', renderConfig: {} },
    properties: { fontSize: p(F), fontWeight: p('700'), color: p('#FFFFFF'), backgroundColor: p('transparent'), borderWidth: p(0), textAlign: p('center'),
      opacity: p(1), scale: p(1), rotation: p(0), positionX: p(at.x), positionY: p(at.y), width: p(box.width), height: p(box.height),
      lineHeight: p(lineHeight), textDecoration: p('overline') },
  }, 'caption');
}

/** Exports `d` (Original = the doc size) and returns frame 0 as RGBA. */
async function frameOf(page: Page, d: unknown): Promise<Uint8Array> {
  const { id } = await setup(page, d, {}, 'T16 text export');
  const run = await runExport(page, id, {}, undefined, true);
  completed(run);
  return new Uint8Array(decodeRgba(run.file!, W, H)[0]);
}

const luma = (d: Uint8Array, x: number, y: number) => { const i = (y * W + x) * 4; return 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]; };
type Band = { centre: number; x: number; mass: number; rows: [number, number] };
/** Horizontal bands of lit rows (row mass = Σ luma / 255 over the row > 8 white-pixel equivalents), top to bottom. Each band's
 *  centre is the luma-weighted centroid of its rows (pixel row y spans [y, y + 1)), x its luma-weighted column centroid, mass its
 *  total coverage in px² (≈ width × height for a filled rectangle). */
function bands(d: Uint8Array): Band[] {
  const rowMass = Array.from({ length: H }, (_, y) => { let m = 0; for (let x = 0; x < W; x++) m += luma(d, x, y) / 255; return m; });
  const out: Band[] = [];
  for (let y = 0; y < H; y++) {
    if (rowMass[y] <= 8) continue;
    const a = y; while (y + 1 < H && rowMass[y + 1] > 8) y++;
    let mass = 0, my = 0, mx = 0;
    for (let r = a; r <= y; r++) for (let x = 0; x < W; x++) { const w = luma(d, x, r) / 255; mass += w; my += w * (r + 0.5); mx += w * (x + 0.5); }
    out.push({ centre: my / mass, x: mx / mass, mass, rows: [a, y] });
  }
  return out;
}
const note = (type: string, description: string) => { test.info().annotations.push({ type, description }); console.log(`[${type}] ${description}`); };
/** The em-box tops (canvas px) of the measured bands, given the decoration height h. */
const tops = (b: Band[], h: number) => b.map(x => x.centre - h / 2);

/** Asserts n overline bands whose tops are BOX.y + textLineTop(style, k) ± 1 and whose pitch is textLinePitch(style). */
function expectLines(label: string, frame: Uint8Array, style: TextStyle, n: number, pitchTol = 0.5) {
  const found = bands(frame), h = decorationRect({ ...style, textDecoration: 'overline' }, 0)!.height, t = tops(found, h);
  const want = Array.from({ length: n }, (_, k) => BOX.y + textLineTop(style, k)), pitch = textLinePitch(style);
  note(label, `tops ${t.map(v => v.toFixed(2)).join(', ')} (want ${want.map(v => v.toFixed(2)).join(', ')}); pitch want ${pitch}`);
  expect(found.length, `${label}: ${n} decoration bands`).toBe(n);
  t.forEach((v, k) => expect(Math.abs(v - want[k]), `${label}: line ${k} top ${v} vs ${want[k]}`).toBeLessThanOrEqual(1));
  if (n > 1) { const fitted = (t[n - 1] - t[0]) / (n - 1); expect(Math.abs(fitted - pitch), `${label}: pitch ${fitted} vs ${pitch}`).toBeLessThanOrEqual(pitchTol); }
  return found;
}

test.describe('T16 §53.7.6 on export frames (formula oracle parity/oracle/layout.ts)', () => {
  test('(1) F 100 normal, box 300 x 150, centre: pitch 140, first top 20, anchor 150', async ({ page }) => {
    const style: TextStyle = { fontSize: 100, lineHeight: 'normal', textAlign: 'center' };
    expect([textLinePitch(style), textLineTop(style, 0), textAnchorX(style, 300)]).toEqual([140, 20, 150]); // the §53.7.6 numbers, through the oracle
    const found = expectLines('(1)', await frameOf(page, textDoc(lines(100, 2))), style, 2);
    for (const b of found) expect(Math.abs(b.x - (BOX.x + textAnchorX(style, 300))), `anchor x ${b.x}`).toBeLessThanOrEqual(1);
  });

  test('(1) "A↵B": the second line\'s em-box top is at 160, below the 150 px box, and it is still drawn', async ({ page }) => {
    const style: TextStyle = { fontSize: 100, lineHeight: 'normal' }, top2 = BOX.y + textLineTop(style, 1), h = decorationRect({ ...style, textDecoration: 'overline' }, 0)!.height;
    expect(textLineTop(style, 1)).toBe(160);
    const frame = await frameOf(page, textDoc('A\nB'));
    // The overline of line 2: a lit run of ≥ 40 px (wider than any glyph stroke of "B") on a row of [top2, top2 + h].
    let run = 0;
    for (let y = Math.floor(top2); y <= Math.ceil(top2 + h); y++) { let r = 0; for (let x = 0; x < W; x++) { r = luma(frame, x, y) > 128 ? r + 1 : 0; run = Math.max(run, r); } }
    expect(run, 'the line-2 overline band is drawn').toBeGreaterThanOrEqual(40);
    // The "B" glyph: lit pixels below the box bottom and below the band (nothing is clipped to the box).
    let ink = 0;
    for (let y = Math.ceil(top2 + h) + 4; y < Math.min(H, top2 + 100); y++) for (let x = BOX.x; x < BOX.x + 300; x++) if (luma(frame, x, y) > 128) ink++;
    expect(ink, 'glyph pixels of line 2 below the box').toBeGreaterThan(200);
  });

  test('(2) borderWidth 1: pitch ceil(max(120, 102)) = 120, first top 10', async ({ page }) => {
    const style: TextStyle = { fontSize: 100, lineHeight: 'normal', borderWidth: 1 };
    expect([textLinePitch(style), textLineTop(style, 0)]).toEqual([120, 10]);
    expectLines('(2)', await frameOf(page, textDoc(lines(100, 2), { borderWidth: 1 })), style, 2);
  });

  test('(3) lineHeight 1.2: pitch 120, first top 10', async ({ page }) => {
    const style: TextStyle = { fontSize: 100, lineHeight: 1.2 };
    expect([textLinePitch(style), textLineTop(style, 0)]).toEqual([120, 10]);
    expectLines('(3)', await frameOf(page, textDoc(lines(100, 2), { lineHeight: 1.2 })), style, 2);
  });

  test('(4) lineHeight "36px": pitch 36, first top −32 (above the box, drawn)', async ({ page }) => {
    const style: TextStyle = { fontSize: 100, lineHeight: '36px' };
    expect([textLinePitch(style), textLineTop(style, 0)]).toEqual([36, -32]);
    expectLines('(4)', await frameOf(page, textDoc(lines(100, 3), { lineHeight: '36px' })), style, 3);
  });

  test('(5) lineHeight "150%" at F 50, no stroke: pitch 150, first top 50 (quirk)', async ({ page }) => {
    const style: TextStyle = { fontSize: 50, lineHeight: '150%' };
    expect([textLinePitch(style), textLineTop(style, 0)]).toEqual([150, 50]);
    expectLines('(5)', await frameOf(page, textDoc(lines(50, 2), { fontSize: 50, lineHeight: '150%' })), style, 2);
  });

  test('(6) shadow {black, x 0, y 10, blur 20}, F 100 normal: pads 20 / 40, pitch ceil(max(120, 160)) = 160', async ({ page }) => {
    const shadow = { color: '#000000', x: 0, y: 10, blur: 20 }, style: TextStyle = { fontSize: 100, lineHeight: 'normal', boxShadow: shadow };
    expect(textLinePitch(style)).toBe(160);
    expectLines('(6)', await frameOf(page, textDoc(lines(100, 2), { boxShadow: shadow })), style, 2);
  });

  test('(7) fontSize "48.5px" → 48 and missing → 48: pitch 67.2 over 11 lines (48.5 would give 67.9)', async ({ page }) => {
    for (const [label, size] of [['"48.5px"', '48.5px'], ['missing', undefined]] as const) {
      const style: TextStyle = { fontSize: size, lineHeight: 'normal' };
      expect(fontSizePx(size)).toBe(48); expect(textLinePitch(style)).toBeCloseTo(67.2, 9);
      expectLines(`(7) ${label}`, await frameOf(page, textDoc(lines(48, 11), { fontSize: size }, { width: 300, height: 150 })), style, 11, 0.25);
    }
  });

  test('(7) fontSize "2em" → 2 px: with lineHeight "100px" the first top is (100 − 2) / 2 = 49', async ({ page }) => {
    const style: TextStyle = { fontSize: '2em', lineHeight: '100px' };
    expect([fontSizePx('2em'), textLineTop(style, 0)]).toEqual([2, 49]);
    expectLines('(7) "2em"', await frameOf(page, textDoc(spaces(2), { fontSize: '2em', lineHeight: '100px' })), style, 1);
  });

  test('(8) underline at F 64: a rectangle from line top + 58.88, 4 px high', async ({ page }) => {
    const style: TextStyle = { fontSize: 64, lineHeight: 'normal' }, top = textLineTop(style, 0);
    const over = decorationRect({ ...style, textDecoration: 'overline' }, top)!, under = decorationRect({ ...style, textDecoration: 'underline' }, top)!;
    expect([under.y - top, under.height]).toEqual([0.92 * 64, 4]);
    const found = bands(await frameOf(page, textDoc(spaces(64), { fontSize: 64, textDecoration: 'overline underline' })));
    note('(8)', `bands ${found.map(b => `${b.centre.toFixed(2)} (mass ${b.mass.toFixed(0)})`).join(', ')}; line top ${BOX.y + top}`);
    expect(found.length, 'overline and underline bands').toBe(2);
    const [o, u] = found;
    expect(Math.abs(o.centre - over.height / 2 - (BOX.y + top)), `line top ${o.centre - over.height / 2}`).toBeLessThanOrEqual(1);
    expect(Math.abs(u.centre - o.centre - (under.y - over.y)), `underline offset ${u.centre - o.centre}`).toBeLessThanOrEqual(0.5);
    // Height = coverage ÷ width, the width taken from the overline band of the same line (same rectangle width, height 4).
    expect(Math.abs(u.mass / (o.mass / over.height) - under.height), `underline height ${u.mass / (o.mass / over.height)}`).toBeLessThanOrEqual(0.75);
  });

  test('(9) caption lineHeight "normal" → pitch 1.2·F (F 50: 60)', async ({ page }) => {
    const style: TextStyle = { fontSize: 50, lineHeight: 'normal' }, box = { width: 400, height: 200 }, pitch = captionLinePitch(style);
    expect(pitch).toBe(60);
    const found = bands(await frameOf(page, captionDoc(50, 'normal', box))), h = decorationRect({ ...style, textDecoration: 'overline' }, 0)!.height, t = tops(found, h);
    note('(9) normal', `tops ${t.map(v => v.toFixed(2)).join(', ')}; first top want ${BOX.y + captionFirstTop(style, box.height, 2)}`);
    expect(found.length, 'two caption lines').toBe(2);
    expect(Math.abs(t[0] - (BOX.y + captionFirstTop(style, box.height, 2))), `first top ${t[0]}`).toBeLessThanOrEqual(1);
    expect(Math.abs(t[1] - t[0] - pitch), `pitch ${t[1] - t[0]}`).toBeLessThanOrEqual(0.5);
  });

  test('(9) caption lineHeight 36 → pitch 36·F (quirk; F 10: 360)', async ({ page }) => {
    const style: TextStyle = { fontSize: 10, lineHeight: 36 }, box = { width: 400, height: 200 }, at = { x: BOX.x, y: 400 }, pitch = captionLinePitch(style);
    expect(pitch).toBe(360);
    const found = bands(await frameOf(page, captionDoc(10, 36, box, at))), h = decorationRect({ ...style, textDecoration: 'overline' }, 0)!.height, t = tops(found, h);
    note('(9) 36', `tops ${t.map(v => v.toFixed(2)).join(', ')}; first top want ${at.y + captionFirstTop(style, box.height, 2)}`);
    expect(found.length, 'two caption lines').toBe(2);
    expect(Math.abs(t[0] - (at.y + captionFirstTop(style, box.height, 2))), `first top ${t[0]}`).toBeLessThanOrEqual(1);
    expect(Math.abs(t[1] - t[0] - pitch), `pitch ${t[1] - t[0]}`).toBeLessThanOrEqual(0.5);
  });

  test('(10) stroke borderWidth 4 on white text: about 4 px of outline outside the glyph edge', async ({ page }) => {
    // White "I" (Roboto's I is one vertical stem), black stroke, on a mid-grey box fill: neutral colours, so the YUV420 chroma
    // subsampling does not enter; the ring is measured on luma. Edges are the sub-pixel crossings of half-way levels: grey → black at
    // grey / 2 (the stroke's outer edge), black → white at white / 2 (the glyph edge, where the fill covers the stroke).
    const want = strokeOutsidePx(4, 'export');
    const frame = await frameOf(page, textDoc('I', { fontSize: 200, borderWidth: 4, borderColor: '#000000', backgroundColor: '#808080', textDecoration: undefined }, { width: 300, height: 300 }));
    const grey = luma(frame, BOX.x + 4, BOX.y + 4);
    const whiteRows: number[] = [];
    for (let y = BOX.y; y < BOX.y + 300; y++) { let n = 0; for (let x = BOX.x; x < BOX.x + 300; x++) if (luma(frame, x, y) > 200) n++; if (n > 0) whiteRows.push(y); }
    expect(whiteRows.length, 'rows of the white stem').toBeGreaterThan(60);
    const rows = whiteRows.slice(Math.floor(whiteRows.length / 4), Math.ceil(whiteRows.length * 3 / 4));
    /** x where luma crosses `level` between x and x + 1 (linear), scanning from x0 in direction dir. */
    const cross = (y: number, x0: number, dir: 1 | -1, level: number, below: boolean) => {
      for (let x = x0; x > BOX.x && x < BOX.x + 299; x += dir) {
        const a = luma(frame, x, y), b = luma(frame, x + dir, y);
        if (below ? a >= level && b < level : a < level && b >= level) return x + 0.5 + dir * (a - level) / (a - b);
      }
      return NaN;
    };
    const widths: number[] = [];
    for (const y of rows) {
      let l = BOX.x; while (luma(frame, l, y) <= 200) l++;
      let r = BOX.x + 299; while (luma(frame, r, y) <= 200) r--;
      const white = luma(frame, Math.round((l + r) / 2), y);
      for (const [edge, dir] of [[l, -1], [r, 1]] as const) {
        const glyph = cross(y, edge, dir, white / 2, true), outer = cross(y, Math.round(glyph) + dir, dir, grey / 2, false);
        widths.push(Math.abs(outer - glyph));
      }
    }
    const mean = widths.reduce((a, b) => a + b, 0) / widths.length;
    note('(10)', `ring ${mean.toFixed(2)} px over ${widths.length} edge samples (grey ${grey.toFixed(1)}); want ${want}`);
    expect(widths.every(Number.isFinite), 'every edge sample found both crossings').toBe(true);
    expect(Math.abs(mean - want), `ring width ${mean}`).toBeLessThanOrEqual(1);
  });

  test('(11) an empty text item with a red background draws nothing; with text the red box shows', async ({ page }) => {
    const empty = await frameOf(page, textDoc('', { backgroundColor: '#ff0000' }));
    let peak = 0; for (let i = 0; i < empty.length; i += 4) peak = Math.max(peak, empty[i], empty[i + 1], empty[i + 2]);
    expect(peak, 'the empty item\'s frame is black').toBeLessThanOrEqual(16);
    const control = await frameOf(page, textDoc(NBSP, { backgroundColor: '#ff0000', textDecoration: undefined }));
    const c = ((BOX.y + 75) * W + BOX.x + 150) * 4;
    expect([control[c] > 180, control[c + 1] < 80, control[c + 2] < 80], `box centre ${control.slice(c, c + 3).join(',')}`).toEqual([true, true, true]);
  });
});
