// SPDX-License-Identifier: AGPL-3.0-only
// T16 D47 priming, review r1 (apps/web/src/export/prime.ts). W15's heavy calls in headed GPU Chromium failed 8/8 at frame 0: the
// hardware H.264 encoder returned the warm-up chunk's negative timestamp wrapped to unsigned 100-ns units, so the muxer saw
// "Got 0s, but largest timestamp is 1844674407370.9333s" (2^64 × 100 ns ≈ 1844674407370.9552 s, minus the ≈ 22 ms warm-up offset).
// Oracle: lane A's GO conditions (via lane C, 15 Nov), typed here as literals:
//   1. at most W chunks are dropped (D73: W = 1), by output order, never by the timestamp's sign;
//   2. the first kept chunk is a key chunk at the real frame 0's timestamp (within half a frame), else the export fails with a coded
//      error through the encoder's error path (init.error → pipeline.ts encoderError → ENCODE_ERROR, error codes §12 row
//      "encoder errors"); no chunk is passed on after that, so no file is written without frame 0;
//   3. the real frame 0's key chunk never arriving (seen at flush) fails the same way.
// Node has no WebCodecs: a fake encoder (one chunk per encode, in input order, as Chromium's encoders with lag 0) stands in.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { primedEncoder } from '../apps/web/src/export/prime';
import type { EncoderClass } from '../apps/web/src/export/prime';
import { encoderError } from '../apps/web/src/export/pipeline';

type Chunk = { timestamp: number; type: 'key' | 'delta' };
type Mode = 'exact' | 'wrap' | 'skipWarmUp' | 'deltaFirst' | 'extraBefore' | 'never';
class FakeFrame {
  constructor(public timestamp: number, public duration: number | null) {}
  close() {}
}
/** 2^64 × 100 ns in µs: a negative 100-ns timestamp read back as unsigned (the observed W15 value). */
const WRAP_US = 2 ** 64 / 10;
let mode: Mode = 'exact';
class FakeEncoder {
  n = 0;
  constructor(private init: { output: (c: Chunk, m?: { decoderConfig?: { codec: string } }) => void }) {}
  encode(frame: FakeFrame, options?: { keyFrame?: boolean }) {
    const n = this.n++, warm = frame.timestamp < 0, key = n === 0 || !!options?.keyFrame;
    if (mode === 'skipWarmUp' && warm) return;
    if (mode === 'never' && !warm) return;
    if (mode === 'extraBefore' && n === 1) this.init.output({ timestamp: frame.timestamp - 1, type: 'delta' });
    const timestamp = mode === 'wrap' && warm ? WRAP_US + frame.timestamp : frame.timestamp;
    const type = mode === 'deltaFirst' && n === 1 ? 'delta' : key ? 'key' : 'delta';
    this.init.output({ timestamp, type }, n === 0 ? { decoderConfig: { codec: 'cfg0' } } : undefined);
  }
  async flush() {}
}
beforeEach(() => {
  vi.stubGlobal('VideoFrame', class extends FakeFrame { constructor(src: FakeFrame, init: { timestamp: number; duration: number }) { super(init.timestamp, init.duration); void src; } });
});
afterEach(() => { vi.unstubAllGlobals(); mode = 'exact'; });

/** Drives 3 frames at 30 fps from 0, as pipeline.ts does, then flushes. */
async function run(m: Mode, frames = 3) {
  mode = m;
  const out: Chunk[] = [], errors: Error[] = [];
  const encoder = primedEncoder({ output: (c: Chunk) => out.push(c), error: (e: Error) => errors.push(e) } as unknown as VideoEncoderInit, 1, FakeEncoder as unknown as EncoderClass);
  for (let k = 0; k < frames; k++) encoder.encode(new FakeFrame(Math.round(k / 30 * 1e6), Math.round(1e6 / 30)) as unknown as VideoFrame, { keyFrame: k === 0 });
  await encoder.flush();
  return { out, errors };
}
const REAL = [0, 33333, 66667];

describe('r1 prime.ts: the warm-up chunk is dropped by output order, at most W = 1', () => {
  it('hardware path (W15): the warm-up timestamp comes back wrapped to unsigned 100-ns units; it is still dropped and frame 0 is the first chunk', async () => {
    const { out, errors } = await run('wrap');
    expect(out.map(c => c.timestamp)).toEqual(REAL);
    expect(out[0].type).toBe('key');
    expect(errors).toEqual([]);
  });
  it('software path: an exact negative warm-up timestamp is still dropped', async () => {
    const { out, errors } = await run('exact');
    expect(out.map(c => c.timestamp)).toEqual(REAL);
    expect(out[0].type).toBe('key');
    expect(errors).toEqual([]);
  });
  it('an encoder that outputs no warm-up chunk: nothing is dropped, frame 0 is kept (never drop the real frame)', async () => {
    const { out, errors } = await run('skipWarmUp');
    expect(out.map(c => c.timestamp)).toEqual(REAL);
    expect(errors).toEqual([]);
  });
});

describe('r1 prime.ts: no silent loss; a missing, late or non-key frame 0 fails the export (ENCODE_ERROR)', () => {
  const expectFailed = (r: { out: Chunk[]; errors: Error[] }) => {
    expect(r.out, 'nothing is passed on, so no file without frame 0').toEqual([]);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0].message).toMatch(/warm-up/i);
    expect(encoderError(r.errors[0]).code).toBe('ENCODE_ERROR');
  };
  it('frame 0 arrives late (one more chunk before it): fails, and no second chunk is dropped', async () => {
    expectFailed(await run('extraBefore'));
  });
  it('frame 0 comes out as a delta chunk: fails', async () => {
    expectFailed(await run('deltaFirst'));
  });
  it('frame 0 never comes out (only the warm-up chunk, then flush): fails at flush', async () => {
    expectFailed(await run('never'));
  });
  it('a 1-frame export whose frame 0 never comes out: fails at flush', async () => {
    expectFailed(await run('never', 1));
  });
});
