// SPDX-License-Identifier: AGPL-3.0-only
// T31 Acceptance 7, test B: 60 s playback with a caption track, gated like test A (set T15_LONG=1 and have the fixture store).
// The oracles, the timeline and what the browser-age guard narrows are in the header of t15-playback-captions.spec.ts. B has its own
// file because a worker-scoped option can only be set at the top level of a file: B never plays in the browser that played test A.
import { haveFile, NO_STORE, S1 } from './t15-support';
import { play, test } from './t15-captions-support';
import { skipTour } from './t02-support';

test.use({ captionPlay: 'B' }); // a new worker, so a new browser
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

test.describe('60 s playback of two 1080p tracks, with captions (gated)', () => {
  test.skip(process.env.T15_LONG !== '1', 'set T15_LONG=1 to run the 60 s caption playback checks (about 90 s wall time each)');
  test.skip(!haveFile(S1()), `S1 needs the fixture store: ${NO_STORE}`);
  test('B: a caption track above V2 (text changes every 2 s, half multiply) under the same bounds, drawn on every playing paint', async ({ page }) => {
    await play(page, true, 'B captions');
  });
});
