// SPDX-License-Identifier: AGPL-3.0-only
// T43: the skip guard for H.264 exports (export/skip-guard.ts). Oracle: the written rule of the T43 design and brief (23 Dec
// 2026); every expected value is worked out by hand from it. The wiring in runExport needs the browser's encoder, so it is
// checked in two parts: the codec choice (negotiateOutput + skipGuardFor) and the place of the one call in pipeline.ts.
// Every guard in the unit cases and in the random frames also runs against the same rule written byte by byte, below: the function
// of e38ed874 plus the two rules of the second repair (Author, item 174), RENEW and DARK, and the one of the third (28 Dec 2026), nearly black.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { skipGuardFor, type SkipGuard } from '../apps/web/src/export/skip-guard';
import { negotiateOutput, type PacketCodec } from '../apps/web/src/export/webm';

// --- the rule, written byte by byte ---
const COLOUR_MOVED = 8, NEARLY_STILL = 256, RENEW = 1024;
const NUDGE = 4, BRIGHT = 231, DARK = 20;
const BLOCK = 16;
function plainSkipGuardFor(packet: PacketCodec, width: number, height: number): SkipGuard | null {
  if (packet !== 'avc') return null;
  const ySize = width * height, cw = width >> 1, ch = height >> 1, cSize = cw * ch;
  const cols = Math.ceil(width / BLOCK), rows = Math.ceil(height / BLOCK);
  // refC: Cb then Cr of each block's last sure coding. prev: the last frame before its nudge. nudged: the blocks nudged in it.
  const refC = new Uint8Array(cSize * 2), prev = new Uint8Array(ySize + cSize * 2), nudged = new Uint8Array(cols * rows);

  const moved = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = plane * cSize + y * cw;
      for (let i = row + x0; i < row + x1; i++) if (Math.abs(i420[ySize + i] - refC[i]) >= COLOUR_MOVED) return true;
    }
    return false;
  };
  const nearlyStill = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0;
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = ySize + plane * cSize + y * cw;
      for (let i = row + x0; i < row + x1; i++) sum += Math.abs(i420[i] - prev[i]);
    }
    for (let y = 2 * y0; y < 2 * y1 && sum < NEARLY_STILL; y++) {
      const row = y * width;
      for (let i = row + 2 * x0; i < row + 2 * x1; i++) sum += Math.abs(i420[i] - prev[i]);
    }
    return sum < NEARLY_STILL;
  };
  const lightChange = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0;
    for (let y = 2 * y0; y < 2 * y1; y++) for (let i = y * width + 2 * x0; i < y * width + 2 * x1; i++) sum += Math.abs(i420[i] - prev[i]);
    return sum;
  };
  /** Is the mean of one of the block's four 8 × 8 windows below DARK? A window ends where the block ends. */
  const darkWindow = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => [[0, 0], [8, 0], [0, 8], [8, 8]].some(([dx, dy]) => {
    let sum = 0, n = 0;
    for (let y = 2 * y0 + dy; y < Math.min(2 * y0 + dy + 8, 2 * y1); y++) for (let x = 2 * x0 + dx; x < Math.min(2 * x0 + dx + 8, 2 * x1); x++) { sum += i420[y * width + x]; n++; }
    return n > 0 && sum / n < DARK;
  });
  const keepColour = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = plane * cSize + y * cw;
      for (let i = row + x0; i < row + x1; i++) refC[i] = i420[ySize + i];
    }
  };
  const nudge = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0, low = 255, high = 0;
    for (let y = 2 * y0; y < 2 * y1; y++) for (let i = y * width + 2 * x0; i < y * width + 2 * x1; i++) { sum += i420[i]; low = Math.min(low, i420[i]); high = Math.max(high, i420[i]); }
    // Nearly black: every sample 16 to 19, and not all 16. Then 16 codes down in the first 4 × 4 samples of each 8 × 8 window.
    if (low >= 16 && high <= 19 && high > 16) {
      for (let y = 2 * y0; y < 2 * y1; y++) for (let x = 2 * x0; x < 2 * x1; x++) if (y % 8 < 4 && x % 8 < 4) i420[y * width + x] -= 16;
      return;
    }
    const step = sum > BRIGHT * 4 * (x1 - x0) * (y1 - y0) || darkWindow(i420, x0, x1, y0, y1) ? -NUDGE : NUDGE;
    for (let y = 2 * y0; y < 2 * y1; y++) for (let i = y * width + 2 * x0; i < y * width + 2 * x1; i++) i420[i] += step;
  };

  return (i420, keyFrame) => {
    if (keyFrame) { refC.set(i420.subarray(ySize)); prev.set(i420); nudged.fill(0); return; }
    let any = false;
    // x0 to y1: the block in colour samples, 8 × 8, clipped at the right and bottom edge.
    for (let by = 0, b = 0; by < rows; by++) for (let bx = 0; bx < cols; bx++, b++) {
      const x0 = bx * 8, x1 = Math.min(cw, x0 + 8), y0 = by * 8, y1 = Math.min(ch, y0 + 8);
      if (nudged[b]) { nudged[b] = 0; keepColour(i420, x0, x1, y0, y1); continue; }
      if (lightChange(i420, x0, x1, y0, y1) >= RENEW) { keepColour(i420, x0, x1, y0, y1); continue; }
      if (!moved(i420, x0, x1, y0, y1) || !nearlyStill(i420, x0, x1, y0, y1)) continue;
      nudged[b] = 1; any = true; keepColour(i420, x0, x1, y0, y1);
    }
    prev.set(i420);
    if (!any) return;
    for (let by = 0, b = 0; by < rows; by++) for (let bx = 0; bx < cols; bx++, b++) {
      if (nudged[b]) nudge(i420, bx * 8, Math.min(cw, bx * 8 + 8), by * 8, Math.min(ch, by * 8 + 8));
    }
  };
}
// --- end of the rule ---

