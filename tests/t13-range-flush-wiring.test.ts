// SPDX-License-Identifier: AGPL-3.0-only
// T13 range-export flush, the wiring (export/pipeline.ts feedAudio, l.162-163). No vitest reaches feedAudio (it needs the
// browser's encoders), so the range each audio-stage call receives is a pure exported function of the pipeline,
// stageRange(baseMs, pcmStart, totalAudio, chunkFrames, ranged), called at l.163. Oracle: the written spec (findings §7
// l.109, the final flush) with lane A's calls (29 Nov): a range export passes `after` = the export's frames after the call,
// in every call, so the call before a final chunk shorter than L knows where E is; a whole-timeline export passes no
// `after`; startMs and frames are today's arithmetic, bit for bit.
import { describe, expect, it } from 'vitest';
import { Limiter } from '../apps/web/src/audio/limiter';
import { CHUNK_S, SAMPLE_RATE } from '../apps/web/src/export/audio';
import * as pipeline from '../apps/web/src/export/pipeline';

type Call = { startMs: number; frames: number; after?: number };
/** feedAudio's loop: each call starts where the last one ended. */
function calls(baseMs: number, totalAudio: number, chunkFrames: number, ranged: boolean): Call[] {
  const out: Call[] = [];
  for (let pcmStart = 0; pcmStart < totalAudio;) {
    const r: Call = pipeline.stageRange(baseMs, pcmStart, totalAudio, chunkFrames, ranged);
    expect(r.frames, `frames at ${pcmStart}`).toBeGreaterThan(0);
    out.push(r); pcmStart += r.frames;
  }
  return out;
}
/** Today's startMs (pipeline.ts:163), the expression the call must keep. */
const startOf = (baseMs: number, pcmStart: number) => baseMs + pcmStart / SAMPLE_RATE * 1000;

describe('T13 range-export flush wiring (written-spec: findings §7 l.109; lane A calls 1-4)', () => {
  it('W1 stageRange: a range export passes after = frames left after each call, the short-final-chunk case included; a whole timeline passes none', () => {
    const look = new Limiter(SAMPLE_RATE).look, chunk = CHUNK_S * SAMPLE_RATE, baseMs = 1001 / 30;
    // One call (range ≤ 300 s): after 0.
    const one = calls(baseMs, 48000, 48000, true);
    expect(one).toHaveLength(1);
    expect(one[0].startMs).toBe(startOf(baseMs, 0));
    expect([one[0].frames, one[0].after]).toEqual([48000, 0]);
    // Chunked: fps 30000/1001, 61 139 frames → round(61139 × 1601.6) = 97 920 222 = 17 × 5 760 000 + 222. The final call has
    // 222 < L frames, so call 17 (index 16) looks 18 frames past E: it must get after = 222.
    const total = 97_920_222, many = calls(baseMs, total, chunk, true);
    expect(many).toHaveLength(18);
    many.forEach((r, k) => {
      expect(r.startMs, `call ${k} startMs`).toBe(startOf(baseMs, k * chunk));
      expect(r.frames, `call ${k} frames`).toBe(k < 17 ? chunk : 222);
      expect(r.after, `call ${k} after`).toBe(total - k * chunk - r.frames);
    });
    expect(many[16].after).toBe(222);
    expect(many[16].after! < look && many[16].after! > 0, 'the call before the short final chunk has fewer than L export frames after it').toBe(true);
    expect(many[17].after).toBe(0);
    // Whole timeline (lane A call 2): no after, startMs and frames as today.
    for (const [t, c] of [[96000, 96000], [total, chunk]] as const) {
      const whole = calls(baseMs, t, c, false);
      expect(whole).toHaveLength(Math.ceil(t / c));
      whole.forEach((r, k) => {
        expect(r.startMs, `whole ${t}: call ${k} startMs`).toBe(startOf(baseMs, k * c));
        expect(r.frames, `whole ${t}: call ${k} frames`).toBe(Math.min(c, t - k * c));
        expect(r.after, `whole ${t}: call ${k} after`).toBeUndefined();
      });
    }
  });
});
