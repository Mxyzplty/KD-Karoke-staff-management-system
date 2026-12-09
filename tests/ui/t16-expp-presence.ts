// SPDX-License-Identifier: AGPL-3.0-only
// EX-P11's caption presence: called by the tsx child tests/ui/t16-expp-measure.ts ('boxes' mode); vitest imports it too (Playwright's
// loader cannot import parity/t16-ot6-export, see the child's l.2–3).
// Presence is D135's joined check under D143 (Author 27 Nov 20:12, item 1; D135, D138, as D138 did for #8): compareFrames' caption-frames
// failures of our export compared with itself (ours on both sides), per caption id, the frames where the box presence differs from its
// window [shown[0], shown[1]]. EX-P11 reads only the 'caption-frames' failures, not SSIM or PSNR. D135's blind spot is carried into EX-P11.
// Written limit (parity/t16-ot6-export.ts l.17–21, wording unchanged): on a frame outside caption k's window where caption j shows, k is
// present if either (i) its count is >= 50 px once j's steady pixels (inked on every frame of j's window, same side) are left out, or (ii)
// fewer than 50 of k's own steady pixels (from k's window, same side) are unlit (D131, D135). Not caught by either: a stale caption that is
// moved, re-wrapped or faded through the whole window, or one whose own steady pixels are under 50 px (rule (ii) is then off).
import { CHUNK_FRAMES, compareFrames, type FrameSource, type Ot6Layout } from '../../parity/t16-ot6-export';

/** Per caption id, the ascending frames where its presence differs from its window [shown[0], shown[1]]. */
export function captionPresenceWrong(L: Ot6Layout, src: FrameSource, chunk = CHUNK_FRAMES): Record<string, number[]> {
  const r = compareFrames(L, src, src, undefined, chunk);
  return Object.fromEntries(L.captions.map(c => [c.id, r.failures.flatMap(x => x.check === 'caption-frames' && x.item === c.id ? [x.frame!] : [])]));
}
