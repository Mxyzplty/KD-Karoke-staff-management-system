// SPDX-License-Identifier: AGPL-3.0-only
// T16 W9 R21 behaviour (review r1, t16-mg-export.test.ts:166): the real runExport frame loop (export/pipeline.ts) with every
// browser and media stage stubbed: prep, frame plan, compositor, pictures, encoder, sink and Mediabunny output. The motion
// graphic's picture is T08's graphicPicture (mocked) and the image's is picture() (mocked), each slow enough to overlap.
// Oracle: "T16 R21" = T08 notes, Requests (T16 row): a frame whose graphic still fails after T08's own retry is drawn once
// more at reduced concurrency (its sources one at a time), then the export fails with that error; the graphic is rendered
// with the 'capture' purpose and the export's own decode. The retried frame's sources are the ones composited and encoded,
// and stats.graphicRetries counts the retry.
// Red check: T16_PIPELINE names another copy of pipeline.ts to load instead (used once to prove these tests fail on a broken
// wiring; see T16 export notes §4).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';

type Outcome = 'ok' | 'fail';
const h = vi.hoisted(() => ({
  outcomes: [] as ('ok' | 'fail')[], log: [] as string[], inFlight: 0, maxInFlight: [] as number[],
  graphicCalls: [] as { purpose: unknown; decode: unknown }[], composited: [] as unknown[][], encoded: 0, closed: [] as string[],
  pictureError: null as Error | null,
}));
/** Logs start and end of each picture and the number in flight when it starts. */
const track = async <T>(label: string, f: () => T): Promise<T> => {
  h.log.push(`start ${label}`); h.inFlight++; h.maxInFlight.push(h.inFlight);
  await new Promise(r => setTimeout(r, 5));
  h.inFlight--; h.log.push(`end ${label}`);
  return f();
};
vi.mock('../apps/web/src/mg/frames', () => ({
  graphicCache: async () => null,
  graphicPicture: async (_store: unknown, d: { item: { id: string } }, purpose: unknown, decode: unknown) => {
    h.graphicCalls.push({ purpose, decode });
    const outcome = h.outcomes.shift() ?? 'ok', n = h.graphicCalls.length;
    return track('mg', () => outcome === 'fail' ? { itemId: d.item.id, error: `Motion graphic 'G' (${d.item.id}) could not be rendered: MG_WATCHDOG: t` }
      : { image: { tag: `mg#${n}`, close: () => h.closed.push(`mg#${n}`) }, width: 2, height: 2 });
  },
}));
vi.mock('../apps/web/src/render/sources', () => ({
  picture: async () => track('img', () => { if (h.pictureError) throw h.pictureError; return { image: { tag: 'img' }, width: 2, height: 2 }; }),
}));
vi.mock('../apps/web/src/render/compositor', () => ({ composite: (_c: unknown, _d: unknown, sources: unknown[]) => { h.composited.push(sources); return []; } }));
vi.mock('../apps/web/src/masks/render', () => ({ readyMasks: async () => undefined }));
vi.mock('../apps/web/src/text/fonts', () => ({ loadTextFonts: async () => [] }));
vi.mock('../apps/web/src/captions/fonts', () => ({ loadCaptionFonts: async () => [] }));
vi.mock('../apps/web/src/export/prep', async orig => ({
  ...await orig<object>(),
  prepare: (doc: unknown) => ({ doc, plan: { first: 0, count: 2, fps: 10 }, repaired: [] }),
  precheck: async () => new Map(),
  outputSize: () => ({ width: 2, height: 2 }),
}));
vi.mock('../apps/web/src/render/model', async orig => ({
  ...await orig<object>(),
  planTime: (_p: unknown, n: number) => n * 100,
  encodedTime: (_p: unknown, n: number) => n / 10,
  framePlan: () => ({
    draws: [{ kind: 'motionGraphic', item: { id: 'g1', metadata: {}, details: {} } }, { kind: 'image', item: { id: 'i1', metadata: { assetId: 'a1' }, details: {} } }],
    pending: [],
  }),
}));
vi.mock('../apps/web/src/export/audio', async orig => ({ ...await orig<object>(), hasAudioStream: () => false, exportMix: () => Object.assign(async () => { throw Error('no audio'); }, { close() {} }) }));
vi.mock('../apps/web/src/export/decoders', async orig => ({
  ...await orig<object>(),
  ExportDecoders: class { stats = {}; hasRoom = false; retain() {} isOpen() { return false; } frame() { throw Error('no video'); } sweep() {} closeAll() {} },
}));
vi.mock('../apps/web/src/export/webm', async orig => ({
  ...await orig<object>(),
  negotiateOutput: async () => ({ container: 'mp4', config: { codec: 'avc1.640028' }, packet: 'avc', messages: [], profile: 'High' }),
  negotiateContainerAudio: async () => null,
  outputFormat: () => ({}),
  typedBlob: (b: Blob) => b,
}));
vi.mock('../apps/web/src/export/sinks', async orig => ({
  ...await orig<object>(),
  openSink: async () => ({ message: 'sink', target: {}, fastStart: false, finish: async () => ({ blob: new Blob(), kind: 'memory' }), abort: async () => undefined }),
}));
vi.mock('../apps/web/src/export/prime', () => ({
  primedEncoder: () => ({ state: 'configured', encodeQueueSize: 0, configure() {}, encode() { h.encoded++; }, async flush() {}, close() { this.state = 'closed'; } }),
}));
vi.mock('mediabunny', async orig => ({
  ...await orig<object>(),
  Output: class { addVideoTrack() {} addAudioTrack() {} async start() {} async finalize() {} async cancel() {} },
  EncodedVideoPacketSource: class { async add() {} close() {} },
}));
vi.stubGlobal('OffscreenCanvas', class { getContext() { return { getImageData: () => ({ data: new Uint8ClampedArray(16) }) }; } });
vi.stubGlobal('VideoFrame', class { close() {} });

