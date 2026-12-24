// SPDX-License-Identifier: AGPL-3.0-only
// T15 audit F11 (red-first, D115; t15-f11-confirm at 30d0497): a stacked-alpha clip with Time Remap keyframes. Written rule: a
// stacked-alpha source is reconstructed (colour and alpha halves merged) and stretched to W x H (code-level findings part 5 l.180;
// tickets T15 l.87); the remap strip frames are the raw double-width source frames, never merged.
// Rows 1-2: the real render/playback.ts through attachPlayback, the draw from the real framePlan (render/model.ts), so d.stackedAlpha is
// the real predicate. Mocked: editor/remap-cache remapFrames (a cached strip of 2 blobs), render/sources readyMedia / itemMedia (the
// settled media, ref.stackedAlpha as the item asks), render/decoder-pool cachedFrame / decodeFrame (POOL_BMP stands for the merged pool
// frame), audio/source (no worker-backed pool). ImageBitmap and createImageBitmap are stubbed, so a strip bitmap names its blob.
// Row 3: the real editor/remap-cache syncRemapCaches (kept in its mock), media/resolver with the real usesProxy / previewProxy and a
// rejecting resolveSource (each build fails before any Worker), media/worker-client forceWasm false.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachPlayback, livePicture } from '../apps/web/src/render/playback';
import { framePlan } from '../apps/web/src/render/model';
import { clearRemapCaches, remapCacheStats, syncRemapCaches } from '../apps/web/src/editor/remap-cache';
import type { ItemMedia } from '../apps/web/src/render/sources';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { ProjectDocument, RecordData } from '../apps/web/src/store/model';
import { kf, mkClip, mkDoc, mkTrack } from './t13-support';

// Hoisted: the mock factories below run when render/playback.ts is first imported, before this module's own lines.
const { Bitmap, STRIP_B, POOL_BMP, CACHE } = vi.hoisted(() => {
  /** A stand-in bitmap: `from` is the strip blob it was made from (none for the pool frame). */
  class Bitmap { width = 64; height = 64; constructor(readonly from?: Blob) {} close() {} }
  const STRIP_A = new Blob(['strip 0']), STRIP_B = new Blob(['strip 1']);
  // One cache object: playback restarts its strip when the frames array changes identity (playback.ts remapPicture).
  return { Bitmap, STRIP_A, STRIP_B, POOL_BMP: new Bitmap(), CACHE: { times: [0, 1000], frames: [STRIP_A, STRIP_B] } };
});
type Bitmap = InstanceType<typeof Bitmap>;
let media: ItemMedia | undefined;

vi.mock('../apps/web/src/audio/source', () => ({ storeAudioSource: () => async () => null, clearAudioSources: () => {} }));
vi.mock('../apps/web/src/editor/remap-cache', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/editor/remap-cache')>(),
  remapFrames: () => CACHE,
}));
vi.mock('../apps/web/src/render/sources', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/render/sources')>(),
  readyMedia: () => media, itemMedia: async () => media,
}));
vi.mock('../apps/web/src/render/decoder-pool', async importOriginal => {
  const frame = { bitmap: POOL_BMP, width: 64, height: 64, ts: 1 };
  return { ...await importOriginal<typeof import('../apps/web/src/render/decoder-pool')>(), cachedFrame: () => frame, decodeFrame: async () => frame };
});
vi.mock('../apps/web/src/media/resolver', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/media/resolver')>(),
  resolveSource: async () => { throw new Error('no source in this test'); },
}));
vi.mock('../apps/web/src/media/worker-client', async importOriginal => ({ ...await importOriginal<typeof import('../apps/web/src/media/worker-client')>(), forceWasm: () => false }));

