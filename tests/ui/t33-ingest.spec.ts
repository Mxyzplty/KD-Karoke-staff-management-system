// SPDX-License-Identifier: AGPL-3.0-only
// T33 gap 4: a failed thumbnail step no longer fails the asset. A truncated TIFF goes through the real Footage upload and the
// real worker as it is (no good file first, unlike T29 AC5): the probe reads its size, the thumbnail decode fails, and the asset
// is ready without a thumbnail and without an error. Placed at scale 1, top-left (32, 32), in a 192 × 192 project, its box is
// the #374151 failed-image fill in the paused preview, measured as T29 AC5 measures it (the box inside its 2 px border, every
// channel within 1 of the fill).
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { reference } from './t14-orientation-support';
import { openSvgProject } from './t25-svg-support';
import { crop, GREY_RGB, inset, ORIGIN, placeImage, PROJECT, settledPreview, share, uploadImage, type Rect } from './t29-support';

test.skip(!ffmpegAvailable(), 'ffmpeg generates the media');
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

// T29's preview tolerance for the failed-image fill (t29-wasm-images.spec.ts GREY_TOLERANCE.preview): the preview is the exact fill.
const GREY_TOLERANCE = 1;

// Not a plain 64-byte cut: ffmpeg writes pattern.tiff's IFD after the pixel data (offset 18300), and the probe reads the size
// from the IFD (probe.ts tiffSize), so a 64-byte cut fails at the probe, which gap 4 leaves as it is. This cut keeps what the probe
// needs and drops what the decoder needs: the 8-byte header with its IFD offset set to 8, then the IFD itself. The strips
// and every out-of-line value it points to are gone.
function truncatedTiff(): Buffer {
  const bytes = readFileSync(media('pattern.tiff')), little = bytes[0] === 0x49;
  const ifd = little ? bytes.readUInt32LE(4) : bytes.readUInt32BE(4), count = little ? bytes.readUInt16LE(ifd) : bytes.readUInt16BE(ifd);
  const header = Buffer.from(bytes.subarray(0, 8));
  if (little) header.writeUInt32LE(8, 4); else header.writeUInt32BE(8, 4);
  return Buffer.concat([header, bytes.subarray(ifd, ifd + 2 + count * 12 + 4)]);
}

test('a truncated TIFF uploaded as it is: ready without a thumbnail, placed, then the #374151 fill', async ({ page }) => {
  const shown = reference(media('pattern.tiff'), 1), box: Rect = { x: ORIGIN.x, y: ORIGIN.y, w: shown.width, h: shown.height };
  const name = `${randomUUID()}-pattern.tiff`;
  const projectId = await openSvgProject(page, PROJECT);
  const asset = await uploadImage(page, projectId, name, 'image/tiff', truncatedTiff());
  expect(asset.processing_status, JSON.stringify({ code: asset.last_error_code, message: asset.last_error_message, steps: asset.processing_steps })).toBe('ready');
  expect(asset.processing_steps?.thumbnails).toBe('skipped');
  expect({ code: asset.last_error_code, message: asset.last_error_message }).toEqual({ code: null, message: null });
  expect(asset.media?.image).toMatchObject({ width: shown.width, height: shown.height });
  expect(asset.media?.decoder).toBe('wasm');
  expect(await page.evaluate(async id => {
    const p = '/src/store/database.ts', { projectStore } = await import(p);
    return (await projectStore.row('thumbnails', id)) === undefined;
  }, asset.id), 'no thumbnails row').toBe(true);

  // The library poster: the image placeholder, no picture and no status badge.
  await page.goto('/assets');
  const poster = page.locator(`article.asset[data-asset-id="${asset.id}"] .asset-poster`);
  await expect(poster.locator('span[aria-hidden="true"]')).toHaveText('▧');
  await expect(poster.locator('img')).toHaveCount(0);
  await expect(poster.locator('.badge.status')).toHaveCount(0);

  await page.goto(`/project/${projectId}`); await expect(page.getByRole('status')).toHaveText('Saved locally');
  const placed = await placeImage(page, asset);
  expect(placed.box, 'the item is at scale 1, top-left (32, 32), at the probed size').toMatchObject({ x: ORIGIN.x, y: ORIGIN.y, W: shown.width, H: shown.height, sx: 1, sy: 1 });
  const preview = await settledPreview(page, asset.id, box, 'false'), previewCrop = crop(preview.rgba, 4, PROJECT.width, inset(box, 2));
  const grey = share(previewCrop, GREY_RGB, GREY_TOLERANCE);
  console.log(`T33 truncated TIFF: ${JSON.stringify({ image: preview.image, grey })}`);
  expect.soft(preview.exact, 'the preview of a failed image is not exact').toBe('false');
  expect.soft(preview.image, 'preview: readyImage()').toBe('failed');
  expect.soft(grey, 'preview: share of the box inside its 2 px border that is #374151').toBe(1);
});
