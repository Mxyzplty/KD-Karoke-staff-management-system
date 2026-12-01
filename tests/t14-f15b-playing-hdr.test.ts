// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-15-b product defect (red-first, D115; decider 1 Dec 08:20: a separate finding, it does not widen F-15; lane A
// 1 Dec 12:11, Q1 (a): no paint after the publish may use the SDR source; a paint with no picture is allowed). While playing,
// the loop asks readyMedia(item, asset) and calls itemMedia only when that is undefined (render/playback.ts:160-161, :283-284,
// :388-389); `asset` is the host's current row (editor/preview-stage.tsx:34, :58). readyMedia ignores it (render/sources.ts:64),
// so a source built before the probe (hdr false) stays ready until a paused render calls itemMedia (preview-stage.tsx:80-99
// returns at :82 while playing). elementMode (playback.ts:207) then plays the HDR original through a <video> element, not the
// tone-mapped pool.
// Written-spec oracle: T14 acceptance (Cutframe implementation tickets (C).md l.75, l.81), as F-15: HDR is detected and
// tone-mapped for the preview.
// No DOM, model-free: F-15's harness (tests/t14-f15-hdr-cache.test.ts: the same mocks and fake store) plus the loop's read of
// one clip as a helper (`paint`).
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
/** A store whose asset row the test replaces, as preparation does; every read returns a fresh copy, as the store does. */
function fakeStore() {
  let row = pending();
  const store = {
    row: vi.fn(async (table: string, id: string) => table === 'assets' && id === 'a1' ? structuredClone(row) : undefined),
    media: { read: vi.fn(async () => ORIGINAL), readProxy: vi.fn() },
  } as unknown as ProjectStore;
  return { store, publish: (a: Asset) => { row = a; } };
}
/** One paint of the playing loop for the clip (render/playback.ts:388-389): the ready source for the host's row, or, when
 *  there is none, an itemMedia started and no picture this paint. */
function paint(store: ProjectStore, hostRow: Asset) {
  const m = readyMedia(item, hostRow);
  return { m, started: m ? undefined : itemMedia(store, item, hostRow) };
}

afterEach(() => clearSources());

describe('T14 F-15-b: while playing, the preview source follows the HDR metadata published after the first read', () => {
  it('read before the probe and settled, then PQ published while playing: no paint after the publish uses the SDR source, and the second paint uses the HDR one', async () => {
    const { store, publish } = fakeStore();
    expect((await itemMedia(store, item)).hdr, 'before the probe: no HDR flag yet').toBe(false);
    expect(readyMedia(item, pending())?.hdr, 'before the probe: the ready source is SDR').toBe(false);
    publish(probed());
    const p1 = paint(store, probed());
    expect(p1.m === undefined || p1.m.hdr === true, 'paint 1 after the publish: no picture or the HDR source').toBe(true);
    await p1.started;
    expect(paint(store, probed()).m?.hdr, 'paint 2 after the publish: the HDR source').toBe(true);
  });

  it('guard: an unchanged row keeps the one cached source, read once', async () => {
    const { store, publish } = fakeStore();
    publish(probed());
    const first = paint(store, probed());
    expect(first.m, 'nothing ready before the first read').toBeUndefined();
    await first.started;
    const a = paint(store, probed()).m, b = paint(store, probed()).m, c = paint(store, probed()).m;
    expect(a?.hdr, 'the HDR source').toBe(true);
    expect(b, 'paint 2: the same ItemMedia object').toBe(a);
    expect(c, 'paint 3: the same ItemMedia object').toBe(a);
    expect(store.media.read, 'the original bytes read once').toHaveBeenCalledTimes(1);
  });

  // Lane A 1 Dec 12:45: a source built from the store row after the probe is newer than a host row that has no media yet (the
  // host refreshes on a timer, editor/shell.tsx:57-58; media is written once, at the probe, media/prepare.ts:155): no signal.
  it('guard: a source built from the store row after the probe, the host row still without media: readyMedia keeps that source', async () => {
    const { store, publish } = fakeStore();
    publish(probed());
    const built = await itemMedia(store, item);
    expect(built.hdr, 'built from the probed store row: the HDR source').toBe(true);
    expect(readyMedia(item, pending()), 'the host row before its refresh (no media): the built source').toBe(built);
  });
});
