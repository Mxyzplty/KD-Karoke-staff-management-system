// SPDX-License-Identifier: AGPL-3.0-only
// T13 range-export flush (export/audio.ts mixStage, the range's `after` field). Oracle: the written spec, findings §7 l.109:
// output frame k has the window k … k + L, and "the final flush feeds L silent frames to release the frames still held"
// (L = 240 at 48 kHz, limiter.ts:16). So past the export's end E the limiter's lookahead is silence, not the timeline's
// audio after the range. renderAudio is not the oracle here: it reads past the range as the export does today.
// Fixtures: our own constant levels (DC) through t13-support, so every peak is known exactly; source frame = timeline frame
// (trim 0, rate 1). Calls have the pipeline's shapes (feedAudio: startMs from 0, `after` = export frames after the call).
// R1–R3 are red until the stage honours `after`; G1–G2 guard what must not change (a whole-timeline call, a chunk join).
import { describe, expect, it } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { Limiter } from '../apps/web/src/audio/limiter';
import { mixFrames } from '../apps/web/src/audio/mix';
import type { Stereo } from '../apps/web/src/audio/mix';
import { mixStage, SAMPLE_RATE } from '../apps/web/src/export/audio';
import type { AudioStage } from '../apps/web/src/export/audio';
import { mkClip, mkDoc, mkTrack, peak, synthSource } from './t13-support';
import type { Signal } from './t13-support';

const CEILING = 10 ** (-1 / 20), L = new Limiter(SAMPLE_RATE).look;
const mismatches = (a: Float32Array, b: Float32Array) => { let n = 0; for (let i = 0; i < Math.max(a.length, b.length); i++) if (a[i] !== b[i]) n++; return n; };
/** A constant level, with [from, to, level] spans in source frames. */
const levels = (base: number, spans: [number, number, number][]): Signal => f => { for (const [a, b, v] of spans) if (f >= a && f < b) return v; return base; };
const fixture = (toMs: number, signal: Signal) => ({ doc: mkDoc([mkTrack('a1')], [mkClip('c1', 'a1', 0, toMs)]), source: synthSource({ c1: signal }, 4) });
/** One stage call. `after` goes through a variable, not a fresh object literal, so this type-checks on today's AudioStage. */
const call = async (stage: AudioStage, doc: ProjectDocument, startMs: number, frames: number, after?: number): Promise<Stereo> => {
  const r = after === undefined ? { startMs, frames } : { startMs, frames, after };
  return (await stage(doc, r)).data;
};
const join = (parts: Stereo[]): Stereo => ([0, 1] as const).map(ch => {
  const out = new Float32Array(parts.reduce((n, p) => n + p[ch].length, 0)); let at = 0;
  for (const p of parts) { out.set(p[ch], at); at += p[ch].length; }
  return out;
}) as Stereo;
/** The rule's one pass: the mix of [0, E), then L silent frames, through one fresh limiter. */
async function onePass(doc: ProjectDocument, source: ReturnType<typeof synthSource>, E: number): Promise<Stereo> {
  const [l, r] = await mixFrames(doc, 0, E, { source }), left = new Float32Array(E + L), right = new Float32Array(E + L);
  left.set(l); right.set(r);
  new Limiter(SAMPLE_RATE).process(left, right, E);
  return [left.slice(0, E), right.slice(0, E)];
}
const loud = (x: Stereo) => Math.max(peak(x[0]), peak(x[1]));

