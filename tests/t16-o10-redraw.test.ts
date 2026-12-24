// SPDX-License-Identifier: AGPL-3.0-only
// T16 O10 (landing review P3-3; lane A ruling 29 Nov 08:2x): the export frame loop's device-loss redraw, export/pipeline.ts l.238-247,
// in the real runExport. The harness is t16-mg-frame-retry.test.ts's: prep, the frame plan, the pictures, the encoder, the sink and
// Mediabunny are stubbed. For the loop itself, only the effects module's backend and loss counter (render/effects effectsBackend,
// effectsDeviceLosses) and the compositor's composite are stubbed, through vi.mock. Every call to the three goes into h.log, and the
// counts come from the stubs (h.log, h.composites, h.encoded), never from the pipeline's result.
// A loss "during the wait": the scripted composite call queues a microtask that adds one loss. It runs after composite returns and before
// nextTask's message arrives, as a device.lost callback does. Losses come only from the composite calls listed in h.lossAt (at most 2),
// so a mutant of the loop cannot loop forever. The backend stays 'webgpu' on every call in rows (a) to (c), the redraw included.
// One frame, n = 2 (plan.first 2), so the message's "frame 2" is n, not the loop index k = 0.
// Oracle: "O10" = T16a notes O10 and pipeline.ts l.9-10: a frame drawn on WebGPU waits one task; a loss reported meanwhile draws it once
// more; a second loss fails it as WEBGL_UNSUPPORTED (D26: never a blank frame). Another backend does not wait.
// Red: the uncommitted mutants m1 (drop l.245's break) and m2 (drop l.246's throw), run once (Deviation from D115 red-first (lane A
// 29 Nov): the red is an uncommitted record).
import { beforeEach, expect, it, vi } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { runExport } from '../apps/web/src/export/pipeline';

const h = vi.hoisted(() => ({
  backend: 'webgpu' as string | null, lossAt: [] as number[], losses: 0, composites: 0, encoded: 0, log: [] as string[],
}));
vi.mock('../apps/web/src/render/effects', async orig => ({
  ...await orig<object>(),
  effectsBackend: () => { h.log.push('backend'); return h.backend; },
  effectsDeviceLosses: () => { h.log.push(`losses=${h.losses}`); return h.losses; },
}));
vi.mock('../apps/web/src/render/compositor', () => ({
  composite: () => {
    const c = ++h.composites;
    h.log.push(`composite ${c}`);
    if (h.lossAt.includes(c)) queueMicrotask(() => { h.losses++; h.log.push(`loss ${h.losses}`); });
    return [];
  },
}));
vi.mock('../apps/web/src/mg/frames', () => ({ graphicCache: async () => null, graphicPicture: async () => null }));
vi.mock('../apps/web/src/render/sources', () => ({ picture: async () => ({ image: { tag: 'img' }, width: 2, height: 2 }) }));
vi.mock('../apps/web/src/masks/render', () => ({ readyMasks: async () => undefined }));
vi.mock('../apps/web/src/text/fonts', () => ({ loadTextFonts: async () => [] }));
vi.mock('../apps/web/src/captions/fonts', () => ({ loadCaptionFonts: async () => [] }));
vi.mock('../apps/web/src/export/prep', async orig => ({
  ...await orig<object>(),
  prepare: (doc: unknown) => ({ doc, plan: { first: 2, count: 1, fps: 10 }, repaired: [] }),
  precheck: async () => new Map(),
  outputSize: () => ({ width: 2, height: 2 }),
}));
vi.mock('../apps/web/src/render/model', async orig => ({
  ...await orig<object>(),
  planTime: (_p: unknown, n: number) => n * 100,
  encodedTime: (_p: unknown, n: number) => n / 10,
  framePlan: () => ({ draws: [{ kind: 'image', item: { id: 'i1', metadata: { assetId: 'a1' }, details: {} } }], pending: [] }),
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

type Outcome = { status: 'completed'; frames: number } | { status: 'failed'; code: unknown; message: unknown };
/** The run, settled: a failure is a value here, so a mutant's red is this file's assert, not a thrown error. */
const run = (): Promise<Outcome> => runExport({ store: {} as never, doc: { groups: {}, items: [], tracks: [], layerOrder: [] } as unknown as ProjectDocument, remux: false })
  .then(r => ({ status: 'completed' as const, frames: r.frames }), (e: { code?: unknown; message?: unknown }) => ({ status: 'failed' as const, code: e?.code, message: e?.message }));
const seen = (outcome: Outcome) => ({ outcome, composites: h.composites, encoded: h.encoded, log: h.log });
const T = 'T16 O10 (landing review P3-3; lane A 29 Nov 08:2x)';
const MS = 5000;

beforeEach(() => { Object.assign(h, { backend: 'webgpu', lossAt: [], losses: 0, composites: 0, encoded: 0, log: [] }); });

it(`${T} (a): WebGPU, no loss during the wait: one composite, the loss counter read again after the wait, completed`, async () => {
  expect(seen(await run())).toEqual({
    outcome: { status: 'completed', frames: 1 }, composites: 1, encoded: 1,
    log: ['losses=0', 'composite 1', 'backend', 'losses=0'],
  });
}, MS);

it(`${T} (b): WebGPU, one loss during the first wait: one redraw (two composites), completed`, async () => {
  h.lossAt = [1];
  expect(seen(await run())).toEqual({
    outcome: { status: 'completed', frames: 1 }, composites: 2, encoded: 1,
    log: ['losses=0', 'composite 1', 'backend', 'loss 1', 'losses=1', 'losses=1', 'composite 2', 'backend', 'losses=1'],
  });
}, MS);

it(`${T} (c): WebGPU, a loss during the first wait and another during the redraw's wait: failed WEBGL_UNSUPPORTED, lost again, naming frame 2`, async () => {
  h.lossAt = [1, 2];
  expect(seen(await run())).toEqual({
    outcome: { status: 'failed', code: 'WEBGL_UNSUPPORTED', message: 'The GPU device was lost again while frame 2 was redrawn.' }, composites: 2, encoded: 0,
    log: ['losses=0', 'composite 1', 'backend', 'loss 1', 'losses=1', 'losses=1', 'composite 2', 'backend', 'loss 2', 'losses=2'],
  });
}, MS);

it(`${T} (d): a backend other than WebGPU (webgl2): no wait (the loss counter is not read after composite), one composite, completed`, async () => {
  h.backend = 'webgl2';
  expect(seen(await run())).toEqual({
    outcome: { status: 'completed', frames: 1 }, composites: 1, encoded: 1,
    log: ['losses=0', 'composite 1', 'backend'],
  });
}, MS);
