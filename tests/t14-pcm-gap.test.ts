// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-15: a chunk that starts more than 1 hour after the sound so far is refused in both placements of media/pcm.ts, before any
// memory is taken for the gap. The error has no code, like a failed allocation, so makeProxy gives it ENCODE_FAILED and the import keeps the
// original. The limit is on the gap, never on the track's length. 100 Hz keeps the arrays small.
import { expect, it } from 'vitest';
import { pcmBlocks, wholeTrack } from '../apps/web/src/media/pcm';
import type { PcmChunk } from '../apps/web/src/media/pcm';

const RATE = 100, HOUR = 3600 * RATE;
const chunk = (at: number, frames = RATE, value = 0.5): PcmChunk => ({ at, planes: [new Float32Array(frames).fill(value)] });
const REFUSED = 'RangeError: The audio timestamps jump ahead by more than 60 minutes. (code: none)';
const errorOf = (run: () => unknown) => { try { run(); return 'no throw'; } catch (e) { return `${String(e)} (code: ${(e as { code?: string }).code ?? 'none'})`; } };
/** Every block pcmBlocks hands out, copied at once (they are views), as one track; `total` counts the frames handed out. */
function streamed(chunks: PcmChunk[], length: number) {
  const blocks = pcmBlocks(RATE, 1), pcm = new Float32Array(length);
  let total = 0;
  const take = (out: PcmChunk[]) => { for (const b of out) { pcm.set(b.planes[0], b.at); total += b.planes[0].length; } };
  for (const c of chunks) take(blocks.push(c)!);
  take(blocks.finish());
  return { pcm, total, frames: blocks.frames() };
}

it('T14 F-15: wholeTrack refuses a chunk 2 hours in', () => {
  expect(errorOf(() => wholeTrack([chunk(0), chunk(2 * HOUR)], 1, RATE)), 'after 1 s of sound').toBe(REFUSED);
  expect(errorOf(() => wholeTrack([chunk(2 * HOUR)], 1, RATE)), 'as the first chunk').toBe(REFUSED);
});

it('T14 F-15: pcmBlocks refuses a chunk 2 hours in and keeps its state', () => {
  const blocks = pcmBlocks(RATE, 1);
  blocks.push(chunk(0));
  expect(errorOf(() => blocks.push(chunk(2 * HOUR))), 'after 1 s of sound').toBe(REFUSED);
  expect(blocks.frames(), 'the length after the refusal').toBe(RATE);
  expect(errorOf(() => pcmBlocks(RATE, 1).push(chunk(2 * HOUR))), 'as the first chunk').toBe(REFUSED);
});

it('T14 F-15: a gap of 59 minutes keeps its place', () => {
  const at = RATE + 59 * 60 * RATE, chunks = [chunk(0), chunk(at, RATE, 0.25)], length = at + RATE;
  const whole = wholeTrack(chunks, 1, RATE)[0], blocks = streamed(chunks, length);
  expect([whole.length, blocks.frames, blocks.total]).toEqual([length, length, length]);
  for (const [name, pcm] of [['wholeTrack', whole], ['pcmBlocks', blocks.pcm]] as const)
    expect([pcm[RATE - 1], pcm[RATE], pcm[at - 1], pcm[at]], `${name}: the sound's end, the gap's first and last sample, the sound after it`).toEqual([0.5, 0, 0, 0.25]);
});

it('T14 F-15: a 2-hour recording without a gap passes with its full length', () => {
  const length = 2 * HOUR, chunks = Array.from({ length: length / 1000 }, (_, k) => chunk(k * 1000, 1000));
  const whole = wholeTrack(chunks, 1, RATE)[0], blocks = streamed(chunks, length);
  expect([whole.length, blocks.frames, blocks.total]).toEqual([length, length, length]);
  expect([whole[length - 1], blocks.pcm[length - 1]], 'the last sample').toEqual([0.5, 0.5]);
});