describe('T13 range-export flush (written-spec: findings §7 l.109, the final flush; past the export end the lookahead is silence)', () => {
  it('R1 single call: a range under the ceiling followed by loud audio is exported unlimited, bit for bit', async () => {
    const { doc, source } = fixture(2000, levels(0.5, [[48000, Infinity, 4]])), E = 48000;
    const raw = await mixFrames(doc, 0, E, { source });
    expect(loud(raw), 'guard: the range itself is under the ceiling').toBeLessThan(CEILING);
    expect(loud(await mixFrames(doc, E, L, { source })), 'guard: the audio after E is above the ceiling').toBeGreaterThan(CEILING);
    const out = await call(mixStage(source), doc, 0, E, 0);
    for (const ch of [0, 1] as const) { expect(out[ch]).toHaveLength(E); expect(mismatches(out[ch], raw[ch]), `channel ${ch}: frames that differ from the raw mix`).toBe(0); }
  });
  it('R2 short final chunk: the call before a final chunk shorter than L also sees silence past E', async () => {
    const { doc, source } = fixture(2000, levels(0.5, [[48100, Infinity, 4]])), E = 48100;
    const raw = await mixFrames(doc, 0, E, { source });
    expect(loud(raw), 'guard: the range itself is under the ceiling').toBeLessThan(CEILING);
    expect(loud(await mixFrames(doc, E, L, { source })), 'guard: the audio after E is above the ceiling').toBeGreaterThan(CEILING);
    const s = mixStage(source), out = join([await call(s, doc, 0, 48000, 100), await call(s, doc, 1000, 100, 0)]);
    for (const ch of [0, 1] as const) { expect(out[ch]).toHaveLength(E); expect(mismatches(out[ch], raw[ch]), `channel ${ch}: frames that differ from the raw mix`).toBe(0); }
  });
  it('R3 the in-export lookahead is kept: frames before E stay real in the earlier call, frames past E are silence in both', async () => {
    const { doc, source } = fixture(2000, levels(0.5, [[48020, 48060, 2], [48100, Infinity, 40]])), E = 48100;
    const raw = await mixFrames(doc, 0, E, { source });
    expect(loud(raw), 'guard: the in-range burst engages the limiter').toBeGreaterThan(CEILING);
    expect(loud(await mixFrames(doc, E, L, { source })), 'guard: the audio after E is above the ceiling').toBeGreaterThan(CEILING);
    const oracle = await onePass(doc, source, E);
    const s = mixStage(source), out = join([await call(s, doc, 0, 48000, 100), await call(s, doc, 1000, 100, 0)]);
    for (const ch of [0, 1] as const) { expect(out[ch]).toHaveLength(E); expect(mismatches(out[ch], oracle[ch]), `channel ${ch}: frames that differ from the one-pass rule`).toBe(0); }
  });
  it('G1 guard: a whole-timeline call (nothing sounds after E) is the same with and without after: 0', async () => {
    const { doc, source } = fixture(1000, levels(0.5, [[47800, 47900, 4]])), E = 48000;
    expect(loud(await mixFrames(doc, 0, E, { source })), 'guard: the limiter engages').toBeGreaterThan(CEILING);
    expect(loud(await mixFrames(doc, E, L, { source })), 'guard: nothing sounds after E').toBe(0);
    const plain = await call(mixStage(source), doc, 0, E), flushed = await call(mixStage(source), doc, 0, E, 0);
    for (const ch of [0, 1] as const) expect(mismatches(flushed[ch], plain[ch]), `channel ${ch}`).toBe(0);
  });
  it('G2 guard: a chunk join with after ≥ L is the same as without, and both equal the one-pass rule', async () => {
    const { doc, source } = fixture(2000, levels(0.5, [[47950, 48050, 4]])), E = 96000;
    expect(loud(await mixFrames(doc, 0, E, { source })), 'guard: the limiter engages across the join').toBeGreaterThan(CEILING);
    const a = mixStage(source), b = mixStage(source);
    const flushed = join([await call(a, doc, 0, 48000, 48000), await call(a, doc, 1000, 48000, 0)]);
    const plain = join([await call(b, doc, 0, 48000), await call(b, doc, 1000, 48000)]);
    const oracle = await onePass(doc, source, E);
    for (const ch of [0, 1] as const) {
      expect(mismatches(flushed[ch], plain[ch]), `channel ${ch}: with vs without after`).toBe(0);
      expect(mismatches(plain[ch], oracle[ch]), `channel ${ch}: vs the one-pass rule`).toBe(0);
    }
  });
});
