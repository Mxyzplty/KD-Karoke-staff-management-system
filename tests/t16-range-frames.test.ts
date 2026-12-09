// SPDX-License-Identifier: AGPL-3.0-only
// T16 review F5 (r1-opus): a range export's frames equal the dialog's count. Ruling (lane C, lane A accepted): one rounding for
// both, defined once; frames [floor(start × fps), ceil(end × fps) − 1] (ticket T16 l.185) with float noise absorbed, so 8.3 s at
// 30 fps is 249 frames, not 250. Oracle: integer arithmetic on tenths (k / 10 s: k × fps is an exact integer, and one division by
// 10 is correctly rounded, so floor / ceil of it are the exact values).
import { describe, expect, it } from 'vitest';
import { exportPlan } from '../apps/web/src/render/model';
import { rangeFrames } from '../apps/web/src/export/settings';

const FPS = [24, 25, 30, 50, 60];
const tenths = Array.from({ length: 600 }, (_, i) => i + 1); // 0.1 … 60.0 s
const plan = (fps: number, startS: number, endS: number) => exportPlan({ fps } as never, { startS, endS });
const dialogCount = (fps: number, startS: number, endS: number) => { const r = rangeFrames(startS, endS, fps); return r.last - r.first + 1; };

describe('F5: range frames, dialog = export plan = exact', () => {
  for (const fps of FPS) {
    it(`${fps} fps: end 0.1–60 s from 0`, () => {
      const bad: string[] = [];
      for (const k of tenths) {
        const endS = k / 10, exact = Math.ceil(k * fps / 10), p = plan(fps, 0, endS), d = dialogCount(fps, 0, endS);
        if (p.first !== 0 || p.count !== exact || d !== exact) bad.push(`${endS}: plan ${p.first}+${p.count}, dialog ${d}, exact ${exact}`);
      }
      expect(bad).toEqual([]);
    });
    it(`${fps} fps: start 0–59.9 s to 60`, () => {
      const bad: string[] = [];
      for (const k of [0, ...tenths.slice(0, -1)]) {
        const startS = k / 10, first = Math.floor(k * fps / 10), count = 60 * fps - first, p = plan(fps, startS, 60), r = rangeFrames(startS, 60, fps);
        if (p.first !== first || p.count !== count || r.first !== first || r.last - r.first + 1 !== count) bad.push(`${startS}: plan ${p.first}+${p.count}, dialog ${r.first}..${r.last}, exact ${first}+${count}`);
      }
      expect(bad).toEqual([]);
    });
  }
  it('exact cases: 8.3 s at 30 fps is 249 frames; start 8.3 s at 30 fps is frame 249; 2.2 s at 25 fps is 55 frames', () => {
    expect(plan(30, 0, 8.3)).toMatchObject({ first: 0, count: 249 });
    expect(dialogCount(30, 0, 8.3)).toBe(249);
    expect(plan(30, 8.3, 10).first).toBe(249);
    expect(plan(25, 0, 2.2).count).toBe(55);
    expect(plan(24, 0, 0.1).count).toBe(3); // 2.4 frames: the partial frame counts (ceil)
  });
});
