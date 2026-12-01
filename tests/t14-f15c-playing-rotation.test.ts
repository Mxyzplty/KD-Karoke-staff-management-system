// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-15-c, the playing path (red-first, D115; lane A 1 Dec 12:28, Q1 (a): RED2 and FIX2 on the F-15-c branch). The
// paused fix (render/decoder-pool.ts useRotation) drops a source's frames only when a decode with another rotation is asked
// for. While playing, the paint asks the pool's cache first, by key and time only (render/playback.ts:311 decodeAhead, :321
// poolPicture, :368 poolBehind; cachedFrame, decoder-pool.ts:93), so the rotation-0 frames cached before the probe published
// rotation 90 are found and drawn into the rotated fit, and no rotation-90 decode is ever asked for.
// Written-spec oracle: T14 acceptance (rotation is applied for the preview; the rotated display size is the fit).
// No DOM, model-free: the real playback.ts, sources.ts, resolver and decoder pool on a fake store and a fake host, with the
// worker stub of tests/t14-f15c-rotation-frames.test.ts (320x180 for rotation 0, 180x320 for 90), whose bitmaps' close() sets
// the size to 0 as ImageBitmap's does (playback.ts:322-323 relies on it). audio/source is mocked as in
// tests/t13-preview-start-stall.test.ts. The detach clears the host before its pause, so the pause fills no element pool
// (playback.ts:495, :508).
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import type { Draw } from '../apps/web/src/render/model';
import { cachedFrame, closeDecoderPool } from '../apps/web/src/render/decoder-pool';
import { attachPlayback, livePicture } from '../apps/web/src/render/playback';
import { clearSources, itemMedia, picture } from '../apps/web/src/render/sources';
import { mkDoc, mkTrack } from './t13-support';

vi.mock('../apps/web/src/audio/source', () => ({ storeAudioSource: vi.fn(), clearAudioSources: () => {} }));

const ORIGINAL = new Blob(['original bytes'], { type: 'video/mp4' });
/** The row before the probe: the store keeps an upload without `media` (store/database.ts:151-152). */
const pending = (): Asset => ({ id: 'a1', type: 'video', name: 'phone.mp4', mimeType: 'video/mp4' } as Asset);
/** The same asset after preparation published the probe's metadata: a portrait phone clip stored landscape, rotation 90. */
const rotated = (): Asset => ({ ...pending(), media: { video: { displayWidth: 180, displayHeight: 320, rotation: 90 } } } as Asset);
const item: RecordData = { id: 'vid', type: 'video', trackId: 'v1', display: { from: 0, to: 1000 }, trim: { from: 0 }, playbackRate: 1, properties: {}, details: { name: 'clip', useProxy: false }, metadata: { assetId: 'a1' } };
/** The clip's draw at its first frame (local 0, source time 0), for picture (paused) and livePicture (playing). */
const draw = { kind: 'video', item, sourceMs: 0, local: 0 } as unknown as Draw;
/** A store whose asset row the test replaces, as preparation does; every read returns a fresh copy, as the store does. */
function fakeStore() {
  let row = pending();
  const store = {
    row: vi.fn(async (table: string, id: string) => table === 'assets' && id === 'a1' ? structuredClone(row) : undefined),
    media: { read: vi.fn(async () => ORIGINAL), readProxy: vi.fn() },
  } as unknown as ProjectStore;
  return { store, publish: (a: Asset) => { row = a; } };
}

