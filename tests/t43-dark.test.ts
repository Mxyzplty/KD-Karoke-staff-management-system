// SPDX-License-Identifier: AGPL-3.0-only
// T43, second repair of the skip guard: red-first tests for dark pictures. The first guard (0a18fd6f, taken out in d9c82345, Author
// item 171) made dark pictures 4 brightness codes brighter for one frame: seven export rows were red in the Windows gate of 23 Dec 2026.
// Oracle: written-spec. The limits are those of the red export rows: a black frame shows at most 3 (CT-06, tests/ui/t09-export.spec.ts
// assertFrame), any other frame has SSIM >= MIN_SSIM (t07-render, t11-export E2, t16-feature-exports R10). No encoder here: the frames
// that the guard hands on are taken as shown, so its own step is the only difference.
// Red-first: until the repair these tests ran against a copy of the first guard (this file at 0dc179b6). Only the guard was changed
// since then; the tests and their limits were not.
import { describe, expect, it } from 'vitest';
import { skipGuardFor } from '../apps/web/src/export/skip-guard';
import { MIN_SSIM, ssim } from '../parity/transition-metrics';

/** Of the fitted alpha, as in tests/ui/t11-export.spec.ts. */
const FIT_TOL = 0.02;
const W = 160, H = 90, BLACK_LIMIT = 3;
/** 75 % colour bars in BT.709 codes (Y, Cb, Cr): white, yellow, cyan, green, magenta, red, blue, black. */
const BARS = [[180, 128, 128], [168, 44, 136], [145, 147, 44], [133, 63, 52], [63, 193, 204], [51, 109, 212], [28, 212, 120], [16, 128, 128]];
type Cell = { x: number; y: number; w: number; h: number; light: number };
/** One I420 frame: black, with the colour bars in each cell, `light` 1 = as they are, 0 = black (a fade in codes). Cell edges are even. */
function frame(...cells: Cell[]): Uint8Array {
  const f = new Uint8Array(W * H * 3 / 2).fill(16, 0, W * H).fill(128, W * H);
  for (const c of cells) for (let y = c.y; y < c.y + c.h; y++) for (let x = c.x; x < c.x + c.w; x++) {
    const bar = BARS[Math.floor((x - c.x) * BARS.length / c.w)];
    f[y * W + x] = Math.round(16 + (bar[0] - 16) * c.light);
    if (x % 2 || y % 2) continue;
    const i = W * H + y / 2 * (W / 2) + x / 2;
    f[i] = Math.round(128 + (bar[1] - 128) * c.light); f[i + W * H / 4] = Math.round(128 + (bar[2] - 128) * c.light);
  }
  return f;
}
type Area = { x: number; y: number; w: number; h: number; code: number[] };
/** One I420 frame: black, with one colour (Y, Cb, Cr) in each area. Area edges are even. */
function areas(...list: Area[]): Uint8Array {
  const f = frame();
  for (const a of list) for (let y = a.y; y < a.y + a.h; y++) for (let x = a.x; x < a.x + a.w; x++) {
    f[y * W + x] = a.code[0];
    if (x % 2 || y % 2) continue;
    const i = W * H + y / 2 * (W / 2) + x / 2;
    f[i] = a.code[1]; f[i + W * H / 4] = a.code[2];
  }
  return f;
}
const whole = (light: number) => frame({ x: 0, y: 0, w: W, h: H, light });
const times = (n: number, f: Uint8Array) => Array.from({ length: n }, () => f);
/** What the encoder gets for the frames of one export; the first one is the key frame. */
const play = (frames: Uint8Array[]) => { const guard = skipGuardFor('avc', W, H)!; return frames.map((f, k) => { const g = f.slice(); guard(g, k === 0); return g; }); };
/** The brightness on screen as a grey picture: codes 16 to 235 become 0 to 255, codes outside are cut off. */
function shown(f: Uint8Array): Uint8Array {
  const out = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) out.fill(Math.round(Math.min(1, Math.max(0, (f[i] - 16) / 219)) * 255), i * 4, i * 4 + 4);
  return out;
}
const brightest = (f: Uint8Array) => shown(f).reduce((m, v) => Math.max(m, v), 0);

