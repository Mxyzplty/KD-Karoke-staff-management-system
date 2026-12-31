// SPDX-License-Identifier: AGPL-3.0-only
// T51, red first: when a model run fails, the model library starts no other run in that worker, and each later one ends with the old error. So a
// model request that ends with ANALYSIS_FAILED ends its worker, and a step that waited in it runs again in a new one. An error that the analysis
// code raises itself (BEATS_NOT_MUSIC, for example) ends no worker. The real AnalysisService over a fake worker that has this fault; the real
// prepareAsset and steps where a clip is prepared. Known limit (prepare.ts): a step whose worker was ended by another request runs again at most
// twice, so a step that waits behind three failing ones can still end with an error. Synthetic data only.
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ svc: undefined as unknown as object }));
vi.mock('../apps/web/src/media/worker-client', () => ({ runWorker: vi.fn(), browserSteps: vi.fn() }));
// The steps reach the worker through the `analysisService` singleton: here it forwards to this test's own AnalysisService.
vi.mock('../apps/web/src/analysis/service', async original => ({
  ...await original<typeof import('../apps/web/src/analysis/service')>(),
  analysisService: new Proxy({}, { get: (_t, key) => { const v = Reflect.get(h.svc, key); return typeof v === 'function' ? v.bind(h.svc) : v; } }),
}));

import { ProjectStore } from '../apps/web/src/store/database';
import type { Asset } from '../apps/web/src/store/model';
import type { MediaStore } from '../apps/web/src/store/media';
import { mediaError } from '../apps/web/src/media/codes';
import { uploadToLibrary } from '../apps/web/src/media/ingest';
import { prepareAsset } from '../apps/web/src/media/prepare';
import type { PreparationRecord, Steps } from '../apps/web/src/media/prepare';
import { runWorker } from '../apps/web/src/media/worker-client';
import { AnalysisService } from '../apps/web/src/analysis/service';
import { analysisStep, embeddingsStep } from '../apps/web/src/analysis/steps';
import { AnalysisError } from '../apps/web/src/analysis/types';
import type { AssetInput } from '../apps/web/src/analysis/types';
import type { AnalysisRequest } from '../apps/web/src/analysis/protocol';