/** The guard under test. In every call the plain rule gets its own copy of the frame, and the two results must be equal. */
function guardOf(w: number, h: number): SkipGuard {
  const guard = skipGuardFor('avc', w, h)!, plain = plainSkipGuardFor('avc', w, h)!;
  let call = 0;
  return (i420, keyFrame) => {
    const expected = i420.slice();
    plain(expected, keyFrame); guard(i420, keyFrame);
    expect(differs(i420, expected), `guard / plain rule, call ${call++}`).toEqual([]);
  };
}
/** A flat I420 frame. */
function flat(w: number, h: number, y = 100, cb = 100, cr = 100) {
  const f = new Uint8Array(w * h * 3 / 2), c = w * h / 4;
  f.fill(y, 0, w * h); f.fill(cb, w * h, w * h + c); f.fill(cr, w * h + c);
  return f;
}
const cbAt = (w: number, h: number, x: number, y: number) => w * h + y * (w / 2) + x;
const crAt = (w: number, h: number, x: number, y: number) => cbAt(w, h, x, y) + w * h / 4;
/** A copy of `f` with `delta` added at each index. */
const withDelta = (f: Uint8Array, delta: number, ...at: number[]) => { const g = f.slice(); for (const i of at) g[i] += delta; return g; };
/** What the encoder gets for the true picture `f`; `f` itself is not changed. */
const feed = (guard: SkipGuard, f: Uint8Array, keyFrame = false) => { const g = f.slice(); guard(g, keyFrame); return g; };
/** `f` with every brightness sample of x0 ≤ x < x1, y0 ≤ y < y1 moved by `step`. */
function nudgedBy(f: Uint8Array, w: number, step: number, x0: number, x1: number, y0: number, y1: number) {
  const g = f.slice();
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) g[y * w + x] += step;
  return g;
}
/** `f` with 16 codes less in the first 4 × 4 samples of each 8 × 8 window of x0 ≤ x < x1, y0 ≤ y < y1 (x0 and y0 are multiples of 8). */
const cellsOf = (f: Uint8Array, w: number, x0: number, x1: number, y0: number, y1: number) => {
  let g = f;
  for (let y = y0; y < y1; y += 8) for (let x = x0; x < x1; x += 8) g = nudgedBy(g, w, -16, x, Math.min(x + 4, x1), y, Math.min(y + 4, y1));
  return g;
};
/** Whole-buffer compare without a diff of thousands of lines: the indices that differ, at most 10. */
const differs = (a: Uint8Array, b: Uint8Array) => {
  const out: string[] = a.length === b.length ? [] : [`length ${a.length} / ${b.length}`];
  for (let i = 0; i < a.length && out.length < 10; i++) if (a[i] !== b[i]) out.push(`${i}: ${a[i]} / ${b[i]}`);
  return out;
};

