// SPDX-License-Identifier: AGPL-3.0-only
// T44 one-frame export, the AAC flush padding (export/pipeline.ts aacPadding). No vitest reaches the encoder (feedAudio needs
// the browser's encoders; tests/t13-range-flush-wiring.test.ts), so this pins only the arithmetic. Oracles: the stored AAC
// packet rule, a track lasts ceil(samples / 1024) x 1024 / 48000 s (our G-02 exports, audio - video 5.333 ms); A14, 0 <= audio
// end - video end < 21.4 ms (Xapp reference compares l.3457); the sample count round(frames / fps x 48000) (pipeline.ts
// runExport); and the encoder minimum, 2048 samples entered before a flush (Chromium media/gpu/windows/mf_audio_encoder.cc
// kMinSamplesForFlush, read 19 Dec; lane C's c2 plan §3). Not red-first: the function is new; the red is the c1 spec.
import { describe, expect, it } from 'vitest';
import { AAC_FLUSH_SAMPLES, AAC_FRAME, aacPadding } from '../apps/web/src/export/pipeline';

const RATE = 48000, A14 = 0.0214;
const samples = (frames: number, fps: number) => Math.round(frames / fps * RATE);
const packets = (fed: number) => Math.ceil(fed / AAC_FRAME);
/** Audio end - video end in seconds, with the padding fed. */
const gap = (frames: number, fps: number) => {
  const n = samples(frames, fps);
  return packets(n + aacPadding(n)) * AAC_FRAME / RATE - frames / fps;
};

describe('T44 AAC flush padding (lane C c2 plan §2-§4)', () => {
  it('P0 the constants: one AAC packet is 1024 samples; the flush needs two', () => {
    expect([AAC_FRAME, AAC_FLUSH_SAMPLES]).toEqual([1024, 2048]);
  });

  it('P1 cases A (1 frame at 30 fps) and D (2 frames at 60 fps): 1600 samples, padding 448, total 2048', () => {
    expect([samples(1, 30), samples(2, 60)]).toEqual([1600, 1600]);
    expect(aacPadding(1600)).toBe(448);
    expect(1600 + aacPadding(1600)).toBe(AAC_FLUSH_SAMPLES);
  });

  it('P2 A14 for A and D: 2 packets, audio end 42.667 ms, gap 9.333 ms', () => {
    expect(packets(2048)).toBe(2);
    expect(2048 / RATE).toBeCloseTo(0.042667, 6);
    for (const [frames, fps] of [[1, 30], [2, 60]] as const) {
      const g = gap(frames, fps);
      expect(g, `${frames} frame(s) at ${fps} fps`).toBeCloseTo(0.009333, 6);
      expect(g >= 0 && g < A14, `${frames} frame(s) at ${fps} fps inside A14`).toBe(true);
    }
  });

  it('P3 the cap: 3 packets give a 30.667 ms gap, outside A14, so 2048 is the most A and D may be fed', () => {
    const g = 3 * AAC_FRAME / RATE - 1 / 30;
    expect(g).toBeCloseTo(0.030667, 6);
    expect(g >= A14).toBe(true);
  });

  it('P4 other short exports: 1602, 1920, 2000 samples get 446, 128, 48, each inside A14', () => {
    for (const [frames, fps, n, pad, want] of [[1, 30000 / 1001, 1602, 446, 0.0093], [1, 25, 1920, 128, 0.002667], [1, 24, 2000, 48, 0.001]] as const) {
      expect(samples(frames, fps), `1 frame at ${fps} fps`).toBe(n);
      expect(aacPadding(n), `padding for ${n}`).toBe(pad);
      const g = gap(frames, fps);
      expect(g, `gap for ${n}`).toBeCloseTo(want, 6);
      expect(g >= 0 && g < A14, `${n} inside A14`).toBe(true);
    }
  });

  it('P5 1024 samples or fewer are left as they are (lane A Q2 (a))', () => {
    for (const n of [0, 1, 800, 1024]) expect(aacPadding(n), `${n}`).toBe(0);
  });

  it('P6 2048 samples or more are left as they are', () => {
    for (const n of [2048, 2049, 17_600, 480_000]) expect(aacPadding(n), `${n}`).toBe(0);
  });

  it('P7 for every n in 0..2048: no padding outside 1025..2047; inside, total 2048 and the packet count never changes', () => {
    for (let n = 0; n <= 2048; n++) {
      const pad = aacPadding(n);
      if (n <= AAC_FRAME || n === AAC_FLUSH_SAMPLES) { expect(pad, `${n}`).toBe(0); continue; }
      expect(n + pad, `${n}`).toBe(AAC_FLUSH_SAMPLES);
      expect([packets(n), packets(n + pad)], `${n}`).toEqual([2, 2]);
    }
  });
});