describe('T43 skip guard, dark pictures (written-spec: the limits of the export rows that were red)', () => {
  it('a hard cut to black: every black frame stays black', () => {
    const out = play([...times(10, whole(1)), ...times(10, whole(0))]);
    expect(out.slice(10).map(brightest).filter(v => v > BLACK_LIMIT)).toEqual([]);
  });

  it('a slow fade to black (30 frames, as one half of E2): every black frame stays black', () => {
    const out = play([...Array.from({ length: 30 }, (_, k) => whole(1 - k / 30)), ...times(10, whole(0))]);
    expect(out.slice(30).map(brightest).filter(v => v > BLACK_LIMIT)).toEqual([]);
  });

  it('a dark layout after a bright one: every frame matches its true picture', () => {
    const bright = frame({ x: 8, y: 10, w: 64, h: 70, light: 1 }, { x: 88, y: 10, w: 64, h: 70, light: 1 }), dark = frame({ x: 8, y: 10, w: 96, h: 70, light: 0.25 });
    const truth = [...times(10, bright), ...times(10, dark)], score = play(truth).map((f, k) => ssim(shown(f), shown(truth[k]), W, H));
    expect(score.map((s, k) => `frame ${k}: ${s.toFixed(4)}`).filter((_, k) => score[k] < MIN_SSIM)).toEqual([]);
  });

  it('a block that is half black in a still picture whose colour drifts (t07 frame 75): every frame matches its true picture', () => {
    // The field starts in the middle of a block. Its brightness stays and its Cb moves by 2 codes per frame, so the guard acts in frame 4.
    const truth = Array.from({ length: 12 }, (_, k) => areas({ x: 40, y: 16, w: 72, h: 64, code: [126, 128 + 2 * k, 128] }));
    const got = play(truth), score = got.map((f, k) => ssim(shown(f), shown(truth[k]), W, H));
    expect(got[4].some((v, i) => v !== truth[4][i]), 'the guard changes frame 4').toBe(true);
    expect(score.map((s, k) => `frame ${k}: ${s.toFixed(4)}`).filter((_, k) => score[k] < MIN_SSIM)).toEqual([]);
  });

  it('a fade through black at a cut to a dark picture, against the same cut without the fade (E4, OT-6): the fitted alpha is right in every fade frame', () => {
    // 5 still frames, a fade of 10 frames with the cut in its middle, 5 still frames. Both exports go through the guard, as in E4.
    const frames = Array.from({ length: 20 }, (_, k) => k), light = (k: number) => k < 10 ? 1 : 0.25;
    const alpha = (k: number) => k < 5 || k > 14 ? 1 : Math.abs(2 * (k - 4.5) / 10 - 1);
    const faded = play(frames.map(k => whole(light(k) * alpha(k)))).map(shown), plain = play(frames.map(k => whole(light(k)))).map(shown);
    const off = frames.slice(5, 15).map(k => {
      let sxy = 0, sxx = 0;
      for (let i = 0; i < plain[k].length; i += 4) { sxy += faded[k][i] * plain[k][i]; sxx += plain[k][i] ** 2; }
      return { k, by: sxy / sxx - alpha(k) };
    });
    expect(off.filter(o => Math.abs(o.by) > FIT_TOL).map(o => `frame ${o.k}: ${o.by.toFixed(4)}`)).toEqual([]);
  });

  it('a caption ends on black (CT-06): every frame after it stays black', () => {
    // Two parts of a caption, each inside one block. The large one changes the brightness of its block by 18,240 in all, the small one by 608.
    const black = frame(), caption = areas({ x: 50, y: 34, w: 12, h: 10, code: BARS[1] }, { x: 100, y: 52, w: 2, h: 2, code: BARS[1] });
    const out = play([...times(5, black), ...times(5, caption), ...times(10, black)]);
    expect(out.slice(10).map(brightest).filter(v => v > BLACK_LIMIT)).toEqual([]);
  });
});
