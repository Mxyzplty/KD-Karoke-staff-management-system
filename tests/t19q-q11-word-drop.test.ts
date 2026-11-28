// SPDX-License-Identifier: AGPL-3.0-only
// T19q Q11: model-free repro tests for T8 review round 2's M1 and M2 (models.ts qwenTranscribe → transcript.ts
// makeTranscript). Each test states the behaviour a fix should give, so both are red on today's code by design.
// Qwen3-ASR and the aligner are stubbed: synthetic words and log-probabilities only.
import { describe, expect, it, vi } from 'vitest';
import { LocalModels } from '../apps/web/src/analysis/models';
import { makeTranscript } from '../apps/web/src/analysis/transcript';
import type { Pair } from '../apps/web/src/analysis/types';

const rate = 16000;
// A 28-class alphabet: 0 blank, 1 delimiter, 2.. the letters a-z (as in t19q-t6-arbitration.test.ts).
const blank = 0, delimiter = 1, classes = 28;
const vocab = new Map<string, number>([['|', delimiter], ...[...'abcdefghijklmnopqrstuvwxyz'].map((c, i) => [c, 2 + i] as [string, number])]);
/** One frame per path character ('_' blank, '|' delimiter, a letter): log-prob 0 on the path's label, -5 elsewhere. */
function emit(path: string) {
  const logProbs = new Float32Array(path.length * classes).fill(-5);
  [...path].forEach((c, t) => { logProbs[t * classes + (c === '_' ? blank : c === '|' ? delimiter : vocab.get(c)!)] = 0; });
  return { logProbs, frames: path.length, classes, vocab, blank, delimiter };
}
/** Qwen decodes `texts` window by window; the aligner returns `alignments` window by window. */
function setup(texts: string[], alignments: ReturnType<typeof emit>[]) {
  const models = new LocalModels({ modelRoot: 'unused', device: 'cpu' });
  const decode = vi.fn();
  texts.forEach(text => decode.mockResolvedValueOnce({ text }));
  vi.spyOn(models as any, 'qwenRecognizer').mockResolvedValue({ decode });
  const ctc = vi.spyOn(models, 'ctcLogProbs');
  alignments.forEach(a => ctc.mockResolvedValueOnce(a));
  return { models, decode };
}
/** Frame times are multiples of 0.02 s, so compare them to 1e-9 rather than exactly. */
function expectTimes(chunks: { timestamp: [number | null, number | null] }[], expected: [number, number][]) {
  expect(chunks.length).toBe(expected.length);
  chunks.forEach(({ timestamp }, i) => { expect(timestamp[0]).toBeCloseTo(expected[i][0], 9); expect(timestamp[1]).toBeCloseTo(expected[i][1], 9); });
}
const wordsOf = (chunks: { text: string; timestamp: [number | null, number | null] }[], samples: Float32Array, duration: number, voice: Pair[]) =>
  makeTranscript(chunks, samples, duration, 'en', voice).segments.flatMap(s => s.words.map(w => w.word));

describe('Q11: words dropped between qwenTranscribe and makeTranscript (fix behaviour, red today)', () => {
  it('M1 (fix behaviour, red today): a no-path window over a 40 ms voice sliver does not take the previous window\'s aligned words with it', async () => {
    // 30.3 s file, one voice region [0, 30.04]: no VAD gap, so the windows are [0, 30] (hard cut) and [30, 30.3].
    const duration = 30.3, voice: Pair[] = [[0, 30.04]], samples = new Float32Array(Math.round(duration * rate));
    // Window 1: "we can" aligned at 29.70–29.74 and 29.80–29.86 (1500 frames of 20 ms).
    const first = emit('_'.repeat(1485) + 'we' + '_|_' + 'can' + '_'.repeat(7));
    // Window 2: 0.3 s gives about 15 aligner frames; "and then we went to the" needs 23 tokens, so ctcAlign has no path
    // and the words are spread by character count over the window's only voice, [0, 0.04] local.
    const second = emit('_'.repeat(15));
    const { models, decode } = setup(['we can', 'and then we went to the'], [first, second]);
    const { chunks } = await models.qwenTranscribe(samples, voice, duration);
    // Reached as described: two windows, window 1 aligned, no sentence punctuation, gap 30.00 − 29.86 = 0.14 s ≤ 0.45 s.
    expect(decode.mock.calls.map(([s]) => s.length / rate)).toEqual([30, 0.3]);
    expect(chunks.slice(0, 2).map(c => c.text)).toEqual(['we', 'can']);
    expectTimes(chunks.slice(0, 2), [[29.7, 29.74], [29.8, 29.86]]);
    // Today the six spread words grid to 4 zero-length spans; the group of 8 has 4 supported words (not > 4) and
    // makeTranscript rejects it whole, "we can" included. A fix keeps the aligned words.
    expect(wordsOf(chunks, samples, duration, voice).slice(0, 2)).toEqual(['we', 'can']);
  });

  it('M2 (fix behaviour, red today): an unspellable word between aligned neighbours across a voice gap is kept', async () => {
    // 10 s file, voice [0, 1] and [9, 10]; one window. "50" has no letters, so only "go" and "now" are aligned.
    const duration = 10, voice: Pair[] = [[0, 1], [9, 10]], samples = new Float32Array(duration * rate);
    const path = emit('_'.repeat(45) + 'go' + '_'.repeat(200) + '|' + '_'.repeat(207) + 'now' + '_'.repeat(42));
    const { models } = setup(['go 50 now'], [path]);
    const { chunks } = await models.qwenTranscribe(samples, voice, duration);
    expect(chunks.map(c => c.text)).toEqual(['go', '50', 'now']);
    expectTimes([chunks[0], chunks[2]], [[0.9, 0.94], [9.1, 9.16]]);
    // Today "50" is interpolated over the whole gap, [0.94, 9.10]; its midpoint 5.02 s is more than 0.25 s outside
    // every voice span, so makeTranscript drops it. A fix keeps it.
    expect(wordsOf(chunks, samples, duration, voice)).toEqual(['go', '50', 'now']);
  });
});