const real = (ms: number) => new Promise<void>(res => setTimeout(res, ms));
/** Longer than the page needs to end a worker that it wants to end. */
const quiet = () => real(30);
/** The answer, or a clear error when none comes. */
async function soon<T>(answer: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after 5 s: ${what}`)), 5000); });
  try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
}

type Task = AnalysisRequest['task'];
/** The tasks that run a model. */
const MODEL = new Set<Task>(['transcribe', 'beats', 'describe', 'index', 'search', 'embed']);
/** A failed model run: the worker gives this code to every error that has none. */
const FAILED = new AnalysisError('ANALYSIS_FAILED', 'synthetic: the model run failed');
/** The index of a clip whose name starts with "bad" fails, each time. */
const badIndex = (request: AnalysisRequest) => request.task === 'index' && request.asset.filename.startsWith('bad') ? FAILED : undefined;
const clip = (id: string, filename = `${id}.mp4`): AssetInput => ({ id, filename, type: 'video', duration: 4 });
const DESCRIBED = { summary: 'synthetic', tags: [], segments: [] };

/** A page with its own service. `broken`: the error that a model request ends with, if any. */
function rig(broken: (request: AnalysisRequest) => AnalysisError | undefined) {
  const workers: FakeWorker[] = [], holds = new Map<Task, Promise<void>>();
  /** Answers one request after another, as the real worker does. It is gone some milliseconds after the first `close`. */
  class FakeWorker {
    asked: Task[] = []; ends = 0; alive = true;
    /** How many older workers were not gone when this one was made. */
    beside = workers.filter(w => w.alive).length;
    private go!: () => void;
    gone = new Promise<void>(res => { this.go = res; });
    private line: Promise<unknown> = Promise.resolve();
    private open = new Set<(error: Error) => void>();
    /** The error of the first failed model run: no later run starts. */
    private stuck?: AnalysisError;
    private entries = new Map<string, unknown>();
    init() { return Promise.resolve({ value: true }); }
    run(request: AnalysisRequest) {
      if (this.ends) return Promise.reject(new AnalysisError('ANALYSIS_CANCELLED', 'The analysis worker is closed.'));
      this.asked.push(request.task);
      return new Promise<{ value: unknown }>((resolve, reject) => {
        this.open.add(reject);
        this.line = this.line.then(async () => {
          await real(1); await holds.get(request.task);
          if (!this.open.delete(reject)) return; // closed meanwhile
          const error = MODEL.has(request.task) ? this.stuck ?? broken(request) : undefined;
          if (error?.code === 'ANALYSIS_FAILED') this.stuck = error;
          if (error) reject(error); else resolve({ value: this.answer(request) });
        });
      });
    }
    private answer(request: AnalysisRequest): unknown {
      switch (request.task) {
        case 'describe': return DESCRIBED;
        case 'index': this.entries.set(request.asset.id, { asset: request.asset, chunks: [], transcript: null }); return true;
        case 'restore': this.entries.set(request.entry.asset.id, request.entry); return true;
        case 'entry': return { entry: this.entries.get(request.assetId) ?? null, embedder: 'synthetic' };
        case 'search': return { query: request.request.query, results: [...this.entries.keys()] }; // the clips that this worker can find
        default: return `${request.task} done`;
      }
    }
    close(error: Error = new AnalysisError('ANALYSIS_CANCELLED', 'Analysis was cancelled.')) {
      if (!this.ends++) setTimeout(() => { this.alive = false; this.go(); }, 5);
      for (const reject of this.open) reject(error);
      this.open.clear();
    }
  }
  const svc = new AnalysisService('/models/', (() => { const w = new FakeWorker(); workers.push(w); return w; }) as never);
  vi.spyOn(svc, 'available').mockResolvedValue({ analysis: true, transcription: true, embeddings: true, beats: true });
  h.svc = svc;
  return {
    svc, workers,
    /** Each worker stops at this task until the returned function is called. */
    hold(task: Task) { let free!: () => void; holds.set(task, new Promise<void>(res => { free = res; })); return free; },
    describe: () => soon(svc.request({ task: 'describe', frames: [], duration: 1 }), 'description'),
    work: () => workers.map(w => w.asked),
    /** How often each worker was ended; and no worker was made beside an older one. */
    ended(times: number[]) {
      expect(workers.map(w => w.ends), 'ends of each worker').toEqual(times);
      expect(workers.map(w => w.beside), 'older workers not gone when each one was made').toEqual(workers.map(() => 0));
    },
  };
}
const WORK = 'the requests of each worker';

const opened: ProjectStore[] = [];
let tick = Date.parse('2026-12-31T00:00:00Z');
afterEach(async () => { vi.restoreAllMocks(); vi.mocked(runWorker).mockReset(); for (const s of opened.splice(0)) await s.close(); });
const INFO = { container: 'mp4', mimeType: 'video/mp4', durationMs: 4000, video: { displayWidth: 640, displayHeight: 360 }, audio: null, image: null, capturedAt: null, latitude: null, longitude: null, decoder: null };
/** A library with these clips, and what is stored for them. */
async function library(...names: string[]) {
  const files = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { files.set(id, blob); }), read: vi.fn(async id => { const b = files.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; }),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') files.delete(id); }), list: vi.fn(async () => [...files.keys()]),
  };
  vi.mocked(runWorker).mockImplementation((async ({ times }: { times: number[] }) => times.map(timestamp => ({ timestamp, width: 2, height: 2, data: new Uint8ClampedArray(16) }))) as never);
  const store = new ProjectStore(crypto.randomUUID(), () => tick++, media); opened.push(store);
  const assets = (await uploadToLibrary(store, names.map(n => new File([`synthetic ${n}`], n)), async () => 'rename', { prepare: false })).assets;
  return {
    store, clips: names.map(n => assets.find(a => a.name === n)!),
    /** The preparation of a clip with this one model step. */
    prepare: (asset: Asset, step: Partial<Steps>) => soon(prepareAsset(store, asset.id, { steps: { probe: async () => INFO as never, ...step } }), `preparation of ${asset.name}`),
    stored: (asset: Asset) => store.row<Asset>('assets', asset.id),
    /** The clip is ready, and its index step has the error of its own model run, not the one of an ended worker. */
    async ownError(asset: Asset) {
      expect(await store.row<Asset>('assets', asset.id)).toMatchObject({ processing_status: 'ready', last_error_code: 'EMBEDDING_FAILED', processing_steps: { embeddings_description: 'failed', embeddings_transcript: 'failed' } });
      expect((await store.row<PreparationRecord>('preparations', asset.id))?.stepErrors).toEqual({ embeddings: { code: 'ANALYSIS_FAILED', message: FAILED.message } });
      expect(await store.row('search_index', asset.id)).toBeUndefined();
    },
  };
}
const INDEX = { embeddings: embeddingsStep }, DESCRIPTION = { analysis: analysisStep };

describe('T51 a failed model run ends its worker', () => {
  it('row 1: an index fails: the caller gets its own error, the worker is ended once, and the next description runs in a new one', async () => {
    const { svc, workers, describe, work, ended } = rig(badIndex);
    await expect(soon(svc.index(clip('a', 'bad.mp4'), null, null), 'index')).rejects.toBe(FAILED); await quiet();
    expect(workers[0].ends, 'ends of the worker of the failed run').toBe(1);
    expect(await describe()).toBe(DESCRIBED); await quiet();
    expect(work(), WORK).toEqual([['index', 'entry'], ['describe']]); ended([1, 0]);
  });
  it('row 2: the description of the next clip waits in the worker when the index fails: it runs again, once, in a new worker, and the clip is complete', async () => {
    const { hold, work, ended } = rig(badIndex), free = hold('index'), { store, clips: [bad, next], prepare, stored, ownError } = await library('bad.mp4', 'next.mp4');
    const first = prepare(bad, INDEX); await vi.waitFor(() => expect(work()).toEqual([['index', 'entry']]));
    const second = prepare(next, DESCRIPTION); await vi.waitFor(() => expect(work()).toEqual([['index', 'entry', 'describe']]));
    free(); expect(await Promise.all([first, second])).toEqual(['prepared', 'prepared']);
    expect((await stored(next))?.last_error_code, 'error code of the clip that waited').toBeNull();
    expect(await stored(next)).toMatchObject({ processing_status: 'ready', processing_steps: { analysis: 'complete' } });
    expect(await store.row('analyses', next.id)).toMatchObject({ analysis: DESCRIBED });
    await ownError(bad); await quiet();
    expect(work(), WORK).toEqual([['index', 'entry', 'describe'], ['describe']]); ended([1, 0]);
  });
  it('row 3: a search after the failed index runs in a new worker and finds the clip whose index is stored', async () => {
    const { svc, work, ended } = rig(badIndex), { store, clips: [good, bad], prepare, ownError } = await library('good.mp4', 'bad.mp4');
    for (const asset of [good, bad]) expect(await prepare(asset, INDEX)).toBe('prepared');
    await ownError(bad);
    await expect(soon(svc.search(store, { query: 'cut' } as never), 'search')).resolves.toEqual({ query: 'cut', results: [good.id] }); await quiet();
    expect(work(), WORK).toEqual([['index', 'entry', 'index', 'entry'], ['restore', 'search']]); ended([1, 0]);
  });
  it('row 4: two clips at once whose index always fails: each one ends with its own error, two workers and no more, each ended once; the next description runs in a third one', async () => {
    const { workers, hold, describe, work, ended } = rig(badIndex), free = hold('index'), { clips, prepare, ownError } = await library('bad1.mp4', 'bad2.mp4');
    const done = Promise.all(clips.map(asset => prepare(asset, INDEX))); await vi.waitFor(() => expect(work()).toEqual([['index', 'entry', 'index', 'entry']]));
    free(); expect(await done).toEqual(['prepared', 'prepared']); for (const asset of clips) await ownError(asset); await quiet();
    expect(workers.length, 'workers for two failed runs').toBe(2); ended([1, 1]);
    expect(await describe()).toBe(DESCRIBED); await quiet();
    expect(work(), WORK).toEqual([['index', 'entry', 'index', 'entry'], ['index', 'entry'], ['describe']]); ended([1, 1, 0]);
  });
  it('row 5 guard: a clip whose index always fails: the step is asked once and not started again by itself', async () => {
    const { work } = rig(badIndex), { clips: [bad], prepare, ownError } = await library('bad.mp4');
    expect(await prepare(bad, INDEX)).toBe('prepared'); await quiet(); await ownError(bad);
    expect(work(), WORK).toEqual([['index', 'entry']]);
  });
  it('row 6 guard: an error that the analysis code raises itself does not end the worker', async () => {
    const own: Partial<Record<Task, AnalysisError>> = { describe: new AnalysisError('INVALID_ANALYSIS_INPUT', 'synthetic'), beats: new AnalysisError('BEATS_NOT_MUSIC', 'synthetic') };
    const { svc, describe, work, ended } = rig(request => own[request.task]);
    await expect(describe()).rejects.toBe(own.describe);
    await expect(soon(svc.request({ task: 'beats', pcm: { sampleRate: 16000, channels: 1, data: [new Float32Array(16)] }, asset: { filename: 'talk.mp3', type: 'audio' } }), 'beats')).rejects.toBe(own.beats);
    expect(await soon(svc.index(clip('a'), null, null), 'index')).toMatchObject({ id: 'a' }); await quiet();
    expect(work(), WORK).toEqual([['describe', 'beats', 'index', 'entry']]); ended([0]);
  });
});
