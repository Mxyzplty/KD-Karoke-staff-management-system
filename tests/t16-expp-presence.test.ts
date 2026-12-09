// SPDX-License-Identifier: AGPL-3.0-only
// T16 OT-6 EX-P11: the rows of tests/ui/t16-expp-presence.ts captionPresenceWrong, the caption presence the tsx child
// tests/ui/t16-expp-measure.ts ('boxes' mode) reports to EX-P11. With two captions whose regions overlap (as OT-6: caption 2's region
// is the full width), the shown caption's ink is not the other caption, and a caption left on through all of the other's window is
// still listed, both mirrors (D143, Author 27 Nov 20:12, item 1; D135's joined check, as D138 did for #8); one caption with no overlap
// keeps today's rule. Frames as tests/t16-parity-export.test.ts (3) and (3b), chunk 5.
// Synthetic only: no browser, no fixture store, no stored Xapp export.
import { describe, expect, it } from 'vitest';
import { captionPresenceWrong } from './ui/t16-expp-presence';
import { grown, type FrameSource, type Ot6Layout } from '../parity/t16-ot6-export';

// ---- synthetic frames (as tests/t16-parity-export.test.ts) ----------------------------------------------------------------------
const W = 64, H = 48;
const blank = (v = 0) => { const f = new Uint8Array(W * H * 4).fill(v); for (let i = 3; i < f.length; i += 4) f[i] = 255; return f; };
/** Paints [x0, x1) × [y0, y1) with one RGB colour. */
function paint(f: Uint8Array, x0: number, y0: number, x1: number, y1: number, rgb: [number, number, number]) {
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const i = (y * W + x) * 4; f[i] = rgb[0]; f[i + 1] = rgb[1]; f[i + 2] = rgb[2]; }
  return f;
}
const WHITE: [number, number, number] = [255, 255, 255];

describe('EX-P11 caption presence, D135 joined check under D143 (Author 27 Nov 20:12, item 1)', () => {
  // 12 frames; heading shown 0–5 at [4, 24) × [4, 12); one caption shown 6–9 at [20, 44) × [30, 36). The regions are grown 8 px, not
  // 24, so that on a 64 × 48 frame the caption region (12–52 × 22–44) misses the heading and the heading region (0–32 × 0–20) misses the caption.
  const L: Ot6Layout = { width: W, height: H, frames: 12, heading: { region: grown({ x: 4, y: 4, width: 20, height: 8 }, W, H, 8), shown: [0, 5] },
    captions: [{ id: 'cap', region: grown({ x: 20, y: 30, width: 24, height: 6 }, W, H, 8), shown: [6, 9] }] };
  const frame = (f: number, o: { capDx?: number; capOn?: (f: number) => boolean; headOn?: (f: number) => boolean } = {}) => {
    const img = blank(10);
    if ((o.headOn ?? (g => g <= 5))(f)) paint(img, 4, 4, 24, 12, WHITE);
    if ((o.capOn ?? (g => g >= 6 && g <= 9))(f)) paint(img, 20 + (o.capDx ?? 0), 30, 44 + (o.capDx ?? 0), 36, [200, 200, 200]);
    return img;
  };
  const source = (o: Parameters<typeof frame>[1] = {}): FrameSource => list => new Map(list.map(f => [f, frame(f, o)]));
  // As OT-6: caption B's box is the full width, so its region holds caption A's. A shows on 6–7 at [20, 44) × [30, 36); B on 9–10 as
  // two blocks [6, 18) and [46, 58) on the same rows, 72 of its pixels inside A's region, and a gap where A's ink sits.
  const L2: Ot6Layout = { width: W, height: H, frames: 12, heading: { region: grown({ x: 4, y: 4, width: 20, height: 8 }, W, H, 8), shown: [0, 5] },
    captions: [{ id: 'capA', region: grown({ x: 20, y: 30, width: 24, height: 6 }, W, H, 8), shown: [6, 7] }, { id: 'capB', region: grown({ x: 0, y: 30, width: W, height: 6 }, W, H, 8), shown: [9, 10] }] };
  const frame2 = (f: number, staleA: number[] = [], staleB: number[] = []) => {
    const img = blank(10), GREY: [number, number, number] = [200, 200, 200];
    if (f <= 5) paint(img, 4, 4, 24, 12, WHITE);
    if ((f >= 6 && f <= 7) || staleA.includes(f)) paint(img, 20, 30, 44, 36, GREY);
    if ((f >= 9 && f <= 10) || staleB.includes(f)) { paint(img, 6, 30, 18, 36, GREY); paint(img, 46, 30, 58, 36, GREY); }
    return img;
  };
  const source2 = (staleA: number[] = [], staleB: number[] = []): FrameSource => list => new Map(list.map(f => [f, frame2(f, staleA, staleB)]));
  it("no stale caption: neither caption is listed (the shown caption's ink in the other's region is not the other caption)", () => {
    expect(captionPresenceWrong(L2, source2(), 5)).toEqual({ capA: [], capB: [] });
  });
  it("caption A left on through all of B's window is listed on 9 and 10; B is listed nowhere", () => {
    expect(captionPresenceWrong(L2, source2([9, 10]), 5)).toEqual({ capA: [9, 10], capB: [] });
  });
  it("mirror: caption B left on through all of A's window is listed on 6 and 7; A is listed nowhere", () => {
    expect(captionPresenceWrong(L2, source2([], [6, 7]), 5)).toEqual({ capA: [], capB: [6, 7] });
  });
  it('one caption, no overlap: a frame outside its window with its ink is listed (frame 10)', () => {
    expect(captionPresenceWrong(L, source({ capOn: f => f >= 6 && f <= 10 }), 5)).toEqual({ cap: [10] });
  });
});
