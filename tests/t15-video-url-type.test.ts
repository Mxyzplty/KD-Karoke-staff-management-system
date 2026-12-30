// SPDX-License-Identifier: AGPL-3.0-only
// T15 (red-first, D115): the blob behind a video's object URL has a type. The media store gives its files back without one: they are stored
// under the asset's id, which has no extension (store/media.ts). render/sources.ts itemMedia passes such a blob to URL.createObjectURL as it is.
// In the browser's traces the page's thread then read the video as text for 26 ms when a <video> got that URL, at about 2.6 s of the film.
// Rule: a blob without a type gets the one its source has (the asset row's mimeType for the original, video/<container> for a proxy: what
// ItemMedia.type already says), with the same bytes. A blob that has a type is passed on as it is.
// No DOM: the real itemMedia and resolver on a fake store, with the stubs of t15-source-cache-key.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import { clearSources, itemMedia } from '../apps/web/src/render/sources';

vi.mock('../apps/web/src/mg/frames', () => ({ clearGraphics: vi.fn(), graphicPicture: vi.fn() }));
vi.mock('../apps/web/src/render/decoder-pool', () => ({ decodeFrame: vi.fn(), transientDecodeError: () => false }));
vi.mock('../apps/web/src/render/model', () => ({ isStackedAlpha: () => false }));

const BYTES = 'the stored video';
/** The blobs that were given to URL.createObjectURL. */
const made: Blob[] = [];
/** The blob behind the URL of one video, stored as `blob`: the original, or the proxy when the asset has one (container). */
async function behindUrl(blob: Blob, mimeType: string, container?: string) {
  const asset = { id: 'a1', type: 'video', name: 'clip', mimeType, media: { video: { displayWidth: 320, displayHeight: 180, rotation: 0 } },
    ...container ? { proxy: { objectKey: 'a1~p', codec: 'avc', container, width: 320, height: 180, sizeBytes: blob.size, created_at: '2026-12-30T00:00:00.000Z' } } : {} } as Asset;
  const other = async () => { throw new Error('the other file is not read'); }, read = async () => blob;
  const store = { row: async () => asset, media: container ? { read: other, readProxy: read } : { read, readProxy: other } } as unknown as ProjectStore;
  const item: RecordData = { id: 'vid', type: 'video', details: { name: 'clip' }, metadata: { assetId: 'a1' } };
  (await itemMedia(store, item)).url();
  expect(made, 'one blob is made into a URL').toHaveLength(1);
  return made[0];
}

beforeEach(() => {
  made.length = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(b => { made.push(b as Blob); return 'blob:t15'; }); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => { clearSources(); vi.restoreAllMocks(); });

describe('T15 video URL: the blob behind it has a type', () => {
  it.each([
    { what: 'an original', mimeType: 'video/mp4', container: undefined, type: 'video/mp4' },
    { what: 'an original', mimeType: 'video/quicktime', container: undefined, type: 'video/quicktime' },
    { what: 'an mp4 proxy of another type than its original', mimeType: 'video/quicktime', container: 'mp4', type: 'video/mp4' },
    { what: 'a webm proxy of another type than its original', mimeType: 'video/mp4', container: 'webm', type: 'video/webm' },
  ])('$what stored without a type: $type, the same bytes', async ({ mimeType, container, type }) => {
    const stored = new Blob([BYTES]);
    expect(stored.type, 'the stored blob has no type').toBe('');
    const blob = await behindUrl(stored, mimeType, container);
    expect(blob.type, 'the type of the blob behind the URL').toBe(type);
    expect(blob.size, 'its size').toBe(stored.size);
    expect(await blob.text(), 'its bytes').toBe(BYTES);
  });

  it.each([
    { what: 'an original', container: undefined },
    { what: 'a proxy', container: 'mp4' },
  ])('guard: $what that has a type is passed on as it is', async ({ container }) => {
    const stored = new Blob([BYTES], { type: 'video/x-matroska' });
    expect(await behindUrl(stored, 'video/mp4', container)).toBe(stored);
  });
});