const { runExport } = await import(process.env.T16_PIPELINE ?? '../apps/web/src/export/pipeline') as typeof import('../apps/web/src/export/pipeline');
const { graphicBitmap } = await import('../apps/web/src/export/graphic');
const run = () => runExport({ store: {} as never, doc: { groups: {}, items: [], tracks: [], layerOrder: [] } as unknown as ProjectDocument, remux: false });
const tags = (sources: unknown[]) => sources.map(s => (s as { image: { tag: string } }).image.tag);

beforeEach(() => {
  Object.assign(h, { outcomes: [], log: [], inFlight: 0, maxInFlight: [], graphicCalls: [], composited: [], encoded: 0, closed: [], pictureError: null });
});

describe('T16 R21 frame loop (T16 R21: retry the frame once at reduced concurrency, then the named error)', () => {
  it('a graphic that fails its first pass: the frame is drawn again one source at a time, the retry\'s sources are composited and encoded, graphicRetries = 1', async () => {
    h.outcomes = ['fail', 'ok', 'ok'] satisfies Outcome[]; // frame 0 first pass, frame 0 retry, frame 1
    const r = await run();
    expect(r.stats.graphicRetries).toBe(1);
    expect(r.frames).toBe(2);
    expect(h.encoded).toBe(2);
    // First pass: both pictures in flight together. Retry: the graphic finishes before the image starts.
    expect(h.log.slice(0, 4)).toEqual(['start mg', 'start img', 'end mg', 'end img']);
    expect(h.log.slice(4, 8)).toEqual(['start mg', 'end mg', 'start img', 'end img']);
    expect(h.maxInFlight.slice(0, 2)).toEqual([1, 2]);
    expect(h.maxInFlight.slice(2, 4)).toEqual([1, 1]);
    // Frame 0 is composited once, with the retry's graphic (mg#2), not the failed pass; frame 1 with its own.
    expect(h.composited.map(tags)).toEqual([['mg#2', 'img'], ['mg#3', 'img']]);
    expect(h.closed).toEqual(['mg#2', 'mg#3']);
  });
  it('no failure: no retry, sources in parallel, graphicRetries = 0', async () => {
    const r = await run();
    expect(r.stats.graphicRetries).toBe(0);
    expect(h.graphicCalls).toHaveLength(2);
    expect(h.composited.map(tags)).toEqual([['mg#1', 'img'], ['mg#2', 'img']]);
  });
  it('a graphic that fails the retry too fails the export as MG_RENDER_FAILED naming it; nothing is encoded', async () => {
    h.outcomes = ['fail', 'fail'];
    await expect(run()).rejects.toMatchObject({ code: 'MG_RENDER_FAILED', message: expect.stringContaining('(g1)') });
    expect(h.graphicCalls).toHaveLength(2);
    expect(h.encoded).toBe(0);
  });
  it('another source\'s failure is not retried: one pass, that error', async () => {
    h.pictureError = Error('image boom');
    await expect(run()).rejects.toThrow('image boom');
    expect(h.graphicCalls).toHaveLength(1);
    expect(h.log.filter(l => l === 'start img')).toHaveLength(1);
  });
  it('the graphic is rendered with the \'capture\' purpose (T08: MG_WATCHDOG retried) and the export\'s graphicBitmap decode', async () => {
    await run();
    expect(h.graphicCalls.length).toBeGreaterThan(0);
    for (const c of h.graphicCalls) { expect(c.purpose).toBe('capture'); expect(c.decode).toBe(graphicBitmap); }
  });
});
