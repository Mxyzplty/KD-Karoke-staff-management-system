// SPDX-License-Identifier: AGPL-3.0-only
// T43: the skip guard for H.264 exports. Cause: Chromium's software H.264 encoder (OpenH264, read at 156.0.8078.4) may skip a
// 16 × 16 block, which then keeps the picture of the frame before. It decides on the SUM of the block's differences
// (svc_base_layer_md.cpp l.1484-1488; the second, "background" skip rule: svc_mode_decision.cpp l.161-255), so one strongly
// wrong colour sample in a still block goes unseen and can stay wrong until the next key frame (5 s).
// Measured on the R10 insert export on S1: every block with a colour error of 8 codes or more was a skipped block (22 of 22 in
// frame 42, 22 of 22 in 43, 17 of 17 in 44). In frame 43 the largest sum of a skipped block was 785; the failing block had 497.
// Fix: when a nearly still block's colour has moved 8 codes or more since the block was last surely coded, its brightness is
// moved by 4 codes for one frame. That adds 1,024 to the sum of a full block. The next frame goes back to the true values, a
// second even change. A frame without such a block is passed on byte for byte.
// Second repair (Author, item 174). The first guard made dark pictures visibly brighter, because it took every block whose colour
// had changed in a cut or a fade for a wrong one. Two rules came in:
// - A block whose brightness changed by RENEW or more since the last frame counts as surely coded: its colours are the new
//   reference and no nudge follows. The encoder's background rule starts only below that number (BackgroundDetection.cpp l.176-182).
//   On S1 it skipped 2 of 2,778 such blocks, neither with a wrong colour. That is a measurement on one clip, not a proof.
// - A block with a black part is nudged down, not up: below black a decoder still shows black, 4 codes above it a visible grey.
// Third repair (28 Dec 2026), found by frame 58 of the 2 s fade in E2 (tests/ui/t11-export.spec.ts): in an almost black picture
// 4 codes on whole blocks took the SSIM down to .9702, limit .98. One rule came in:
// - A nearly black block, every sample 16 to 19 and not all 16, goes down by 16 in one 4 × 4 cell of each 8 × 8 window instead of
//   by 4 everywhere. The sum stays 1,024 and 256 per window, and three quarters of the block keep their true brightness.
// This is a wanted difference from Xapp (Author, item 146), which uses the same browser encoder without it as far as our
// records show. The limits of the design (23 Dec 2026) and of the second repair were never tuned to a test. The rule of the third
// repair did come from a test frame. It was chosen by calculation, among eight, before any browser run with it.
import type { PacketCodec } from './webm';

/** Colour codes one sample must have moved; the block's total change since the last frame must stay under NEARLY_STILL. */
export const COLOUR_MOVED = 8, NEARLY_STILL = 256;
/** Brightness codes of the nudge: up, or down when the block's mean is above BRIGHT or the mean of one of its 8 × 8 windows is
 *  below DARK. Every sample gets the full step, so 16 to 235 can become 12 to 239; a decoder shows those as plain black or white,
 *  and the sum keeps its full 1,024. The exception is a nearly black block, see CELL_NUDGE. */
export const NUDGE = 4, BRIGHT = 231, BLACK = 16, DARK = BLACK + NUDGE;
/** The nudge of a nearly black block, always down: a quarter of the samples take four times the step. 16 to 19 become 0 to 3. */
export const CELL_NUDGE = 4 * NUDGE;
const BLOCK = 16;
/** The sum of the nudge itself on a full block, 1,024. It stays the same for a block that is cut off at the edge: such a block then
 *  counts as surely coded less often, never more often. */
export const RENEW = NUDGE * BLOCK * BLOCK;

/** The difference of the lowest bytes of two numbers. */
const gap = (a: number, b: number) => Math.abs((a & 255) - (b & 255));
/** The differences of bytes 0 and 2 of two words, 0 to 255 each, in the low and the high 16 bits of one number. */
const apart = (a: number, b: number) => {
  // Each half is 256 + a − b, so 1 to 511: it never borrows from the other half, and its bit 8 is clear only when a is below b.
  // Then 256 − (b − a) becomes b − a: flip the low 8 bits and add 1. Otherwise only bit 8 goes.
  const d = (a & 0x00ff00ff | 0x01000100) - (b & 0x00ff00ff), below = ~d >>> 8 & 0x00010001;
  return (d ^ 0x01000100 - below) + below;
};
const TO_BIT_8 = (256 - COLOUR_MOVED) * 0x00010001;
/** Is one of the four bytes of two words COLOUR_MOVED or more apart? With TO_BIT_8 added, such a half is 256 to 503: bit 8 is set. */
const far = (a: number, b: number) => ((apart(a, b) + TO_BIT_8 | apart(a >>> 8, b >>> 8) + TO_BIT_8) & 0x01000100) !== 0;
/** The same memory, four bytes at a time. `bytes` must start at a multiple of 4 in its buffer, as a whole array does. */
const wordsOf = (bytes: Uint8Array) => new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);

