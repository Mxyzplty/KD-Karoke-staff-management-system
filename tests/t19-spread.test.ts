// SPDX-License-Identifier: AGPL-3.0-only
// T19 spread hardening (transcript.ts:43): voicedSpan took the peak with `Math.max(0, ...rms)`, one spread argument per
// 10 ms frame of the word's span. A 2000 s span was 200 000 arguments, which overflowed the call (RangeError), so this row
// was red until 7b7d1742. The Math.max fold from 0 gives the same peak with no spread. Synthetic samples only.
import { describe, expect, it } from 'vitest';
import { makeTranscript } from '../apps/web/src/analysis/transcript';

describe('transcript.ts:43: the voiced-span peak survives a long word span (no spread overflow)', () => {
  it('a: a 2000 s word span with one burst is refined to the burst [700, 701)', () => {
    const rate = 16000, samples = new Float32Array(rate * 2000);
    samples.fill(0.5, 700 * rate, 701 * rate);
    const result = makeTranscript([{ text: 'word', timestamp: [0, 2000] }], samples, 2000, 'en');
    expect(result.segments).toHaveLength(1);
    expect(result.segments[0].words).toHaveLength(1);
    const [word] = result.segments[0].words;
    expect(word.start).toBe(700);
    expect(word.end).toBe(701);
  });
});
