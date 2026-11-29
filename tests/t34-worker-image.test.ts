// SPDX-License-Identifier: AGPL-3.0-only
// T34: a TIFF or HEIC still (decoder 'wasm') decodes in the media worker, not on the main thread (D114). The real sources.ts,
// worker-client.ts and media.worker.ts run over a controlled Worker and `self`; softwareImage and the DOM decoders are mocked.
// t34-worker-image.spec.ts separately checks the worker bitmap against the main-thread one, pixel for pixel, in Chromium.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import type { Draw } from '../apps/web/src/render/model';
import { mediaError } from '../apps/web/src/media/codes';
import { clearSources, imageBitmap, picture, readyImage } from '../apps/web/src/render/sources';
import { composite } from '../apps/web/src/render/compositor';
import type { Source } from '../apps/web/src/render/compositor';

const work = vi.hoisted(() => ({ softwareImage: vi.fn(), makeProxy: vi.fn(), makeThumbnails: vi.fn(), makeWaveform: vi.fn(), analysisFrames: vi.fn(), analysisPcm: vi.fn(), analysisAudio: vi.fn(), cutRange: vi.fn() }));
vi.mock('../apps/web/src/media/work', () => ({ ...work, POSTER_QUALITY: 0.9, THUMB_MAX: 320, fitBox: vi.fn() }));
vi.mock('../apps/web/src/media/probe', () => ({ probeMedia: vi.fn() }));
vi.mock('../apps/web/src/media/resolver', () => ({ resolveSource: vi.fn(), usesProxy: () => false }));
vi.mock('../apps/web/src/mg/frames', () => ({ clearGraphics: vi.fn(), graphicPicture: vi.fn() }));
vi.mock('../apps/web/src/render/decoder-pool', () => ({ decodeFrame: vi.fn(), transientDecodeError: () => false }));
vi.mock('../apps/web/src/render/model', async importOriginal => ({ ...await importOriginal<typeof import('../apps/web/src/render/model')>(), isStackedAlpha: () => false }));

class FakeWorker {
  static made: FakeWorker[] = [];
  sent: unknown[] = []; terminated = 0;
  onmessage: ((e: { data: unknown }) => void) | null = null; onerror: ((e: { message: string }) => void) | null = null;
  constructor() { FakeWorker.made.push(this); }
  postMessage(m: unknown) { this.sent.push(m); }
  terminate() { this.terminated++; }
}
const flush = () => new Promise(r => setTimeout(r, 0));
/** The first worker once its job is posted, waiting up to 5 s (the first dynamic import of worker-client is a real module
 *  load); undefined when no worker job is made. */
async function job() { for (const end = Date.now() + 5000; Date.now() < end && !FakeWorker.made[0]?.sent.length;) await flush(); return FakeWorker.made[0]; }

const item = (assetId = 'asset-one'): RecordData => ({ id: 'image-one', type: 'image', metadata: { assetId }, details: { name: 'phone.heic' } });
const wasm = (orientation?: number): Asset => ({ id: 'asset-one', type: 'image', name: 'phone.heic', mimeType: 'image/heic',
  media: { container: 'heif', decoder: 'wasm', ...orientation === undefined ? {} : { image: { width: 64, height: 96, orientation } } } } as Asset);
const bitmapOf = (width: number, height: number) => ({ width, height, close: vi.fn() }) as unknown as ImageBitmap;

let stored: Blob, read: ReturnType<typeof vi.fn>, readRow: ReturnType<typeof vi.fn>, store: ProjectStore, createBitmap: ReturnType<typeof vi.fn>;
const canvas = { width: 64, height: 96 };
/** The worker's `self`: media.worker.ts sets onmessage on it at its first import, so every test that runs the op shares it. */
const self = { onmessage: null as ((e: { data: unknown }) => Promise<void>) | null, postMessage: vi.fn() };
beforeEach(() => {
  FakeWorker.made = [];
  stored = new Blob(['tiled heic bytes']);
  read = vi.fn(async () => stored); readRow = vi.fn(async () => wasm(6));
  store = { media: { read }, row: readRow } as unknown as ProjectStore;
  work.softwareImage.mockReset().mockResolvedValue(canvas);
  createBitmap = vi.fn(async (source: { width: number; height: number }) => bitmapOf(source instanceof Blob ? 32 : source.width, source instanceof Blob ? 24 : source.height));
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('createImageBitmap', createBitmap);
});
afterEach(() => { clearSources(); vi.unstubAllGlobals(); });

