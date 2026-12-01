// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-15-c product defect (red-first, D115; decider 1 Dec 08:20: a separate finding, it does not widen F-15). The
// decoder pool caches frames by source key and time only (render/decoder-pool.ts:74, :92-93) and shares a running decode by
// `key@ms` (:94-95). The worker applies the request's rotation (render/decoder.worker.ts:60). A read before the probe builds
// the original's ref with rotation 0 (render/sources.ts:49). After the probe publishes rotation 90, itemMedia builds the ref
// again (F-15, :43) under the same key, but decodeFrame returns the rotation-0 frame from the cache or the running decode, and
// picture draws it into the rotated fit (:134-136). The playing path reads the same cache (render/playback.ts:311, :321).
// dropFrames(key), "its media changed" (decoder-pool.ts:115-118), has no caller in apps/.
// Written-spec oracle: T14 acceptance (rotation is applied for the preview; the rotated display size is the fit).
// No DOM, model-free: the real sources.ts, resolver and decoder pool on a fake store, with F-15's mocks
// (tests/t14-f15-hdr-cache.test.ts) and a worker stub after tests/t11-d34-colour.test.ts:75-86 that answers as a rotating
// worker would: 320x180 for rotation 0, 180x320 for 90.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import type { Draw } from '../apps/web/src/render/model';
import { cachedFrame, closeDecoderPool, decoderStats } from '../apps/web/src/render/decoder-pool';
import { clearSources, picture } from '../apps/web/src/render/sources';

vi.mock('../apps/web/src/mg/frames', () => ({ clearGraphics: vi.fn(), graphicPicture: vi.fn() }));
vi.mock('../apps/web/src/render/model', async () => ({ isStackedAlpha: (await vi.importActual<typeof import('../apps/web/src/render/model')>('../apps/web/src/render/model')).isStackedAlpha }));

const ORIGINAL = new Blob(['original bytes'], { type: 'video/mp4' });
/** The row before the probe: the store keeps an upload without `media` (store/database.ts:151-152). */
const pending = (): Asset => ({ id: 'a1', type: 'video', name: 'phone.mp4', mimeType: 'video/mp4' } as Asset);
/** The same asset after preparation published the probe's metadata: a portrait phone clip stored landscape, rotation 90. */
const rotated = (): Asset => ({ ...pending(), media: { video: { displayWidth: 180, displayHeight: 320, rotation: 90 } } } as Asset);
const item: RecordData = { id: 'vid', type: 'video', details: { name: 'clip', useProxy: false }, metadata: { assetId: 'a1' } };
const draw = { kind: 'video', item, sourceMs: 0 } as unknown as Draw;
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
/** The decoder worker: records each request and answers with the frame size the request's rotation gives. `hold`: replies
 *  wait until it resolves. */
class WorkerStub {
  static sent: Sent[] = [];
  static hold: Promise<void> | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: unknown;
  postMessage(r: Sent) {
    WorkerStub.sent.push({ id: r.id, key: r.key, timeS: r.timeS, rotation: r.rotation });
    const [width, height] = r.rotation === 90 || r.rotation === 270 ? [180, 320] : [320, 180];
    const reply = () => this.onmessage?.({ data: { id: r.id, ok: true, ts: 0, nextTs: null, first: true, width, height, bitmap: { width, height, close() {} } } });
    if (WorkerStub.hold) void WorkerStub.hold.then(reply); else queueMicrotask(reply);
  }
  terminate() {}
}
const originalWorker = globalThis.Worker;
function stubWorkers() { WorkerStub.sent = []; WorkerStub.hold = null; globalThis.Worker = WorkerStub as unknown as typeof Worker; }
afterEach(() => { clearSources(); closeDecoderPool(); globalThis.Worker = originalWorker; });

/** The decoded bitmap's own width (picture's width is the fit's). */
const bitmapWidth = (s: unknown) => (s as { image?: { width: number } } | null)?.image?.width;
const rotation90 = () => WorkerStub.sent.some(r => r.key === 'a1:original' && r.timeS === 0 && r.rotation === 90);

describe('T14 F-15-c: frames decoded before the probe published the rotation are not reused for the rotated source', () => {
  it('a frame decoded before the probe, then rotation 90 published: the next picture is decoded with rotation 90', async () => {
    stubWorkers();
    const { store, publish } = fakeStore();
    const before = await picture(store, draw, undefined);
    expect(bitmapWidth(before), 'before the probe: the stored landscape frame').toBe(320);
    expect(WorkerStub.sent.map(r => r.rotation), 'before the probe: one request, rotation 0').toEqual([0]);
    publish(rotated());
    const after = await picture(store, draw, undefined);
    expect(rotation90(), 'a rotation-90 request after the probe published the rotation').toBe(true);
    expect(bitmapWidth(after), 'the picture after the publish: the rotated frame').toBe(180);
    const kept = cachedFrame('a1:original', 0);
    expect(kept === undefined || kept.width === 180, 'no rotation-0 frame kept for the key').toBe(true);
  });

  it('the rotation-0 decode still running when rotation 90 is published: the second picture is decoded with rotation 90', async () => {
    stubWorkers();
    let release!: () => void;
    WorkerStub.hold = new Promise<void>(r => { release = r; });
    const { store, publish } = fakeStore();
    const first = picture(store, draw, undefined);
    await vi.waitFor(() => expect(WorkerStub.sent.length, 'the first decode was requested').toBe(1));
    publish(rotated());
    const reused = decoderStats.reused, second = picture(store, draw, undefined);
    // Release only once the second picture has reached the pool: it joined the running decode or sent its own request.
    await vi.waitFor(() => expect(decoderStats.reused > reused || WorkerStub.sent.length > 1, 'the second picture reached the decoder pool').toBe(true));
    release();
    const [, after] = await Promise.all([first, second]);
    expect(rotation90(), 'a rotation-90 request after the probe published the rotation').toBe(true);
    expect(bitmapWidth(after), 'the second picture: the rotated frame').toBe(180);
  });

  it('guard: an unchanged rotated row gives one request and the one cached frame', async () => {
    stubWorkers();
    const { store, publish } = fakeStore();
    publish(rotated());
    const a = await picture(store, draw, undefined), b = await picture(store, draw, undefined);
    expect(WorkerStub.sent.map(r => r.rotation), 'one request, rotation 90').toEqual([90]);
    expect(bitmapWidth(a)).toBe(180);
    expect((b as { image: unknown }).image, 'the same cached frame').toBe((a as { image: unknown }).image);
  });
});
