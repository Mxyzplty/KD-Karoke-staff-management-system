// SPDX-License-Identifier: AGPL-3.0-only
// T34 acceptance 2: the bitmap imageBitmap() returns equals, in width, height and every RGBA byte of getImageData, the bitmap
// today's main-thread path makes in the same page from the same stored bytes: createImageBitmap(await softwareImage(blob,
// orientation)) for a 'wasm' still, createImageBitmap(blob) for the browser-decoded JPEG. A parity guard, green before and
// after the move to the worker (not red first). Subjects: T29's five (t29-wasm-images.spec.ts), through the real Footage upload.
// phone-12mp.heic (R21, ticket acceptance 2) lives in the epic's scratch, not in the repo, so this spec does not compare it.
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { taggedJpeg, taggedTiff } from './t14-orientation-support';
import { openSvgProject } from './t25-svg-support';
import { PROJECT, uploadImage } from './t29-support';

test.skip(!ffmpegAvailable(), 'ffmpeg generates the tagged media');
test.setTimeout(240_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const SUBJECTS: { key: string; name: string; mime: string; bytes: () => Buffer; wasm: boolean }[] = [
  { key: 'pattern.heic', name: 'pattern.heic', mime: 'image/heic', bytes: () => readFileSync(media('pattern.heic')), wasm: true },
  { key: 'grid.heic', name: 'grid.heic', mime: 'image/heic', bytes: () => readFileSync(media('grid.heic')), wasm: true },
  { key: 'pattern.tiff', name: 'pattern.tiff', mime: 'image/tiff', bytes: () => readFileSync(media('pattern.tiff')), wasm: true },
  { key: 'o6 TIFF', name: 'o6.tiff', mime: 'image/tiff', bytes: () => taggedTiff(6).bytes, wasm: true },
  { key: 'o6 JPEG', name: 'o6.jpg', mime: 'image/jpeg', bytes: () => taggedJpeg(6), wasm: false },
];

for (const subject of SUBJECTS) test(`T34 AC2 ${subject.key}: imageBitmap() equals the main-thread bitmap, pixel for pixel`, async ({ page }) => {
  const projectId = await openSvgProject(page, PROJECT);
  const asset = await uploadImage(page, projectId, `${randomUUID()}-${subject.name}`, subject.mime, subject.bytes());
  expect(asset.processing_status, JSON.stringify({ code: asset.last_error_code, message: asset.last_error_message })).toBe('ready');
  if (subject.wasm) expect(asset.media?.decoder).toBe('wasm'); else expect(asset.media?.decoder).not.toBe('wasm');
  const r = await page.evaluate(async assetId => {
    const s = '/src/store/database.ts', q = '/src/render/sources.ts', w = '/src/media/work.ts';
    const { projectStore } = await import(s), { clearSources, imageBitmap } = await import(q);
    clearSources();
    const product = await imageBitmap(projectStore, { metadata: { assetId } });
    if (product === 'failed') return { failed: true as const };
    const blob: Blob = await projectStore.media.read(assetId), info = (await projectStore.row('assets', assetId)).media;
    const main: ImageBitmap = info?.decoder === 'wasm' ? await createImageBitmap(await (await import(w)).softwareImage(blob, info.image?.orientation ?? 1)) : await createImageBitmap(blob);
    const rgba = (b: ImageBitmap) => { const c = new OffscreenCanvas(b.width, b.height), ctx = c.getContext('2d')!; ctx.drawImage(b, 0, 0); return ctx.getImageData(0, 0, b.width, b.height).data; };
    const size = (b: ImageBitmap) => ({ width: b.width, height: b.height });
    if (product.width !== main.width || product.height !== main.height) return { failed: false as const, product: size(product), main: size(main), differing: -1, first: -1 };
    const a = rgba(product), b = rgba(main); let differing = 0, first = -1;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) { differing++; if (first < 0) first = i; }
    const result = { failed: false as const, product: size(product), main: size(main), differing, first };
    main.close();
    return result;
  }, asset.id);
  console.log(`T34 ${subject.key}: ${JSON.stringify(r)}`);
  expect(r.failed, 'imageBitmap() decoded the good file').toBe(false);
  if (r.failed) return;
  expect(r.product, 'imageBitmap() size equals the main-thread bitmap size').toEqual(r.main);
  expect(r.product, 'the displayed size from the probe').toEqual({ width: asset.media?.image?.width, height: asset.media?.image?.height });
  expect({ differing: r.differing, first: r.first }, 'every RGBA byte equal').toEqual({ differing: 0, first: -1 });
});