describe('T34 imageBitmap: a wasm still decodes in the media worker', () => {
  it.each([[6, 6], [undefined, 1]])('probed orientation %j: the blob and orientation %i go to one worker job, and its bitmap is the result', async (probed, sent) => {
    readRow.mockResolvedValue(wasm(probed));
    const pending = imageBitmap(store, item()), worker = await job();
    expect(FakeWorker.made).toHaveLength(1);
    expect(worker?.sent).toHaveLength(1);
    expect(worker!.sent[0]).toMatchObject({ op: 'image', orientation: sent });
    expect((worker!.sent[0] as { blob: Blob }).blob).toBe(stored);
    const bitmap = bitmapOf(64, 96);
    worker!.onmessage!({ data: { ok: true, result: bitmap } });
    expect(await pending).toBe(bitmap); expect(readyImage(item())).toBe(bitmap);
    expect(worker!.terminated).toBe(1);
    expect(work.softwareImage).not.toHaveBeenCalled(); expect(createBitmap).not.toHaveBeenCalled();
  });
  it('a second call for the same asset reuses the cached decode: one worker job', async () => {
    const first = imageBitmap(store, item()), worker = await job(), bitmap = bitmapOf(64, 96);
    expect(FakeWorker.made).toHaveLength(1);
    worker!.onmessage!({ data: { ok: true, result: bitmap } });
    await first;
    const second = imageBitmap(store, { ...item(), id: 'image-two' });
    expect(second).toBe(first); expect(await second).toBe(bitmap);
    await flush();
    expect(FakeWorker.made).toHaveLength(1); expect(read).toHaveBeenCalledTimes(1);
  });
});

