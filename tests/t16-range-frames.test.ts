// SPDX-License-Identifier: AGPL-3.0-only
// T16 review F5 (r1-opus): a range export's frames equal the dialog's count, by one rounding defined once (render/model
// rangeFrameSpan). Frames [floor(start × fps), ceil(end × fps) − 1] (ticket T16 l.185) computed as Xapp does, (ms / 1000) × fps with
// no slack, so float noise stays: 8.3 s at 30 fps is 250 frames (lane R RC 12.2, C l.11166 @15022, l.11169 @12294; lane A reverted
// the F5 / N1 slack). Oracle: Xapp's double expression on the whole-ms time (k tenths = 100k ms).
import { describe, expect, it } from 'vitest';
import { exportPlan } from '../apps/web/src/render/model';
import { rangeFrames } from '../apps/web/src/export/settings';

const FPS = [24, 25, 30, 50, 60];
const tenths = Array.from({ length: 600 }, (_, i) => i + 1); // 0.1 … 60.0 s
const plan = (fps: number, startS: number, endS: number) => exportPlan({ fps } as never, { startS, endS });
const dialogCount = (fps: number, startS: number, endS: number) => { const r = rangeFrames(startS, endS, fps); return r.last - r.first + 1; };
const xapp = (k: number, fps: number) => k * 100 / 1000 * fps; // (ms / 1000) × fps

describe('F5: range frames, dialog = export plan = Xapp', () => {
  for (const fps of FPS) {
    it(`${fps} fps: end 0.1–60 s from 0`, () => {
      const bad: string[] = [];
      for (const k of tenths) {
        const endS = k / 10, want = Math.ceil(xapp(k, fps)), p = plan(fps, 0, endS), d = dialogCount(fps, 0, endS);
        if (p.first !== 0 || p.count !== want || d !== want) bad.push(`${endS}: plan ${p.first}+${p.count}, dialog ${d}, Xapp ${want}`);
      }
      expect(bad).toEqual([]);
    });
    it(`${fps} fps: start 0–59.9 s to 60`, () => {
      const bad: string[] = [];
      for (const k of [0, ...tenths.slice(0, -1)]) {
        const startS = k / 10, first = Math.floor(xapp(k, fps)), count = 60 * fps - first, p = plan(fps, startS, 60), r = rangeFrames(startS, 60, fps);
        if (p.first !== first || p.count !== count || r.first !== first || r.last - r.first + 1 !== count) bad.push(`${startS}: plan ${p.first}+${p.count}, dialog ${r.first}..${r.last}, Xapp ${first}+${count}`);
      }
      expect(bad).toEqual([]);
    });
  }
  it('exact cases: 8.3 s at 30 fps is 250 frames; start 8.3 s at 30 fps is frame 249; 2.2 s at 25 fps is 56 frames', () => {
    expect(plan(30, 0, 8.3)).toMatchObject({ first: 0, count: 250 });
    expect(dialogCount(30, 0, 8.3)).toBe(250);
    expect(plan(30, 8.3, 10).first).toBe(249);
    expect(plan(25, 0, 2.2).count).toBe(56);
    expect(plan(24, 0, 0.1).count).toBe(3); // 2.4 frames: the partial frame counts (ceil)
  });
  // The whole timeline: ceil((duration / 1000) × fps) after the leading-gap shift, no slack (2200 / 1000 × 25 = 55.00000000000001).
  it('whole timeline: 2.2 s @25 = 56, 8.3 s @30 = 250, 16.1 s @60 = 967; control 2.2 s @24 = 53 (no float noise there)', () => {
    const whole = (fps: number, duration: number) => exportPlan({ fps, duration, items: [], tracks: [], layerOrder: [] } as never).count;
    expect(whole(25, 2200)).toBe(56);
    expect(whole(30, 8300)).toBe(250);
    expect(whole(60, 16100)).toBe(967);
    expect(whole(24, 2200)).toBe(53);
  });
  it('whole timeline: a leading-gap shift past the duration is clamped at 0 frames (Xapp clamps the shifted duration at 0)', () => {
    const doc = { fps: 30, duration: 1000, groups: {}, tracks: [{ id: 'V1', kind: 'video' }], layerOrder: [{ type: 'track', id: 'V1' }], items: [{ id: 'a', trackId: 'V1', display: { from: 2000, to: 3000 } }] };
    expect(exportPlan(doc as never)).toMatchObject({ count: 0, shiftMs: 2000 });
  });
});
