// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-10 (second review): where media/libav.ts puts a decoded audio frame, from timestamps only (no media file, no WASM; mediabunny is
// mocked because libav.ts imports decode.ts). The laced Matroska times follow FFmpeg n9.0's estimate as the review read it from its source.
import { expect, it, vi } from 'vitest';
import { audioFrameAt } from '../apps/web/src/media/libav';

vi.mock('@mediabunny/ac3', () => ({ registerAc3Decoder: () => undefined }));
vi.mock('mediabunny', () => {
  const stub = class {};
  return { ALL_FORMATS: [], AudioSampleSink: stub, BlobSource: stub, EncodedPacketSink: stub, Input: stub, VideoSampleSink: stub };
});

const RATE = 44_100, TB = 1 / 1000, FRAME = 1024;
/** A decoded frame whose timestamp is `pts` ticks of 1 ms. */
const frame = (pts?: number, ptshi = 0) => ({ data: [], format: 8, sample_rate: RATE, nb_samples: FRAME, pts, ptshi });

it('T14 audit F-10: laced Matroska AAC at 44.1 kHz, 8 frames per block, stays continuous', () => {
  // A block's time is rounded to 1 ms, its duration (185.76 ms) is cut to 185, and lace i is estimated at i × 185 / 8 into it, cut to 1 ms.
  let next = 0, wrong = 'none';
  for (let k = 0; k < 200 && wrong === 'none'; k++) {
    const block = Math.floor(k / 8), pts = Math.round(block * 8 * FRAME / RATE * 1000) + Math.floor((k % 8) * 185 / 8);
    const at = audioFrameAt(frame(pts), TB, next);
    if (at !== k * FRAME) wrong = `frame ${k} (${pts} ms) starts at ${at}, not ${k * FRAME}`;
    next = at + FRAME;
  }
  expect(wrong, 'the first frame in the wrong place').toBe('none');
});

it('T14 audit F-10: a gap of 10 ms keeps its place, and a frame without a timestamp follows the one before it', () => {
  // The first frame ends at sample 1024 (23.2 ms); the next one says 33 ms = sample 1455.
  expect(audioFrameAt(frame(33), TB, FRAME), 'after the gap').toBe(1455);
  expect(audioFrameAt(frame(), TB, FRAME), 'no timestamp').toBe(FRAME);
  expect(audioFrameAt(frame(0, -0x80000000), TB, FRAME), 'AV_NOPTS_VALUE').toBe(FRAME);
});