const STACKED = { id: 'fx-sa', effectId: 'stacked-alpha', enabled: true, order: 0, parameters: {} };
/** A 2 s video clip on visible video track V1 whose remap curve maps local 500 ms to source 1000 ms (strip frame 1). */
const clip = (id: string, stacked: boolean): RecordData => mkClip(id, 'V1', 0, 2000, {
  type: 'video', sourceDuration: 4000, metadata: { assetId: 'a1' }, details: { name: id },
  timeRemap: { defaultValue: 0, keyframes: [kf(0, 0), kf(2000, 4000)] }, effects: stacked ? [STACKED] : [],
});
const docOf = (item: RecordData) => mkDoc([mkTrack('V1', { kind: 'video' })], [item]);
const settled = (stacked: boolean): ItemMedia => ({
  ref: { key: `a1:original${stacked ? ':stacked' : ''}`, blob: new Blob(['source']), rotation: 0, stackedAlpha: stacked },
  kind: 'original', fit: { width: 64, height: 64 }, hdr: false, type: 'video/mp4', url: () => 'blob:t15',
}) as ItemMedia;

let detach = () => {};
beforeEach(() => {
  vi.stubGlobal('ImageBitmap', Bitmap);
  vi.stubGlobal('createImageBitmap', async (b: Blob) => new Bitmap(b));
  vi.stubGlobal('cancelAnimationFrame', () => {}); // detach pauses (playback.ts pause); nothing plays here
});
afterEach(() => { detach(); detach = () => {}; media = undefined; vi.unstubAllGlobals(); });

/** The playing picture of the clip at 500 ms, asked twice with the strip bitmaps' loads settled in between. */
async function playingImage(stacked: boolean) {
  const item = clip(stacked ? 'vid-sa' : 'vid-plain', stacked), doc = docOf(item);
  media = settled(stacked);
  detach = attachPlayback({ store: {} as ProjectStore, doc: () => doc, asset: () => undefined, paint: () => {} });
  const d = framePlan(doc, 500).draws.find(x => x.item.id === item.id)!;
  expect(d.stackedAlpha, 'the real predicate').toBe(stacked);
  expect(d.sourceMs, 'the remap curve at local 500 ms').toBe(1000);
  livePicture(d);
  await new Promise(r => setTimeout(r, 0)); // the strip bitmaps load
  const src = livePicture(d) as { image: unknown };
  return src.image;
}

describe('T15 F11: a stacked-alpha remapped clip plays merged frames, never the raw remap strip', () => {
  // Oracle (F11 defect 1): remapPicture (render/playback.ts:333-352, called from :394 at 30d0497) returns the raw strip bitmap for a stacked-alpha draw.
  it('stacked-alpha + remap keyframes + strip cached: the playing picture is the merged pool frame', async () => {
    expect(await playingImage(true), 'a stacked-alpha clip never plays the unmerged remap strip').toBe(POOL_BMP);
  });

  // Guard (F11 defect 1's fix must keep plain remapped clips on the strip, render/playback.ts:394 at 30d0497).
  it('guard: the same clip without stacked-alpha plays the remap strip frame', async () => {
    const image = await playingImage(false) as Bitmap;
    expect(image, 'a strip bitmap').toBeInstanceOf(Bitmap);
    expect(image.from, 'strip frame 1 (source 1000 ms)').toBe(STRIP_B);
  });

  // Oracle (F11 defect 2): the strip fingerprint (editor/remap-cache.ts:31-32 at 30d0497) lacks isStackedAlpha, so a toggle does not rebuild it.
  it('turning stacked-alpha off on a remapped clip rebuilds its frame cache', () => {
    const store = {} as ProjectStore, base = remapCacheStats.started;
    try {
      syncRemapCaches(store, docOf(clip('vid-toggle', true)));
      expect(remapCacheStats.started, 'built with stacked-alpha on').toBe(base + 1);
      syncRemapCaches(store, docOf(clip('vid-toggle', false)));
      expect(remapCacheStats.started, 'rebuilt with stacked-alpha off').toBe(base + 2);
    } finally { clearRemapCaches(store); }
  });
});