describe('T34 a worker failure is the failed image, with the same capture failure as the main-thread path', () => {
  const draw = { kind: 'image', item: item() } as unknown as Draw;
  // Today's main-thread path: failure() keeps a MediaError's code and message, and names an error with no code DECODE_ERROR.
  const expected = (code: string, category: string, recovery: string, message: string) =>
    ({ failed: { text: `Image 'phone.heic' (image-one) could not be decoded: ${code}: ${message}`, code, category, recovery, message } });
  it.each([
    { label: 'a MediaError', posted: { code: 'CORRUPT_FILE', message: 'The HEIC grid is cut short.' }, want: mediaError('CORRUPT_FILE', 'The HEIC grid is cut short.') },
    { label: 'an error with no code', posted: { message: 'no picture decoded' }, want: mediaError('DECODE_ERROR', 'no picture decoded') },
  ])('$label: imageBitmap is failed, the error is kept, and the capture failure carries its code and message', async ({ posted, want }) => {
    const pending = imageBitmap(store, item()), worker = await job();
    expect(worker?.sent).toHaveLength(1);
    worker!.onmessage!({ data: { ok: false, error: posted } });
    expect(await pending).toBe('failed'); expect(readyImage(item())).toBe('failed');
    expect(await picture(store, draw, undefined, 'capture')).toEqual(expected(want.code, want.category, want.recovery!, want.message));
    expect(await picture(store, draw, undefined)).toBe('failed');
    expect(FakeWorker.made).toHaveLength(1); expect(work.softwareImage).not.toHaveBeenCalled();
  });

  // Lane A 20:27: every failure caught inside the worker gives the main-thread code (failure(), render/sources.ts l.109-110: a
  // StoreError keeps its code, anything else is DECODE_ERROR with its message); a crash (onerror) has no main-thread counterpart
  // and is EXTRACTION_FAILED (system_error, retry). Each row runs sources.ts -> worker-client.ts -> media.worker.ts, the fake
  // Worker's job relayed to the real op; the expected failures are literals from the codes.ts rows.
  /** Each fillRect composite() makes for one source, with the fillStyle in force (the recording ctx of t06-render-model.test.ts). */
  function fills(source: Source) {
    const state: Record<string | symbol, unknown> = {}, calls: { rect: unknown[]; style: unknown }[] = [];
    const ctx = new Proxy({}, {
      get: (_t, k) => k in state ? state[k] : (...a: unknown[]) => { if (k === 'fillRect') calls.push({ rect: a, style: state.fillStyle }); },
      set: (_t, k, v) => { state[k] = v; return true; },
    }) as unknown as CanvasRenderingContext2D;
    const boxed = { ...draw, box: { W: 64, H: 96 }, alpha: 1, blend: 'source-over', matrix: [1, 0, 0, 1, 0, 0], radius: 0, effects: [] } as unknown as Draw;
    composite(ctx, [boxed], [source], { width: 64, height: 96 }, 'clear');
    return calls;
  }
  /** The failed decode's cache entry (T29: 'failed' kept per asset with its error, no second decode) and its draw: the preview
   *  'failed' and the capture { failed } both fill the box with MISSING_MEDIA #374151 (compositor.ts content(), isFailed). */
  async function settledFailure(pending: Promise<ImageBitmap | 'failed'>, worker: FakeWorker, want: ReturnType<typeof expected>) {
    expect(await pending).toBe('failed'); expect(readyImage(item())).toBe('failed'); expect(worker.terminated).toBe(1);
    const again = imageBitmap(store, { ...item(), id: 'image-two' });
    expect(again).toBe(pending); expect(await again).toBe('failed');
    const captured = await picture(store, draw, undefined, 'capture'), previewed = await picture(store, draw, undefined);
    expect(captured).toEqual(want); expect(previewed).toBe('failed');
    for (const source of [previewed, captured]) expect(fills(source)).toEqual([{ rect: [0, 0, 64, 96], style: '#374151' }]);
    await flush(); expect(FakeWorker.made).toHaveLength(1); expect(read).toHaveBeenCalledTimes(1);
  }
  it.each([
    { label: '(a) a MediaError', thrown: () => mediaError('CORRUPT_FILE', 'The HEIC grid is cut short.'), thrownCode: 'CORRUPT_FILE',
      want: expected('CORRUPT_FILE', 'user_error', 'user_fixable', 'The HEIC grid is cut short.') },
    { label: '(b) a DOMException with a numeric code', thrown: () => new DOMException('The canvas could not be made.', 'InvalidStateError'), thrownCode: 11,
      want: expected('DECODE_ERROR', 'system_error', 'our_bug', 'The canvas could not be made.') },
    { label: '(b) an error with an errno name', thrown: () => Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT', errno: -2 }), thrownCode: 'ENOENT',
      want: expected('DECODE_ERROR', 'system_error', 'our_bug', 'ENOENT: no such file or directory') },
  ])('$label thrown in the worker decode, end to end: failed, cached, the main-thread capture failure, the grey fill', async ({ thrown, thrownCode, want }) => {
    const error = thrown();
    expect((error as { code?: unknown }).code).toBe(thrownCode);
    work.softwareImage.mockRejectedValue(error);
    vi.stubGlobal('self', self); await import('../apps/web/src/media/media.worker');
    const pending = imageBitmap(store, item()), worker = await job();
    expect(worker?.sent).toHaveLength(1);
    self.postMessage.mockReset().mockImplementation((m: unknown) => worker!.onmessage!({ data: m }));
    await self.onmessage!({ data: worker!.sent[0] });
    expect(work.softwareImage).toHaveBeenCalledExactlyOnceWith(stored, 6);
    await settledFailure(pending, worker!, want);
  });
  it('(c) the worker crashes (onerror): EXTRACTION_FAILED (system_error, retry), failed, cached, the grey fill', async () => {
    const pending = imageBitmap(store, item()), worker = await job();
    expect(worker?.sent).toHaveLength(1);
    worker!.onerror!({ message: 'Uncaught RangeError: Array buffer allocation failed' });
    expect(work.softwareImage).not.toHaveBeenCalled();
    await settledFailure(pending, worker!, expected('EXTRACTION_FAILED', 'system_error', 'retry', 'Uncaught RangeError: Array buffer allocation failed'));
  });
});