describe('T43 skip guard: which exports (written-spec: H.264 only)', () => {
  const target = { width: 320, height: 180, fps: 30, bitrate: 1e6 };
  it('MP4 and the H.264 fallback of a WebM export get a guard; VP9 and AV1 do not', async () => {
    const guardFor = async (format: 'mp4' | 'webm', codecs: RegExp) => {
      const n = await negotiateOutput(format, target, async c => codecs.test(c.codec));
      return [n.packet, skipGuardFor(n.packet, target.width, target.height) !== null];
    };
    expect(await guardFor('mp4', /./)).toEqual(['avc', true]);
    expect(await guardFor('webm', /^vp/)).toEqual(['vp9', false]);
    expect(await guardFor('webm', /^av01/)).toEqual(['av1', false]);
    expect(await guardFor('webm', /^avc/)).toEqual(['avc', true]);
  });
  it('pipeline.ts: one guard made from the negotiated codec, one call between rgbaToI420 and VideoFrame, none on the remux path', () => {
    const src = readFileSync(new URL('../apps/web/src/export/pipeline.ts', import.meta.url), 'utf8');
    const only = (text: string) => { expect(src.split(text).length - 1, text).toBe(1); return src.indexOf(text); };
    const remuxReturn = only('if (tracks) return remux('), made = only('skipGuardFor(negotiated.packet, size.width, size.height)');
    const convert = only('rgbaToI420(image.data, size.width, size.height, i420);'), call = only('skipGuard?.(i420, k % keyEvery === 0);');
    const frame = only('new VideoFrame(i420,'), encode = only('encoder.encode(frame, { keyFrame: k % keyEvery === 0 });');
    const order = [remuxReturn, made, convert, call, frame, encode];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(src.slice(only('export async function remux('))).not.toMatch(/skipGuard/);
  });
});

