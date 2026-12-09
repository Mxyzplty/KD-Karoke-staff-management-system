// SPDX-License-Identifier: AGPL-3.0-only
// T16 D47 warm-up priming (apps/web/src/export/prime.ts), the parts that need no browser: Node has no WebCodecs, so a fake
// encoder (one chunk per encode, key when asked or first) and a stub VideoFrame stand in. Oracle:
//   "T16 plan §3 option C, ruling D73 W = 1" = one warm-up frame is encoded before the real frame 0 and its chunk is dropped;
//                     the frame count, the timestamps and the key-frame cadence the caller sees are unchanged by priming
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WARM_UP, primedEncoder } from '../apps/web/src/export/prime';
import type { EncoderClass } from '../apps/web/src/export/prime';

type Meta = { decoderConfig?: { codec: string } } | undefined;
type Chunk = { timestamp: number; type: 'key' | 'delta' };
type Call = { timestamp: number; duration: number | null; keyFrame: boolean | undefined; frame: FakeFrame };

class FakeFrame {
  closed = false;
  constructor(public source: FakeFrame | null, public timestamp: number, public duration: number | null) {}
  close() { this.closed = true; }
}

const calls: Call[] = [];
/** Which encode (by 0-based index) attaches a decoderConfig to its chunk. Default: only the first. */
let configOn: (n: number) => boolean = n => n === 0;

class FakeEncoder {
  n = 0;
  constructor(private init: { output: (c: Chunk, m?: Meta) => void }) {}
  encode(frame: FakeFrame, options?: { keyFrame?: boolean }) {
    const n = this.n++;
    calls.push({ timestamp: frame.timestamp, duration: frame.duration, keyFrame: options?.keyFrame, frame });
    const key = n === 0 || !!options?.keyFrame;
    this.init.output({ timestamp: frame.timestamp, type: key ? 'key' : 'delta' }, configOn(n) ? { decoderConfig: { codec: `cfg${n}` } } : undefined);
  }
}

beforeEach(() => {
  calls.length = 0;
  configOn = n => n === 0;
  // new VideoFrame(frame, { timestamp, duration }) copies the pixels of `frame` under the new timing.
  vi.stubGlobal('VideoFrame', class extends FakeFrame {
    constructor(src: FakeFrame, init: { timestamp: number; duration: number }) { super(src, init.timestamp, init.duration); }
  });
});
afterEach(() => vi.unstubAllGlobals());

const make = (output: (c: Chunk, m?: Meta) => void, warmUp?: number) =>
  primedEncoder({ output, error: () => undefined } as unknown as VideoEncoderInit, warmUp, FakeEncoder as unknown as EncoderClass);

/** The caller as pipeline.ts drives it: timestamps round(ts·1e6), duration round(1e6/fps), key frame at k % round(5·fps) === 0. */
function drive(frames: number, fps: number, startS = 0, warmUp?: number) {
  const out: { chunk: Chunk; meta: Meta }[] = [];
  const encoder = make((chunk, meta) => out.push({ chunk, meta }), warmUp);
  const keyEvery = Math.max(1, Math.round(5 * fps));
  const real: FakeFrame[] = [];
  for (let k = 0; k < frames; k++) {
    const frame = new FakeFrame(null, Math.round((startS + k / fps) * 1e6), Math.round(1e6 / fps));
    real.push(frame);
    encoder.encode(frame as unknown as VideoFrame, { keyFrame: k % keyEvery === 0 });
    frame.close();
  }
  return { out, real, keyEvery };
}