describe('T34 the media worker op', () => {
  beforeEach(() => { self.postMessage.mockReset(); vi.stubGlobal('self', self); });
  it('calls softwareImage(blob, orientation) once and posts the ImageBitmap in the transfer list', async () => {
    await import('../apps/web/src/media/media.worker');
    const blob = new Blob(['tiff bytes']), info = wasm(6).media;
    await self.onmessage!({ data: { op: 'image', blob, info, orientation: 6 } });
    expect(work.softwareImage).toHaveBeenCalledExactlyOnceWith(blob, 6);
    expect(createBitmap).toHaveBeenCalledExactlyOnceWith(canvas);
    const bitmap = await createBitmap.mock.results[0].value;
    expect(self.postMessage).toHaveBeenCalledExactlyOnceWith({ ok: true, result: bitmap }, [bitmap]);
    expect(work.makeProxy).not.toHaveBeenCalled();
  });
  // runWorker (unchanged) builds a MediaError from any posted code, and a code that is not a media code (a DOMException's number,
  // an FS errno name) throws there and never settles. On the main thread such an error is DECODE_ERROR with its message (failure()).
  it.each([['a DOMException number', 11], ['an errno name', 'ENOENT']])('a decode error with %s posts no code, only its message', async (_label, code) => {
    await import('../apps/web/src/media/media.worker');
    work.softwareImage.mockRejectedValue(Object.assign(new Error('The canvas could not be made.'), { code }));
    await self.onmessage!({ data: { op: 'image', blob: new Blob(['tiff bytes']), info: wasm(1).media, orientation: 1 } });
    expect(work.softwareImage).toHaveBeenCalledTimes(1);
    expect(self.postMessage).toHaveBeenCalledExactlyOnceWith({ ok: false, error: { code: undefined, message: 'The canvas could not be made.', category: undefined, recovery: undefined } });
  });
  it('a media code is kept', async () => {
    await import('../apps/web/src/media/media.worker');
    work.softwareImage.mockRejectedValue(mediaError('CORRUPT_FILE', 'The HEIC grid is cut short.'));
    await self.onmessage!({ data: { op: 'image', blob: new Blob(['heic bytes']), info: wasm(1).media, orientation: 1 } });
    expect(self.postMessage).toHaveBeenCalledExactlyOnceWith({ ok: false, error: { code: 'CORRUPT_FILE', message: 'The HEIC grid is cut short.', category: 'user_error', recovery: 'user_fixable' } });
  });
});

describe('T34 unchanged paths: no worker', () => {
  it('a browser-decoded still (no decoder wasm) decodes the stored blob on the main thread', async () => {
    readRow.mockResolvedValue({ ...wasm(6), name: 'o6.jpg', mimeType: 'image/jpeg', media: { container: 'jpeg', image: { width: 64, height: 96, orientation: 6 } } });
    const result = await imageBitmap(store, item());
    expect(createBitmap).toHaveBeenCalledExactlyOnceWith(stored); expect(result).toBe(await createBitmap.mock.results[0].value);
    await flush(); expect(FakeWorker.made).toEqual([]); expect(work.softwareImage).not.toHaveBeenCalled();
  });
  it('an SVG draws through an <img> and a canvas on the main thread', async () => {
    const svgCanvas = { width: 0, height: 0, getContext: vi.fn(() => ({ drawImage: vi.fn() })) };
    vi.stubGlobal('Image', class { src = ''; decode = vi.fn(async () => undefined); });
    vi.stubGlobal('document', { createElement: vi.fn(() => svgCanvas) });
    readRow.mockResolvedValue({ ...wasm(1), name: 'picture.svg', mimeType: 'image/svg+xml', media: { container: 'svg+xml', image: { width: 512, height: 512, orientation: 1 } } });
    expect(await imageBitmap(store, item())).toMatchObject({ width: 2048, height: 2048 });
    expect(createBitmap).toHaveBeenCalledExactlyOnceWith(svgCanvas);
    await flush(); expect(FakeWorker.made).toEqual([]); expect(work.softwareImage).not.toHaveBeenCalled();
  });
});