/** Changes one frame's I420 bytes in place, just before they go into the VideoFrame. The first call must be a key frame. */
export type SkipGuard = (i420: Uint8Array, keyFrame: boolean) => void;

/** The guard of one export (width and height even), or null when the video is not H.264. */
export function skipGuardFor(packet: PacketCodec, width: number, height: number): SkipGuard | null {
  if (packet !== 'avc') return null;
  const ySize = width * height, cw = width >> 1, ch = height >> 1, cSize = cw * ch;
  const cols = Math.ceil(width / BLOCK), rows = Math.ceil(height / BLOCK);
  // refC: Cb and Cr of each block's last sure coding, at the same places as in the frame (its brightness part is not used).
  // prev: the last frame before its nudge. nudged: the blocks nudged in it.
  const size = ySize + cSize * 2, refC = new Uint8Array(size), prev = new Uint8Array(size), nudged = new Uint8Array(cols * rows);
  const refWords = wordsOf(refC), prevWords = wordsOf(prev);

  // Each loop over a row takes four bytes at once as one word. It takes single bytes up to the first multiple of 4 and where
  // less than a word is left before `end`, so it never touches the next block.
  // Straight: at these widths every row of every block, cut off or not, is made of whole words in all three planes. The four steps
  // that run for many blocks (sameColour, moved, lightChange, keepColour) then go from word to word. The result is the same.
  const straight = width % 8 === 0;
  /** True: every colour of the block is the reference's. It looks only at straight widths, so false can also mean "not known". */
  const sameColour = (words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    if (!straight) return false;
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = ySize + plane * cSize + y * cw;
      for (let k = row + x0 >> 2; k < row + x1 >> 2; k++) if (words[k] !== refWords[k]) return false;
    }
    return true;
  };
  const moved = (i420: Uint8Array, words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = ySize + plane * cSize + y * cw, end = row + x1;
      if (straight) { for (let k = row + x0 >> 2; k < end >> 2; k++) if (far(words[k], refWords[k])) return true; continue; }
      for (let i = row + x0; i < end;) {
        if (i & 3 || i + 4 > end) { if (gap(i420[i], refC[i]) >= COLOUR_MOVED) return true; i++; continue; }
        if (far(words[i >> 2], refWords[i >> 2])) return true;
        i += 4;
      }
    }
    return false;
  };
  /** The total change since the last frame of the bytes from `i` up to `end`. */
  const rowChange = (i420: Uint8Array, words: Uint32Array, i: number, end: number) => {
    let sum = 0;
    while (i < end) {
      if (i & 3 || i + 4 > end) { sum += gap(i420[i], prev[i]); i++; continue; }
      const a = words[i >> 2], b = prevWords[i >> 2];
      if (a !== b) sum += gap(a, b) + gap(a >>> 8, b >>> 8) + gap(a >>> 16, b >>> 16) + gap(a >>> 24, b >>> 24);
      i += 4;
    }
    return sum;
  };
  /** The block's brightness change since the last frame. It stops at RENEW: the exact number does not matter from there on. */
  const lightChange = (i420: Uint8Array, words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0;
    for (let y = 2 * y0; y < 2 * y1 && sum < RENEW; y++) {
      const i = y * width + 2 * x0, end = y * width + 2 * x1;
      if (!straight) { sum += rowChange(i420, words, i, end); continue; }
      // Two sums of one row in one number, 16 bits each: at most 8 × 255.
      let halves = 0;
      for (let k = i >> 2; k < end >> 2; k++) { const a = words[k], b = prevWords[k]; halves += apart(a, b) + apart(a >>> 8, b >>> 8); }
      sum += (halves & 0xffff) + (halves >>> 16);
    }
    return sum;
  };
  const colourChange = (i420: Uint8Array, words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    let sum = 0;
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = ySize + plane * cSize + y * cw;
      sum += rowChange(i420, words, row + x0, row + x1);
    }
    return sum;
  };
  const keepColour = (i420: Uint8Array, words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let plane = 0; plane < 2; plane++) for (let y = y0; y < y1; y++) {
      const row = ySize + plane * cSize + y * cw, end = row + x1;
      if (straight) { for (let k = row + x0 >> 2; k < end >> 2; k++) refWords[k] = words[k]; continue; }
      for (let i = row + x0; i < end;) {
        if (i & 3 || i + 4 > end) { refC[i] = i420[i]; i++; } else { refWords[i >> 2] = words[i >> 2]; i += 4; }
      }
    }
  };
  /** Is the mean of one of the block's four 8 × 8 windows below DARK? A window is cut off at the edge like its block. */
  const darkWindow = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let top = 2 * y0; top < 2 * y1; top += 8) for (let left = 2 * x0; left < 2 * x1; left += 8) {
      const bottom = Math.min(top + 8, 2 * y1), right = Math.min(left + 8, 2 * x1); let sum = 0;
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) sum += i420[y * width + x];
      if (sum < DARK * (bottom - top) * (right - left)) return true;
    }
    return false;
  };
  /** Is every sample of the block from BLACK up to, not including, DARK? A lower one would wrap round with CELL_NUDGE. */
  const allNearBlack = (i420: Uint8Array, x0: number, x1: number, y0: number, y1: number) => {
    for (let y = 2 * y0; y < 2 * y1; y++) for (let i = y * width + 2 * x0, end = y * width + 2 * x1; i < end; i++) if (i420[i] < BLACK || i420[i] >= DARK) return false;
    return true;
  };
  const nudge = (i420: Uint8Array, words: Uint32Array, x0: number, x1: number, y0: number, y1: number) => {
    const samples = 4 * (x1 - x0) * (y1 - y0); let sum = 0;
    for (let y = 2 * y0; y < 2 * y1; y++) {
      // Two sums of one row in one number, 16 bits each: at most 16 × 255.
      let halves = 0;
      for (let i = y * width + 2 * x0, end = y * width + 2 * x1; i < end;) {
        if (i & 3 || i + 4 > end) { halves += i420[i]; i++; continue; }
        const w = words[i >> 2];
        halves += (w & 0x00ff00ff) + (w >>> 8 & 0x00ff00ff); i += 4;
      }
      sum += (halves & 0xffff) + (halves >>> 16);
    }
    // Nearly black. The sum alone rules out most blocks; above BLACK it also says that not every sample is BLACK.
    if (sum > BLACK * samples && sum < DARK * samples && allNearBlack(i420, x0, x1, y0, y1)) {
      // The first 4 × 4 samples of each 8 × 8 window: blocks start at multiples of 16. A window that is cut off at the edge keeps at
      // least a quarter of its samples in the cell, so its sum is never smaller than with NUDGE on every sample.
      for (let y = 2 * y0; y < 2 * y1; y++) for (let x = 2 * x0; x < 2 * x1; x++) if (!(x & 4 || y & 4)) i420[y * width + x] -= CELL_NUDGE;
      return;
    }
    const down = sum > BRIGHT * samples || darkWindow(i420, x0, x1, y0, y1), step = down ? -NUDGE : NUDGE;
    // The step on four bytes at once: add to the low 7 bits of each, which can't carry into the next byte, then put the top bit
    // right. Down is + (256 − NUDGE): its top bit is the flip, the rest is 128 − NUDGE.
    const add = (down ? 128 - NUDGE : NUDGE) * 0x01010101, flip = down ? 0x80808080 | 0 : 0;
    for (let y = 2 * y0; y < 2 * y1; y++) for (let i = y * width + 2 * x0, end = y * width + 2 * x1; i < end;) {
      if (i & 3 || i + 4 > end) { i420[i] += step; i++; continue; }
      const w = words[i >> 2];
      words[i >> 2] = (w & 0x7f7f7f7f) + add ^ w & 0x80808080 ^ flip; i += 4;
    }
  };

  return (i420, keyFrame) => {
    if (keyFrame) { refC.set(i420); prev.set(i420); nudged.fill(0); return; }
    const words = wordsOf(i420);
    let any = false;
    // x0 to y1: the block in colour samples, 8 × 8, clipped at the right and bottom edge.
    for (let by = 0, b = 0; by < rows; by++) for (let bx = 0; bx < cols; bx++, b++) {
      const x0 = bx * 8, x1 = Math.min(cw, x0 + 8), y0 = by * 8, y1 = Math.min(ch, y0 + 8);
      if (nudged[b]) { nudged[b] = 0; keepColour(i420, words, x0, x1, y0, y1); continue; }
      // Equal colours: nothing has moved, and taking them as the reference would write the same values. So the brightness can't matter.
      if (sameColour(words, x0, x1, y0, y1)) continue;
      const light = lightChange(i420, words, x0, x1, y0, y1);
      if (light >= RENEW) { keepColour(i420, words, x0, x1, y0, y1); continue; }
      if (light >= NEARLY_STILL || !moved(i420, words, x0, x1, y0, y1) || light + colourChange(i420, words, x0, x1, y0, y1) >= NEARLY_STILL) continue;
      nudged[b] = 1; any = true; keepColour(i420, words, x0, x1, y0, y1);
    }
    prev.set(i420);
    if (!any) return;
    for (let by = 0, b = 0; by < rows; by++) for (let bx = 0; bx < cols; bx++, b++) {
      if (nudged[b]) nudge(i420, words, bx * 8, Math.min(cw, bx * 8 + 8), by * 8, Math.min(ch, by * 8 + 8));
    }
  };
}
