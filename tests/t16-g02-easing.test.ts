// SPDX-License-Identifier: AGPL-3.0-only
// T16 W13 G-02: T04's easeInOutBack and easeOutElastic (apps/web/src/timeline/properties.ts) against Xapp's forms. Fix of record: lane A's ruling
// 17 Nov 23:21 (a plain T04 defect against T04 l.70 and l.69(3); properties.ts on T16's write list for this fix only). Oracles:
//   "RC 16.3" = `Xapp reference compares and facts (C).md` §16.3 (B1): easeInOutBack = back(2p)/2, else 1 − back(2(1−p))/2, back(u) = u²((s+1)u − s),
//               s = 1.70158 with no × 1.525; easeOutElastic = 1 − 2^(−10p)·cos(2πp/P), P = (1 − min(1, 0.999))² ≈ 1e-6 of the segment.
//   "RC 16.4" = the same file §16.4: Xapp's rotation at the stored G-02 frames n / 30 s (rotation keyframes from lane R's G-02 table A:
//               0 → 45 easeInOutBack at 0 s, 45 → 0 easeOutElastic at 2 s, 0 at 4 s); the values below are the RC 16.3 formulas at those times,
//               which equal RC 16.4's 3-decimal column.
// Tolerance 1e-6, tighter than T04 l.70's 0.001.
import { describe, expect, it } from 'vitest';
import { FUNCTIONS, evaluate } from '../apps/web/src/timeline/properties';

const kf = (time: number, value: number, easing: string) => ({ id: `k${time}`, time, value, easing });
const rotation = [kf(0, 0, 'easeInOutBack'), kf(2000, 45, 'easeOutElastic'), kf(4000, 0, 'easeOutBounce')];

describe('G-02 easings follow Xapp (RC 16.3, RC 16.4; lane A 17 Nov 23:21)', () => {
  it('easeInOutBack(0.25) = −0.04384875 (RC 16.3: s = 1.70158, no × 1.525)', () => {
    expect(Math.abs(FUNCTIONS.easeInOutBack(0.25) - -0.04384875)).toBeLessThan(1e-6);
  });
  it('easeOutElastic(1/60) = 1.4454494 (RC 16.3: cos = −0.5 when k = 1 is not a multiple of 3)', () => {
    expect(Math.abs(FUNCTIONS.easeOutElastic(1 / 60) - 1.4454494)).toBeLessThan(1e-6);
  });
  it('easeOutElastic(3/60) = 0.2928932 (RC 16.3: cos = 1 when k = 3)', () => {
    expect(Math.abs(FUNCTIONS.easeOutElastic(3 / 60) - 0.2928932)).toBeLessThan(1e-6);
  });
  it.each([[61, -20.0452212], [38, 41.6170981], [98, -0.2790353]])('G-02 rotation at frame %i = %f° (RC 16.4)', (n, want) => {
    expect(Math.abs((evaluate(rotation, 0, (n / 30) * 1000) as number) - want)).toBeLessThan(1e-6);
  });
});
