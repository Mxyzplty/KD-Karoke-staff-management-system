// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-15 product defect (red-first, D115; Ubuntu heavy on 3ff0dbda: tests/ui/t15-hdr.spec.ts l.74 read
// {kind: 'original', hdr: false} for the PQ and HLG originals). render/sources.ts itemMedia caches one ItemMedia per mediaKey
// (:27-28: asset, proxy or original, stacked alpha) and sets hdr from the asset row's media.video on the first miss (:42, :46).
// Preparation writes `media` later (media/prepare.ts:149-157). With Use Proxy off the key does not change, so a read before the
// probe keeps hdr false (:39, :56) and readyMedia returns that object (:59); render/playback.ts:207 reads the same flag.
// Written-spec oracle: T14 acceptance (Cutframe implementation tickets (C).md l.75, l.81): HDR is detected and tone-mapped for the
// preview, so the preview source of a PQ original is HDR once the probe has published the metadata.
// No DOM, model-free: the real resolver on a fake store, with the mocks of tests/t15-source-cache-key.test.ts. The fake returns a
// fresh copy of the row on every read, as the store does.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import { clearSources, itemMedia, readyMedia } from '../apps/web/src/render/sources';

vi.mock('../apps/web/src/mg/frames', () => ({ clearGraphics: vi.fn(), graphicPicture: vi.fn() }));
vi.mock('../apps/web/src/render/decoder-pool', () => ({ decodeFrame: vi.fn(), transientDecodeError: () => false }));
vi.mock('../apps/web/src/render/model', async () => ({ isStackedAlpha: (await vi.importActual<typeof import('../apps/web/src/render/model')>('../apps/web/src/render/model')).isStackedAlpha }));

const ORIGINAL = new Blob(['original bytes'], { type: 'video/mp4' });
/** The row before the probe: the store keeps an upload without `media` (store/database.ts:151-152). */
const pending = (): Asset => ({ id: 'a1', type: 'video', name: 'pq.mp4', mimeType: 'video/mp4' } as Asset);
/** The same asset after preparation published the probe's metadata (media/prepare.ts:149-157; media/probe.ts:28 hdrKind). */
const probed = (): Asset => ({ ...pending(), media: { video: { displayWidth: 320, displayHeight: 180, rotation: 0, hdr: 'pq' } } } as Asset);
const item: RecordData = { id: 'vid', type: 'video', details: { name: 'clip', useProxy: false }, metadata: { assetId: 'a1' } };
/** A store whose asset row the test replaces, as preparation does. `read`: the original's bytes. */
function fakeStore(read: () => Promise<Blob> = async () => ORIGINAL) {
  let row = pending();
  const store = {
    row: vi.fn(async (table: string, id: string) => table === 'assets' && id === 'a1' ? structuredClone(row) : undefined),
    media: { read: vi.fn(read), readProxy: vi.fn() },
  } as unknown as ProjectStore;
  return { store, publish: (a: Asset) => { row = a; } };
}

afterEach(() => clearSources());

describe('T14 F-15: the preview source of an HDR original follows the metadata the probe publishes after the first read', () => {
  it('read before the probe and settled, then PQ published: itemMedia and readyMedia give hdr true', async () => {
    const { store, publish } = fakeStore();
    expect((await itemMedia(store, item)).hdr, 'before the probe: no HDR flag yet').toBe(false);
    publish(probed());
    expect((await itemMedia(store, item)).hdr, 'itemMedia after the probe published the metadata').toBe(true);
    expect(readyMedia(item)?.hdr, 'readyMedia after the probe published the metadata').toBe(true);
  });

  it('the first read still resolving when PQ is published: both reads settle, and the source is HDR', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let reads = 0;
    const { store, publish } = fakeStore(async () => { if (reads++ === 0) await gate; return ORIGINAL; });
    const first = itemMedia(store, item);
    await vi.waitFor(() => expect(reads, 'the first read waits on the original bytes').toBe(1));
    publish(probed());
    const second = itemMedia(store, item);
    release();
    const [, m] = await Promise.all([first, second]);
    expect(m.hdr, 'itemMedia after the probe published the metadata').toBe(true);
    expect(readyMedia(item)?.hdr, 'readyMedia once both reads settled').toBe(true);
  });

  it('guard: reads of an unchanged row return the one cached source', async () => {
    const { store, publish } = fakeStore();
    publish(probed());
    const a = await itemMedia(store, item), b = await itemMedia(store, item);
    expect(b, 'the same ItemMedia object').toBe(a);
    expect(b.hdr).toBe(true);
    expect(store.media.read, 'the original bytes read once').toHaveBeenCalledTimes(1);
  });
});
