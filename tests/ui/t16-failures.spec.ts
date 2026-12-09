// SPDX-License-Identifier: AGPL-3.0-only
// T16 A20 (ticket l.186 "every failure class reproducible"): triggers T16a could not reach. This file starts with W8's part,
// CONTAINER_CODEC_MISMATCH by AAC in WebM (T16 plan K5 and A20); W10 adds OOM, CODEC_RECLAIMED, WEBGL_UNSUPPORTED, CANVAS_TAINTED and
// the failure dialog's text per code. Oracles:
//   "EC §12" = error codes §12 row CONTAINER_CODEC_MISMATCH: matched on the text "cannot be contained within"; user_error, user_fixable;
//              dialog text "The chosen file format cannot hold this video codec. Export as MP4 instead."
//   "K5"     = T16 plan K5: WebM audio is Opus; AAC in WebM makes CONTAINER_CODEC_MISMATCH reachable.
// Trigger: in the page, AudioEncoder.isConfigSupported refuses Opus and accepts AAC-LC, so the WebM export negotiates AAC and the WebM
// muxer refuses the track before anything is encoded (apps/web/src/export/webm.ts negotiateContainerAudio).
// Not run by the author (lane rule: Playwright runs need lane A's heavy slot).
import { test, expect } from '@playwright/test';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { makeAudioClip, mkDoc, runExport, setup } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const noOpus = `
  const isSupported = AudioEncoder.isConfigSupported.bind(AudioEncoder);
  AudioEncoder.isConfigSupported = async c => c.codec === 'opus' ? { supported: false, config: c } : c.codec === 'mp4a.40.2' ? { supported: true, config: c } : isSupported(c);
  return {};
`;

test('A20 CONTAINER_CODEC_MISMATCH: WebM with AAC audio (no Opus encoder) fails with the §12 class and text (EC §12, K5)', async ({ page }) => {
  const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 3000 }], { fps: 30, size: { width: 320, height: 180 } }), { vid: makeAudioClip(3) });
  const run = await runExport(page, id, { format: 'webm' }, noOpus);
  expect(run.status).toBe('failed');
  expect(run.error).toMatchObject({
    code: 'CONTAINER_CODEC_MISMATCH', category: 'user_error', kind: 'user_fixable', message: 'The chosen file format cannot hold this video codec. Export as MP4 instead.',
  });
  expect(run.error!.detail).toContain('cannot be contained within WebM');
});
