// SPDX-License-Identifier: AGPL-3.0-only
// EX-P11's caption presence: called by the tsx child tests/ui/t16-expp-measure.ts ('boxes' mode); vitest imports it too (Playwright's
// loader cannot import parity/t16-ot6-export, see the child's l.2–3).
// Today's rule, kept here unchanged for the red-first rows of tests/t16-expp-presence.test.ts: RC 5.2's captionInkBox per caption
// region on every frame, a box = present. The OT-6 caption regions overlap, so this counts the shown caption's ink as the other caption
// (#7b run2, 27 Nov). It becomes D135's joined check under D143 (Author 27 Nov 20:12, item 1; D135, D138) in the next code commit.
import { CHUNK_FRAMES, captionInkBox, type FrameSource, type Ot6Layout } from '../../parity/t16-ot6-export';

/** Per caption id, the ascending frames where its presence differs from its window [shown[0], shown[1]]. */
export function captionPresenceWrong(L: Ot6Layout, src: FrameSource, chunk = CHUNK_FRAMES): Record<string, number[]> {
  const wrong: Record<string, number[]> = Object.fromEntries(L.captions.map(c => [c.id, [] as number[]]));
  for (let a = 0; a < L.frames; a += chunk) {
    const list = Array.from({ length: Math.min(chunk, L.frames - a) }, (_, k) => a + k), got = src(list);
    for (const f of list) {
      const o = got.get(f);
      if (!o) throw Error(`Frame ${f} did not decode`);
      for (const c of L.captions) if (!!captionInkBox(o, L.width, c.region) !== (f >= c.shown[0] && f <= c.shown[1])) wrong[c.id].push(f);
    }
  }
  return wrong;
}
