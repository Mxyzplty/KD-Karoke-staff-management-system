// SPDX-License-Identifier: AGPL-3.0-only
// Decoded audio chunks → planar PCM (audit F-06, ING-10). The one home of decodeAudio's placement rules (decode.ts:100-102
// at 769eabf): priming before frame 0 is dropped, gaps stay zero, a later chunk overwrites an earlier one sample by sample,
// a chunk with fewer planes leaves the higher channels as they were, and the track ends at the furthest frame written.
// A gap of more than MAX_GAP_S is refused (audit F-15). Pure: no browser imports.

/** Decoded samples from track frame `at` (negative: priming), one plane per channel the decoder gave. */
export type PcmChunk = { at: number; planes: Float32Array[] };
/** Finished planar PCM from track frame `at`, one plane per track channel. Views: valid until the next push or finish. */
export type PcmBlock = { at: number; planes: Float32Array[] };

/** The longest gap, in seconds: it costs at most what a 1-hour recording costs, and a shorter limit would refuse real files (cuts from a live stream). */
const MAX_GAP_S = 3600;
const chunkEnd = (c: PcmChunk) => c.at + c.planes[0].length;
/** Refuses a chunk that starts more than MAX_GAP_S after `end`, the end of the sound so far. No code, like a failed allocation: the import then keeps the original. */
function checkGap(c: PcmChunk, end: number, rate: number) {
  if (c.at - end > MAX_GAP_S * rate) throw new RangeError(`The audio timestamps jump ahead by more than ${MAX_GAP_S / 60} minutes.`);
}
/** Writes chunk `c` into planar PCM whose index 0 is track frame `base`. */
function place(pcm: Float32Array[], base: number, c: PcmChunk) {
  c.planes.forEach((p, k) => { const skip = Math.max(0, -c.at); if (skip < p.length) pcm[k].set(p.subarray(skip), Math.max(0, c.at) - base); });
}

/** The whole track at once (decodeAudio's result for T19's callers): every chunk kept, placed once the length is known. */
export function wholeTrack(chunks: PcmChunk[], channels: number, rate: number): Float32Array[] {
  let total = 0; for (const c of chunks) { checkGap(c, total, rate); total = Math.max(total, chunkEnd(c)); }
  const pcm = Array.from({ length: channels }, () => new Float32Array(total));
  for (const c of chunks) place(pcm, 0, c);
  return pcm;
}

/**
 * The same rules streamed into finished 1 s blocks (`rate` frames, the last one shorter, so block k starts at frame k × rate
 * as the proxy's slicing did, work.ts:171 at 769eabf). A block is finished once the newest chunk starts at least 1 s past its
 * end, so a chunk starting at most 1 s before the newest one writes only unfinished frames and every block equals the
 * whole track's frames. A chunk starting further back makes `push` return null and changes nothing (Q-A (a): the caller
 * rebuilds from the whole track). Working set per channel: at most about twice (2 s plus one chunk and the gap before it), whatever the track's length.
 */
export function pcmBlocks(rate: number, channels: number) {
  let win = Array.from({ length: channels }, () => new Float32Array(3 * rate));
  let base = 0, sent = 0, newest = -Infinity, frames = 0; // win[k][0] is frame `base`; the `sent` frames at its front are handed out
  const block = (at: number, n: number): PcmBlock => ({ at, planes: win.map(w => w.subarray(at - base, at - base + n)) });
  return {
    /** The furthest frame written so far: the track's length once every chunk is pushed. */
    frames: () => frames,
    push(c: PcmChunk): PcmBlock[] | null {
      if (c.at < newest - rate) return null;
      checkGap(c, frames, rate);
      if (sent) {
        // Drop the blocks handed out last time; beyond `frames` the buffer stays zero (gaps).
        const kept = frames - base; for (const w of win) { w.copyWithin(0, sent, kept); w.fill(0, kept - sent, kept); }
        base += sent; sent = 0;
      }
      newest = Math.max(newest, c.at); frames = Math.max(frames, chunkEnd(c));
      if (channels && frames - base > win[0].length) {
        const size = Math.max(2 * win[0].length, frames - base);
        win = win.map(w => { const grown = new Float32Array(size); grown.set(w); return grown; });
      }
      place(win, base, c);
      const out: PcmBlock[] = [];
      for (let at = base; at + 2 * rate <= newest; at += rate) out.push(block(at, rate));
      sent = out.length * rate;
      return out;
    },
    /** The unfinished rest, once the decoder is done. */
    finish(): PcmBlock[] {
      const out: PcmBlock[] = [];
      for (let at = base + sent; at < frames; at += rate) out.push(block(at, Math.min(rate, frames - at)));
      return out;
    },
  };
}