describe('T16 D47 warm-up priming (oracle: T16 plan §3 option C, ruling D73 W = 1)', () => {
  it('the default is W = 1: one warm-up encode before the real frame 0, one duration earlier, and the copy is closed', () => {
    expect(WARM_UP).toBe(1);
    const { real } = drive(1, 30);
    expect(calls).toHaveLength(2);
    const [warm, first] = calls, d = Math.round(1e6 / 30);
    expect(warm.timestamp).toBe(real[0].timestamp - d);
    expect(warm.duration).toBe(d);
    expect(warm.frame).not.toBe(real[0]);
    expect(warm.frame.source).toBe(real[0]);
    expect(warm.frame.closed).toBe(true);
    expect(first.frame).toBe(real[0]);
    expect(first.timestamp).toBe(real[0].timestamp);
    expect(first.keyFrame).toBe(true);
  });

  it('later frames are encoded once each, with the caller options untouched', () => {
    drive(5, 30);
    expect(calls).toHaveLength(6);
    expect(calls.slice(2).map(c => c.keyFrame)).toEqual([false, false, false, false]);
  });

  for (const frames of [3, 12, 360]) {
    it(`a ${frames}-frame export at 30 fps: exactly ${frames} chunks, the real timestamps in order, key frames at k % 150 === 0, none before frame 0`, () => {
      const { out, real, keyEvery } = drive(frames, 30);
      expect(keyEvery).toBe(150);
      expect(out).toHaveLength(frames);
      expect(out.map(o => o.chunk.timestamp)).toEqual(real.map(f => f.timestamp));
      expect(out.map(o => Math.round(o.chunk.timestamp * 30 / 1e6))).toEqual(Array.from({ length: frames }, (_, k) => k));
      expect(out[0].chunk.type).toBe('key');
      const keys = out.map((o, k) => o.chunk.type === 'key' ? k : -1).filter(k => k >= 0);
      expect(keys).toEqual(Array.from({ length: frames }, (_, k) => k).filter(k => k % 150 === 0));
      expect(out.every(o => o.chunk.timestamp >= real[0].timestamp)).toBe(true);
    });
  }

  it('a 360-frame export has key frames at exactly 0, 150 and 300', () => {
    const { out } = drive(360, 30);
    expect(out.flatMap((o, k) => o.chunk.type === 'key' ? [k] : [])).toEqual([0, 150, 300]);
  });

  it('a start at 2 s works the same: the warm-up sits one duration before it and the output starts at 2 s', () => {
    const { out, real } = drive(12, 30, 2);
    expect(real[0].timestamp).toBe(2_000_000);
    expect(calls[0].timestamp).toBe(2_000_000 - Math.round(1e6 / 30));
    expect(out).toHaveLength(12);
    expect(out.map(o => o.chunk.timestamp)).toEqual(real.map(f => f.timestamp));
    expect(out[0].chunk.type).toBe('key');
  });

  it('a first frame at 0 gives a warm-up copy at a negative timestamp, and nothing negative reaches the caller', () => {
    const { out } = drive(3, 30);
    expect(calls[0].timestamp).toBeLessThan(0);
    expect(out.every(o => o.chunk.timestamp >= 0)).toBe(true);
  });

  describe('decoderConfig', () => {
    it('only the warm-up chunk carries it: the first kept chunk gets it, later chunks stay without', () => {
      const { out } = drive(4, 30);
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg0' });
      expect(out.slice(1).map(o => o.meta)).toEqual([undefined, undefined, undefined]);
    });

    it("the real key chunk's own config wins over the warm-up's", () => {
      configOn = n => n <= 1;
      const { out } = drive(3, 30);
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg1' });
      expect(out[1].meta).toBeUndefined();
    });

    it('a config carried once is not repeated on the following chunks', () => {
      const { out } = drive(6, 30);
      expect(out.filter(o => o.meta?.decoderConfig)).toHaveLength(1);
    });

    it('a config on a later real chunk passes through untouched', () => {
      configOn = n => n === 0 || n === 4;
      const { out } = drive(5, 30);
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg0' });
      expect(out[3].meta?.decoderConfig).toEqual({ codec: 'cfg4' });
    });
  });

  describe('W = 0', () => {
    it('passes everything straight through: no extra encode, options unchanged, config unchanged', () => {
      const { out, real } = drive(4, 30, 0, 0);
      expect(calls).toHaveLength(4);
      expect(calls.map(c => c.frame)).toEqual(real);
      expect(calls.map(c => c.keyFrame)).toEqual([true, false, false, false]);
      expect(out).toHaveLength(4);
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg0' });
    });

    it('does not force a key frame on the first frame', () => {
      const out: Chunk[] = [];
      const encoder = make(c => out.push(c), 0);
      encoder.encode(new FakeFrame(null, 0, 33333) as unknown as VideoFrame, { keyFrame: false });
      expect(calls[0].keyFrame).toBe(false);
    });
  });

  describe('larger W', () => {
    it('W = 3: three warm-ups at start − 3d, − 2d, − d; the first is a key frame; all closed; all dropped', () => {
      const d = Math.round(1e6 / 30);
      const { out, real } = drive(4, 30, 1, 3);
      expect(calls).toHaveLength(3 + 4);
      expect(calls.slice(0, 3).map(c => c.timestamp)).toEqual([real[0].timestamp - 3 * d, real[0].timestamp - 2 * d, real[0].timestamp - d]);
      expect(calls.slice(0, 3).map(c => c.keyFrame)).toEqual([true, false, false]);
      expect(calls.slice(0, 3).every(c => c.frame.closed && c.frame.source === real[0])).toBe(true);
      expect(calls[3].keyFrame).toBe(true);
      expect(out.map(o => o.chunk.timestamp)).toEqual(real.map(f => f.timestamp));
      expect(out[0].chunk.type).toBe('key');
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg0' });
    });

    it('W = 3: a config carried by a later warm-up chunk replaces an earlier one', () => {
      configOn = n => n === 0 || n === 2;
      const { out } = drive(2, 30, 1, 3);
      expect(out[0].meta?.decoderConfig).toEqual({ codec: 'cfg2' });
    });
  });

  it('a frame without a duration falls back to a step of 1 µs', () => {
    const encoder = make(() => undefined);
    encoder.encode(new FakeFrame(null, 500, null) as unknown as VideoFrame);
    expect(calls[0].timestamp).toBe(499);
    expect(calls[0].duration).toBe(1);
  });
});