describe('T43 skip guard: the rule (written-spec: T43 design, limits 8, 256 and 4; second repair, limits 1,024 and 20)', () => {
  it('no block moved by 8: every frame goes to the encoder byte for byte, however much the brightness changes', () => {
    const w = 48, h = 32, guard = guardOf(w, h);
    for (let f = 0; f < 8; f++) {
      const truth = flat(w, h);
      for (let i = 0; i < truth.length; i++) truth[i] = i < w * h ? 16 + (i * 13 + f * 29) % 220 : 100 + (i * f) % 8;
      expect(differs(feed(guard, truth, f === 0), truth), `frame ${f}`).toEqual([]);
    }
  });

  it.each([['Cb', cbAt, 1], ['Cr', crAt, 1], ['Cb', cbAt, -1], ['Cr', crAt, -1]] as const)('one %s sample moved by 7: no nudge; by 8: +4 on the 256 brightness samples of its block, then the true values (case %#)', (_, at, sign) => {
    const w = 48, h = 32, guard = guardOf(w, h), first = flat(w, h), i = at(w, h, 15, 9);
    expect(differs(feed(guard, first, true), first)).toEqual([]);
    const seven = withDelta(first, 7 * sign, i), eight = withDelta(first, 8 * sign, i);
    expect(differs(feed(guard, seven), seven)).toEqual([]);
    // Colour sample (15, 9) is in block (1, 1): x 16 to 31, y 16 to 31. The colour planes and the other blocks stay.
    expect(differs(feed(guard, eight), nudgedBy(eight, w, 4, 16, 32, 16, 32))).toEqual([]);
    for (let n = 0; n < 3; n++) expect(differs(feed(guard, eight), eight), `frame ${n + 1} after the nudge`).toEqual([]);
  });

  it('a block that moves by 8 in every frame is nudged in every second frame only', () => {
    const w = 16, h = 16, guard = guardOf(w, h), hit: number[] = [];
    for (let f = 0; f < 9; f++) {
      const truth = withDelta(flat(w, h), 8 * f, cbAt(w, h, 3, 3)), got = feed(guard, truth, f === 0);
      if (differs(got, truth).length) { hit.push(f); expect(differs(got, nudgedBy(truth, w, 4, 0, 16, 0, 16))).toEqual([]); }
    }
    expect(hit).toEqual([1, 3, 5, 7]);
  });

  it('a slow drift of 3 codes per frame is nudged when it reaches 8, counted from the last sure coding', () => {
    const w = 16, h = 16, guard = guardOf(w, h), hit: number[] = [];
    for (let f = 0; f < 12; f++) {
      const truth = withDelta(flat(w, h), 3 * f, crAt(w, h, 7, 7));
      if (differs(feed(guard, truth, f === 0), truth).length) hit.push(f);
    }
    // 3, 6, 9: nudged in frame 3. Frame 4 goes back and is the new reference (12), so 15, 18, 21: frame 7; then frame 11.
    expect(hit).toEqual([3, 7, 11]);
  });

  it('a change of 256 or more in the block: no nudge until the first nearly still frame; a change of 255: nudge at once', () => {
    const w = 16, h = 16, first = flat(w, h), i = cbAt(w, h, 0, 0);
    // 8 in the colour sample + 1 in each of n brightness samples.
    const change = (n: number) => withDelta(withDelta(first, 8, i), 1, ...Array.from({ length: n }, (_, k) => k));
    const at256 = guardOf(w, h), big = change(248);
    feed(at256, first, true);
    expect(differs(feed(at256, big), big)).toEqual([]);
    expect(differs(feed(at256, big), nudgedBy(big, w, 4, 0, 16, 0, 16))).toEqual([]);
    const at255 = guardOf(w, h), small = change(247);
    feed(at255, first, true);
    expect(differs(feed(at255, small), nudgedBy(small, w, 4, 0, 16, 0, 16))).toEqual([]);
  });

  it('a brightness change of 1,024 in one frame: its colours are the new reference and no nudge follows; of 1,023: a nudge in the first nearly still frame', () => {
    // The colour sample moves by 8 as well, so only the brightness counts for this limit. 4 codes in each of the 256 samples are 1,024.
    const w = 16, h = 16, first = flat(w, h), i = cbAt(w, h, 0, 0), all = Array.from({ length: 256 }, (_, k) => k);
    const big = withDelta(withDelta(first, 8, i), 4, ...all), less = withDelta(big, -1, 0);
    const at1024 = guardOf(w, h);
    feed(at1024, first, true);
    for (let n = 0; n < 3; n++) expect(differs(feed(at1024, big), big), `frame ${n + 1}`).toEqual([]);
    const seven = withDelta(big, 7, i), eight = withDelta(big, 8, i);
    expect(differs(feed(at1024, seven), seven), 'moved by 7 since the new reference').toEqual([]);
    expect(differs(feed(at1024, eight), nudgedBy(eight, w, 4, 0, 16, 0, 16)), 'moved by 8 since the new reference').toEqual([]);
    const at1023 = guardOf(w, h);
    feed(at1023, first, true);
    expect(differs(feed(at1023, less), less)).toEqual([]);
    expect(differs(feed(at1023, less), nudgedBy(less, w, 4, 0, 16, 0, 16))).toEqual([]);
  });

  // The window's first sample is `low`, its other samples are 20, the rest of the block is 100.
  it.each([
    ['top left', 16, 16, 0, 0, 0, 0], ['top right', 16, 16, 0, 0, 8, 0], ['bottom left', 16, 16, 0, 0, 0, 8], ['bottom right', 16, 16, 0, 0, 8, 8],
    ['cut-off bottom (4 × 2)', 180, 90, 176, 80, 0, 8],
  ])('8 × 8 window %s: a mean just under 20 sends the whole block down, a mean of 20 sends it up', (_, w, h, bx, by, dx, dy) => {
    const x1 = Math.min(w, bx + 16), y1 = Math.min(h, by + 16), i = cbAt(w, h, bx / 2, by / 2);
    for (const [low, step] of [[20, 4], [19, -4]]) {
      const guard = guardOf(w, h), first = flat(w, h);
      for (let y = by + dy; y < Math.min(by + dy + 8, y1); y++) for (let x = bx + dx; x < Math.min(bx + dx + 8, x1); x++) first[y * w + x] = 20;
      first[(by + dy) * w + bx + dx] = low;
      const truth = withDelta(first, 8, i);
      feed(guard, first, true);
      expect(differs(feed(guard, truth), nudgedBy(truth, w, step, bx, x1, by, y1)), `first sample ${low}`).toEqual([]);
    }
  });

  it('a mean brightness above 231 is nudged down, and so is a black block; every sample gets the full step of 4, also at 16 and 235', () => {
    const w = 16, h = 16, i = cbAt(w, h, 4, 4);
    const nudgeOf = (y: (k: number) => number) => {
      const guard = guardOf(w, h), first = flat(w, h);
      for (let k = 0; k < w * h; k++) first[k] = y(k);
      feed(guard, first, true);
      return feed(guard, withDelta(first, 8, i)).slice(0, w * h);
    };
    expect([...new Set(nudgeOf(() => 231))]).toEqual([235]);
    expect([...new Set(nudgeOf(() => 232))]).toEqual([228]);
    expect([...new Set(nudgeOf(() => 235))]).toEqual([231]);
    expect([...new Set(nudgeOf(() => 16))]).toEqual([12]);
    // Both ends in one block, no stop at 16 or 235: mean 125.5, so +4; then mean 234.1, so −4.
    expect([...new Set(nudgeOf(k => k % 2 ? 235 : 16))]).toEqual([20, 239]);
    expect([...new Set(nudgeOf(k => k ? 235 : 16))]).toEqual([12, 231]);
  });

  // Third repair (28 Dec 2026). Oracle: lane A's rule of that day. Every sample 16 to 19 and at least one over 16: one 4 × 4 cell of each 8 × 8 window goes
  // down by 16, so the sum of a window is 16 × 16 = 256, as with 4 codes on all its 64 samples. Every other block is nudged as before.
  /** One 16 × 16 block with the brightness y(k) at sample k: the brightness that the encoder gets with a colour move of 8, and in the frame after it. */
  const oneBlock = (y: (k: number) => number) => {
    const w = 16, h = 16, guard = guardOf(w, h), first = flat(w, h, 100, 128, 128);
    for (let k = 0; k < w * h; k++) first[k] = y(k);
    const truth = withDelta(first, 8, cbAt(w, h, 4, 4));
    feed(guard, first, true);
    return { truth, got: feed(guard, truth), after: feed(guard, truth) };
  };
  it('nearly black, a block of 18: four cells of 2 and the rest 18, the sum of each window moves by 256, and the next frame has the true values', () => {
    const { truth, got, after } = oneBlock(() => 18);
    const row = (y: number) => [...got.subarray(y * 16, y * 16 + 16)], cells = [2, 2, 2, 2, 18, 18, 18, 18, 2, 2, 2, 2, 18, 18, 18, 18], rest = Array(16).fill(18);
    expect(Array.from({ length: 16 }, (_, y) => row(y))).toEqual([cells, cells, cells, cells, rest, rest, rest, rest, cells, cells, cells, cells, rest, rest, rest, rest]);
    const moved = [[0, 0], [8, 0], [0, 8], [8, 8]].map(([dx, dy]) => { let sum = 0; for (let y = dy; y < dy + 8; y++) for (let x = dx; x < dx + 8; x++) sum += truth[y * 16 + x] - got[y * 16 + x]; return sum; });
    expect(moved).toEqual([256, 256, 256, 256]);
    expect(differs(got.subarray(256), truth.subarray(256)), 'the colours stay').toEqual([]);
    expect(differs(after, truth), 'the frame after the nudge').toEqual([]);
  });
  it.each([['all 19', () => 19], ['all 16 but one 17', (k: number) => k === 255 ? 17 : 16], ['16 to 19 mixed', (k: number) => 16 + k % 4]] as [string, (k: number) => number][])('nearly black, %s: the cells go down by 16', (_, y) => {
    const { truth, got, after } = oneBlock(y);
    expect(differs(got, cellsOf(truth, 16, 0, 16, 0, 16))).toEqual([]);
    expect(differs(after, truth), 'the frame after the nudge').toEqual([]);
  });
  it.each([['plain black', () => 16], ['one sample of 20', (k: number) => k === 255 ? 20 : 18], ['one sample of 15', (k: number) => k === 255 ? 15 : 18], ['one sample of 15 in a cell', (k: number) => k ? 18 : 15], ['one sample of 4', (k: number) => k === 200 ? 4 : 18]] as [string, (k: number) => number][])(
    'not nearly black, %s: every sample goes down by 4 as before, and none wraps round', (_, y) => {
      const { truth, got } = oneBlock(y);
      expect(differs(got, nudgedBy(truth, 16, -4, 0, 16, 0, 16))).toEqual([]);
      expect(Math.max(...got.subarray(0, 256))).toBeLessThanOrEqual(16);
    });
  it.each([[180, 90, 80], [180, 320, 304]])('nearly black in the cut-off corner block of %i × %i: the cells end where the picture ends, and the next frame has the true values', (w, h, y0) => {
    const guard = guardOf(w, h), first = flat(w, h);
    for (let y = y0; y < h; y++) first.fill(18, y * w + 176, y * w + 180);
    const truth = withDelta(first, 8, cbAt(w, h, w / 2 - 1, h / 2 - 1)), expected = cellsOf(truth, w, 176, 180, y0, h);
    feed(guard, first, true);
    expect(differs(feed(guard, truth), expected)).toEqual([]);
    // The block is 4 wide, so its cells are its whole width: 6 rows of 90 − 80 and 8 of 320 − 304. Never less than with 4 codes on every sample.
    expect(expected.reduce((sum, v, i) => sum + truth[i] - v, 0)).toBeGreaterThanOrEqual(4 * 4 * (h - y0));
    expect(differs(feed(guard, truth), truth), 'the frame after the nudge').toEqual([]);
  });

  it('a key frame is never nudged and is the new reference', () => {
    const w = 16, h = 16, i = cbAt(w, h, 2, 5), first = flat(w, h), at = (d: number) => withDelta(first, d, i);
    const guard = guardOf(w, h);
    feed(guard, first, true);
    expect(differs(feed(guard, at(20), true), at(20)), 'moved by 20 in a key frame').toEqual([]);
    expect(differs(feed(guard, at(27)), at(27)), 'moved by 7 since the key frame').toEqual([]);
    expect(differs(feed(guard, at(28)), nudgedBy(at(28), w, 4, 0, 16, 0, 16)), 'moved by 8 since the key frame').toEqual([]);
    expect(differs(feed(guard, at(28), true), at(28)), 'a key frame right after a nudge').toEqual([]);
    expect(differs(feed(guard, at(36)), nudgedBy(at(36), w, 4, 0, 16, 0, 16)), 'the block was not nudged in the key frame').toEqual([]);
  });

  it.each([[180, 320, 304], [180, 90, 80]])('%i × %i: the clipped corner block is found and nudged inside the picture only', (w, h, y0) => {
    const guard = guardOf(w, h), first = flat(w, h), truth = withDelta(first, 8, crAt(w, h, w / 2 - 1, h / 2 - 1));
    feed(guard, first, true);
    expect(differs(feed(guard, truth), nudgedBy(truth, w, 4, 176, 180, y0, h))).toEqual([]);
    expect(differs(feed(guard, truth), truth)).toEqual([]);
  });

  it('a block whose colours are the reference again gets its true values, also next to a nudged block, and can be nudged again', () => {
    // Two blocks. Frame 1 nudges the left one. In frame 2 the left one is as in frame 1, and the right one is nudged.
    const w = 32, h = 16, guard = guardOf(w, h), left = cbAt(w, h, 2, 2), right = crAt(w, h, 9, 5), first = flat(w, h);
    const one = withDelta(first, 8, left), two = withDelta(one, 8, right), three = withDelta(two, 8, left);
    feed(guard, first, true);
    expect(differs(feed(guard, one), nudgedBy(one, w, 4, 0, 16, 0, 16)), 'frame 1').toEqual([]);
    expect(differs(feed(guard, two), nudgedBy(two, w, 4, 16, 32, 0, 16)), 'frame 2').toEqual([]);
    expect(differs(feed(guard, three), nudgedBy(three, w, 4, 0, 16, 0, 16)), 'frame 3').toEqual([]);
  });

  it('equal colours and a brightness change of 1,024: no nudge, and the next move still counts from the same colours', () => {
    const w = 16, h = 16, guard = guardOf(w, h), first = flat(w, h), i = cbAt(w, h, 5, 3), lighter = nudgedBy(first, w, 4, 0, 16, 0, 16);
    feed(guard, first, true);
    expect(differs(feed(guard, lighter), lighter)).toEqual([]);
    const seven = withDelta(lighter, 7, i), eight = withDelta(lighter, 8, i);
    expect(differs(feed(guard, seven), seven)).toEqual([]);
    expect(differs(feed(guard, eight), nudgedBy(eight, w, 4, 0, 16, 0, 16))).toEqual([]);
  });

  it('colours that moved by 7 with a brightness change of 1,024 are the new reference: 7 more is no nudge, 8 more is one', () => {
    const w = 16, h = 16, guard = guardOf(w, h), first = flat(w, h), i = cbAt(w, h, 5, 3);
    const one = nudgedBy(withDelta(first, 7, i), w, 4, 0, 16, 0, 16), two = withDelta(one, 7, i), three = withDelta(one, 8, i);
    feed(guard, first, true);
    expect(differs(feed(guard, one), one)).toEqual([]);
    expect(differs(feed(guard, two), two), '14 from the first reference, 7 from the new one').toEqual([]);
    expect(differs(feed(guard, three), nudgedBy(three, w, 4, 0, 16, 0, 16))).toEqual([]);
  });

  // 24 lines: the blocks at the bottom are half blocks. At all three widths the blocks at the right edge are cut off too.
  const widths: [number, string][] = [[40, 'a multiple of 8'], [44, 'a multiple of 4 only'], [42, 'neither']];
  it.each(widths)('width %i (%s): a colour move of 7 and of 8, up and down, at every place of a row and in the cut-off blocks', w => {
    const h = 24, first = flat(w, h);
    for (const at of [cbAt, crAt]) for (const y of [0, 11]) for (let x = 0; x < w / 2; x++) for (const sign of [1, -1]) {
      const guard = guardOf(w, h), i = at(w, h, x, y), bx = (x >> 3) * 16, by = (y >> 3) * 16, name = `sample ${x}, ${y}, sign ${sign}`;
      const seven = withDelta(first, 7 * sign, i), eight = withDelta(first, 8 * sign, i);
      feed(guard, first, true);
      expect(differs(feed(guard, seven), seven), name).toEqual([]);
      expect(differs(feed(guard, eight), nudgedBy(eight, w, 4, bx, Math.min(w, bx + 16), by, Math.min(h, by + 16))), name).toEqual([]);
    }
  });
  it.each(widths)('width %i (%s): a brightness change of 1,024 and of 1,023, up and down, whichever column and row has one code less', w => {
    const h = 24, first = flat(w, h), i = cbAt(w, h, 0, 0), block = Array.from({ length: 256 }, (_, k) => (k >> 4) * w + (k & 15));
    for (let k = 0; k < 16; k++) for (const sign of [1, -1]) {
      const big = withDelta(withDelta(first, 8, i), 4 * sign, ...block), less = withDelta(big, -sign, k * w + k), name = `sample ${k}, ${k}, sign ${sign}`;
      const at1024 = guardOf(w, h), at1023 = guardOf(w, h);
      feed(at1024, first, true); feed(at1023, first, true);
      for (let n = 0; n < 2; n++) expect(differs(feed(at1024, big), big), name).toEqual([]);
      expect(differs(feed(at1023, less), less), name).toEqual([]);
      expect(differs(feed(at1023, less), nudgedBy(less, w, 4, 0, 16, 0, 16)), name).toEqual([]);
    }
  });

  it('a colour move of every size from -255 to 255, at each of the 4 places of a word: a nudge exactly from 8 on', () => {
    // 2,048 blocks, 64 in a row. In block b, below 4 x 511, the colour sample at place b % 4 moves by d. The last 4 blocks stay as they are.
    const w = 1024, h = 512, first = flat(w, h), truth = first.slice(), nudges: [number, number][] = [];
    for (let b = 0; b < 4 * 511; b++) {
      const x0 = b % 64 * 16, y0 = (b >> 6) * 16, d = (b >> 2) - 255, i = cbAt(w, h, x0 / 2 + b % 4, y0 / 2);
      first[i] = d < 0 ? 255 : 0; truth[i] = first[i] + d;
      if (Math.abs(d) >= 8) nudges.push([x0, y0]);
    }
    const guard = guardOf(w, h), expected = truth.slice();
    for (const [x0, y0] of nudges) for (let y = y0; y < y0 + 16; y++) for (let x = x0; x < x0 + 16; x++) expected[y * w + x] += 4;
    expect(nudges.length).toBe(4 * 2 * 248);
    feed(guard, first, true);
    expect(differs(feed(guard, truth), expected)).toEqual([]);
  });

  it.each([[100, 4], [255, -4]])('the rest of the block %i, so a nudge of %i: right for all 256 values at each of the 4 places of a word', (rest, step) => {
    // 1,024 blocks. The first four brightness samples of block b are 255, except place b % 4, which has the value b / 4.
    const w = 1024, h = 256, first = flat(w, h, rest), colour: number[] = [];
    for (let b = 0; b < 1024; b++) {
      const x0 = b % 64 * 16, y0 = (b >> 6) * 16;
      for (let x = 0; x < 4; x++) first[y0 * w + x0 + x] = x === b % 4 ? b >> 2 : 255;
      colour.push(cbAt(w, h, x0 / 2, y0 / 2));
    }
    const guard = guardOf(w, h), truth = withDelta(first, 8, ...colour);
    feed(guard, first, true);
    expect(differs(feed(guard, truth), nudgedBy(truth, w, step, 0, w, 0, h))).toEqual([]);
  });
});