type Sent = { id: number; key: string; timeS: number; rotation: number };
/** The decoder worker: records each request and answers with the frame size the request's rotation gives. */
class WorkerStub {
  static sent: Sent[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: unknown;
  postMessage(r: Sent) {
    WorkerStub.sent.push({ id: r.id, key: r.key, timeS: r.timeS, rotation: r.rotation });
    const [width, height] = r.rotation === 90 || r.rotation === 270 ? [180, 320] : [320, 180];
    const bitmap = { width, height, close() { bitmap.width = 0; bitmap.height = 0; } };
    queueMicrotask(() => this.onmessage?.({ data: { id: r.id, ok: true, ts: 0, nextTs: null, first: true, width, height, bitmap } }));
  }
  terminate() {}
}
const originalWorker = globalThis.Worker;
/** Attaches playback to a fake host whose asset row the test sets; returns the host and its detach. */
function playing(store: ProjectStore) {
  WorkerStub.sent = []; globalThis.Worker = WorkerStub as unknown as typeof Worker;
  vi.stubGlobal('cancelAnimationFrame', () => {});
  const doc = mkDoc([mkTrack('v1', { kind: 'video' })], [item]);
  const host = { row: undefined as Asset | undefined };
  const detach = attachPlayback({ store, doc: () => doc, asset: () => host.row, paint: () => {} });
  return { host, detach };
}
afterEach(() => { clearSources(); closeDecoderPool(); globalThis.Worker = originalWorker; vi.unstubAllGlobals(); });

/** The drawn bitmap's own width (the source's width is the fit's); undefined when nothing is drawn, 0 for a closed bitmap
 *  (the compositor draws a closed source as nothing, render/compositor.ts:69, :92). */
const bitmapWidth = (s: unknown) => (s as { image?: { width: number } } | null)?.image?.width;
const rotation90 = () => WorkerStub.sent.some(r => r.key === 'a1:original' && r.rotation === 90);

describe('T14 F-15-c: while playing, frames decoded before the probe published the rotation are not drawn', () => {
  it('a frame cached before the probe, then rotation 90 published: no paint draws the rotation-0 frame, and a later paint draws the rotated one', async () => {
    const { store, publish } = fakeStore(), { host, detach } = playing(store);
    try {
      expect(bitmapWidth(await picture(store, draw, undefined)), 'before the probe: the stored landscape frame, cached').toBe(320);
      publish(rotated()); host.row = rotated();
      expect((await itemMedia(store, item, host.row)).ref.rotation, 'the source built again with rotation 90 (F-15)').toBe(90);
      expect(bitmapWidth(livePicture(draw)) !== 320, 'paint 1 after the publish: no rotation-0 frame').toBe(true);
      await vi.waitFor(() => expect(rotation90(), 'a rotation-90 request while playing').toBe(true));
      await vi.waitFor(() => expect(bitmapWidth(livePicture(draw)), 'a later paint: the rotated frame').toBe(180));
    } finally { detach(); }
  });

  it('a paint before the probe holds the rotation-0 frame, then rotation 90 published: no paint draws it, and a later paint draws the rotated one', async () => {
    const { store, publish } = fakeStore(), { host, detach } = playing(store);
    try {
      await picture(store, draw, undefined);
      expect(bitmapWidth(livePicture(draw)), 'before the probe: the paint draws the stored landscape frame').toBe(320);
      publish(rotated()); host.row = rotated();
      expect((await itemMedia(store, item, host.row)).ref.rotation, 'the source built again with rotation 90 (F-15)').toBe(90);
      expect(bitmapWidth(livePicture(draw)) !== 320, 'paint 1 after the publish: no rotation-0 frame').toBe(true);
      await vi.waitFor(() => expect(rotation90(), 'a rotation-90 request while playing').toBe(true));
      await vi.waitFor(() => expect(bitmapWidth(livePicture(draw)), 'a later paint: the rotated frame').toBe(180));
    } finally { detach(); }
  });

  it('guard: an unchanged rotated row: the paints use the one cached frame, with no other request; the key-only lookup finds it', async () => {
    const { store, publish } = fakeStore(), { host, detach } = playing(store);
    try {
      publish(rotated()); host.row = rotated();
      await picture(store, draw, undefined);
      const a = livePicture(draw), b = livePicture(draw);
      expect(bitmapWidth(a), 'paint 1: the rotated frame').toBe(180);
      expect((b as { image: unknown }).image, 'paint 2: the same cached frame').toBe((a as { image: unknown }).image);
      expect(WorkerStub.sent.map(r => r.rotation), 'one request, rotation 90').toEqual([90]);
      expect(cachedFrame('a1:original', 0)?.width, 'cachedFrame(key, ms), as the UI specs call it').toBe(180);
    } finally { detach(); }
  });
});