/** Fixed-seed random numbers, 0 ≤ x < 1 (mulberry32). */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
  t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};
/** Frames made each from the last one, all bytes lo to hi (and a 0 in a bright block when hi is 255). A key frame is a new random
 *  picture in which every third block is bright (mean above 231) and the block after each of them has a black first window (mean
 *  below 20). After it most blocks stay as they are. In the first frame after a key frame every second block gets only a colour move
 *  of 8 or more, so it must be nudged: block 0 down after key frame 0 (bright) and after the second one (black window). */
function* randomFrames(w: number, h: number, frames: number, keyEvery: number, lo: number, hi: number) {
  const rnd = random(43), int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
  const f = new Uint8Array(w * h * 3 / 2), cols = Math.ceil(w / 16), blocks = cols * Math.ceil(h / 16);
  const move = (i: number, d: number) => { f[i] += f[i] + d <= hi ? d : -d; };
  for (let k = 0; k < frames; k++) {
    const key = k % keyEvery === 0, first = k % keyEvery === 1;
    if (key) for (let i = w * h; i < f.length; i++) f[i] = int(lo, hi);
    for (let b = 0; b < blocks; b++) {
      const x0 = b % cols * 16, x1 = Math.min(w, x0 + 16), y0 = Math.floor(b / cols) * 16, y1 = Math.min(h, y0 + 16);
      if (key) {
        const kind = (b + k / keyEvery) % 3, bright = kind === 0, black = kind === 1;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
          f[y * w + x] = black && x - x0 < 8 && y - y0 < 8 ? int(lo, lo + 3) : !bright ? int(lo, hi) : hi === 255 && x - x0 === 5 && y - y0 === 5 ? 0 : int(hi - 2, hi);
        }
        continue;
      }
      const sure = first && b % 2 === 0, kind = rnd();
      if (sure || kind < 0.2) {
        const at = int(0, 1) ? crAt : cbAt, i = at(w, h, int(x0 / 2, x1 / 2 - 1), int(y0 / 2, y1 / 2 - 1));
        move(i, sure ? int(8, 40) : [7, 8, int(9, 40)][int(0, 2)]);
      }
      if (!sure && kind >= 0.1 && kind < 0.3) {
        // A brightness change of `total` codes, spread evenly over the block's n samples.
        const n = (x1 - x0) * (y1 - y0), total = int(0, 1) ? int(200, 300) : Math.min(int(900, 1150), 8 * n); let j = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++, j++) {
          move(y * w + x, Math.floor(total * (j + 1) / n) - Math.floor(total * j / n));
        }
      }
    }
    yield { truth: f, key };
  }
}

describe('T43 skip guard: the same bytes as the rule written byte by byte', () => {
  const sizes: [number, number, number, number][] = [[180, 320, 72, 18], [320, 180, 72, 18], [50, 38, 72, 18], [2, 2, 72, 18], [1080, 1920, 8, 4]];
  it.each(sizes.flatMap((size): [number, number, number, number, number, number][] => [[...size, 16, 235], [...size, 0, 255]]))('%i × %i, %i random frames, a key frame every %i, bytes %i to %i: 0 differing bytes, and blocks nudged up and down', (w, h, frames, keyEvery, lo, hi) => {
    const guard = guardOf(w, h); let up = 0, down = 0, cells = 0;
    for (const { truth, key } of randomFrames(w, h, frames, keyEvery, lo, hi)) {
      // guardOf has compared every byte, so `got` is the plain rule's result too.
      const got = feed(guard, truth, key);
      for (let y = 0; y < h; y += 16) for (let x = 0; x < w; x += 16) {
        const step = got[y * w + x] - truth[y * w + x] & 255;
        if (step === 4) up++; else if (step === 252) down++; else if (step === 240) cells++;
      }
    }
    expect(up, 'nudges up').toBeGreaterThan(0);
    expect(down, 'nudges down').toBeGreaterThan(0);
    // The black part of a random block is one window of `lo` to lo + 3. Only the corner blocks of these two sizes are no larger than that.
    if (lo === 16 && (w === 2 || w === 50)) expect(cells, 'nearly black blocks').toBeGreaterThan(0); else if (lo === 0) expect(cells, 'below 16 there is no nearly black block').toBe(0);
  }, 60_000);
});
