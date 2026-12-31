// SPDX-License-Identifier: AGPL-3.0-only
// T47, red first: a local model step ends when it stands still, not when it is slow. The worker reports each finished part of
// its work (`onProgress`). A description or a transcription ends 5 minutes after `started` or after the last report, with the
// error it has today. Rows 1 to 5: real prepareAsset, the real steps and a real AnalysisService over a fake worker that keeps
// the worker's serial queue; frame and sound extraction (runWorker) is mocked, and time is fake, as in t37-step-deadlines.
// Rows 6 and 7: the real analysis.worker.ts, engine and models; only the model library is mocked.
// Row 8: the real AnalysisWorker over a fake browser Worker. Synthetic data only.
import 'fake-indexeddb/auto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

/** Rows 6 and 7. `log`: what happened in the worker, in order: 'load' per model file set, the name of each finished part,
 *  'prompt' per pass over a piece of speech, 'report'. `tokens`: how many tokens each piece of speech writes. `decodes`: the options of each speech decode, without the
 *  streamer. */
const h = vi.hoisted(() => ({ svc: undefined as unknown as object, log: [] as string[], tokens: [3, 3], decodes: [] as object[] }));
vi.mock('../apps/web/src/media/worker-client', () => ({ runWorker: vi.fn(), browserSteps: vi.fn() }));
// The steps reach the worker through the `analysisService` singleton: here it forwards to this test's own AnalysisService.
vi.mock('../apps/web/src/analysis/service', async original => ({
  ...await original<typeof import('../apps/web/src/analysis/service')>(),
  analysisService: new Proxy({}, { get: (_t, key) => { const v = Reflect.get(h.svc, key); return typeof v === 'function' ? v.bind(h.svc) : v; } }),
}));
// Rows 6 and 7: a model library whose every call answers at once. Each call writes its part to the log when the part is finished.
vi.mock('@huggingface/transformers', () => {
  type GenerateOptions = { num_frames?: number; streamer?: { put(value: unknown): void; end(): void } };
  class Tensor { constructor(public type: string, public data: unknown, public dims: number[]) {} }
  class RawImage { size: number[]; constructor(public data: unknown, public width: number, public height: number, public channels: number) { this.size = [width, height]; } }
  const loads = (value: unknown) => ({ from_pretrained: async () => { h.log.push('load'); return value; } });
  /** A model that is called like a function. */
  const model = (part: string, output: () => unknown) => async () => { h.log.push(part); return output(); };
  /** One processor for every model: each uses the methods it needs. */
  const processor = Object.assign(async () => ({}), {
    construct_prompts: (task: string) => task,
    batch_decode: () => [`Scene ${h.log.filter(e => e === 'frame').length}`], // each frame has its own text, so its own segment
    post_process_generation: (text: string, task: string) => ({ [task]: text }),
    post_process_speaker_diarization: (_logits: unknown, length: number) => [[{ id: 1, start: 0, end: length / 16000, confidence: 1 }]], // voice everywhere
  });
  const sound = Object.assign(model('sound window', () => ({ logits: { data: Float32Array.of(5, -5) } })), { config: { id2label: { 0: 'Speech', 1: 'Music' } } }); // speech, no music
  /** As in Transformers.js 4.3.2: one `generate` call per piece of speech, which makes as many passes as the piece needs (here
   *  at most 440 tokens each). Each pass gives the streamer its whole prompt once, then each token, then `end`. The pipeline
   *  calls `generate` as it is at that moment: models.ts wraps it. */
  const speech = () => {
    const whisper = Object.assign(model('language', () => ({ logits: new Tensor('float32', Float32Array.of(5, 0), [1, 1, 2]) })), {
      generation_config: { decoder_start_token_id: 0, lang_to_id: { '<|en|>': 0, '<|id|>': 1 } },
      _extract_token_timestamps: () => undefined,
      generate: async ({ streamer, ...options }: GenerateOptions): Promise<unknown> => {
        h.decodes.push(options);
        const tokens = h.tokens[h.log.filter(e => e === 'piece of speech').length];
        for (let token = 0; token < tokens;) {
          h.log.push('prompt'); streamer?.put([[1n, 2n, 3n, 4n]]);
          for (const end = Math.min(tokens, token + 440); token < end; token++) { h.log.push('token'); streamer?.put([[BigInt(token)]]); }
          streamer?.end();
        }
        h.log.push('piece of speech');
        return {};
      },
    });
    return Object.assign(async (_samples: unknown, options: GenerateOptions) => {
      for (let piece = 0; piece < h.tokens.length; piece++) await whisper.generate({ ...options, num_frames: 3000 });
      return { text: ' hello', chunks: [{ text: ' hello', timestamp: [1, 2] }] };
    }, { model: whisper, processor, dispose: async () => {} });
  };
  return {
    env: { version: '4.3.2', backends: { onnx: { wasm: {} } } }, Tensor, RawImage,
    pipeline: async (task: string) => { h.log.push('load'); return task === 'audio-classification' ? { model: sound, processor } : speech(); },
    AutoProcessor: loads(processor), AutoTokenizer: loads(async () => ({})),
    Florence2ForConditionalGeneration: loads({ generate: model('frame', () => ({})) }),
    CLIPVisionModelWithProjection: loads(model('picture vector', () => ({ image_embeds: { data: Float32Array.of(1, 0) } }))),
    CLIPTextModelWithProjection: loads(async () => ({})),
    AutoModelForAudioFrameClassification: loads(model('voice window', () => ({ logits: {} }))),
    AutoModelForCTC: loads(model('word alignment', () => ({ logits: { data: new Float32Array(100 * 6), dims: [1, 100, 6] } }))),
    AutoModel: loads(model('speaker vector', () => ({ last_hidden_state: { data: Float32Array.of(1, 0) } }))),
  };
});

import { ProjectStore } from '../apps/web/src/store/database';
import type { StoreName } from '../apps/web/src/store/database';
import type { Asset } from '../apps/web/src/store/model';
import type { MediaStore } from '../apps/web/src/store/media';
import { mediaError } from '../apps/web/src/media/codes';
import type { MediaCode } from '../apps/web/src/media/codes';
import { uploadToLibrary } from '../apps/web/src/media/ingest';
import { cancelPreparation, prepareAsset } from '../apps/web/src/media/prepare';
import type { PreparationRecord, Steps, Timers } from '../apps/web/src/media/prepare';
import { runWorker } from '../apps/web/src/media/worker-client';
import { MODEL_IDS } from '../apps/web/src/analysis/model-ids';
import { AnalysisService } from '../apps/web/src/analysis/service';
import { analysisStep, transcriptionStep } from '../apps/web/src/analysis/steps';
import { AnalysisError } from '../apps/web/src/analysis/types';
import { AnalysisWorker } from '../apps/web/src/analysis/worker-client';
import type { AnalysisRequest } from '../apps/web/src/analysis/protocol';

const MIN = 60_000;
/** The rule: a step ends when this long has passed since `started` or since its last report. */
const STANDSTILL = 300_000;
/** Every clip of rows 1 to 5 is 30 s long, with picture and sound. */
const SECONDS = 30;
/** The limits this clip has before T47, in ms: the description from its 15 frames, the transcription from its 30 s of sound,
 *  and a step that waits behind one description (that description's limit + 30 s). */
const OLD_DESCRIPTION = 828_972, OLD_TRANSCRIPTION = 319_415, OLD_QUEUE = OLD_DESCRIPTION + 30_000;

/** The two kinds of step. `row`: where a complete step stores its result. */
type Kind = { name: string; step: 'analysis' | 'transcription'; steps: Partial<Steps>; value: unknown; code: MediaCode; row: StoreName; old: number };
const DESCRIPTION: Kind = { name: '(a) description', step: 'analysis', steps: { analysis: analysisStep }, value: { summary: 'synthetic', tags: [], segments: [] }, code: 'GEMINI_FAILED', row: 'analyses', old: OLD_DESCRIPTION };
const TRANSCRIPTION: Kind = { name: '(b) transcription', step: 'transcription', steps: { transcription: transcriptionStep }, value: { status: 'complete', transcript: { language: 'en', languages: ['en'], total_duration: SECONDS, segments: [] }, music: false }, code: 'TRANSCRIPTION_FAILED', row: 'transcripts', old: OLD_TRANSCRIPTION };
const KINDS = [DESCRIPTION, TRANSCRIPTION];

const opened: ProjectStore[] = [], folders: string[] = [];
let tick = Date.parse('2026-12-30T00:00:00Z');
function setup() {
  const files = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { files.set(id, blob); }), read: vi.fn(async id => { const b = files.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; }),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') files.delete(id); }), list: vi.fn(async () => [...files.keys()]),
  };
  const store = new ProjectStore(crypto.randomUUID(), () => tick++, media); opened.push(store); return store;
}
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.mocked(runWorker).mockReset(); h.log.length = 0; h.tokens = [3, 3]; h.decodes.length = 0;
  for (const s of opened.splice(0)) await s.close();
  for (const f of folders.splice(0)) rmSync(f, { recursive: true, force: true });
});
async function upload(store: ProjectStore, names: string[]) {
  const assets = (await uploadToLibrary(store, names.map(n => new File([`synthetic ${n}`], n)), async () => 'rename', { prepare: false })).assets;
  return names.map(n => assets.find(a => a.name === n)!);
}
const stored = (store: ProjectStore, id: string) => store.row<Asset>('assets', id);
const record = (store: ProjectStore, id: string) => store.row<PreparationRecord>('preparations', id);
const INFO = { container: 'mp4', mimeType: 'video/mp4', durationMs: SECONDS * 1000, video: { displayWidth: 640, displayHeight: 360 }, audio: { codec: 'aac', sampleRate: 48000, channels: 2 }, image: null, capturedAt: null, latitude: null, longitude: null, decoder: null };
const frames = (times: number[]) => times.map(t => ({ timestamp: t, width: 2, height: 2, data: new Uint8ClampedArray(16) }));
const real = (ms = 0) => new Promise<void>(res => setTimeout(res, ms));

/** Fake time: timers fire only inside advance(), which first lets queued microtasks run, as the event loop does before a timer; setInterval never fires (no heartbeat). */
function fakeTime() {
  let now = Date.parse('2026-12-30T00:00:00Z'), seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers = {
    setTimeout: ((fn: () => void, ms = 0) => { const id = ++seq; pending.set(id, { at: now + ms, fn }); return id; }) as unknown as Timers['setTimeout'],
    clearTimeout: ((id: number) => { pending.delete(id); }) as unknown as Timers['clearTimeout'],
    setInterval: (() => 0) as unknown as Timers['setInterval'],
    clearInterval: (() => {}) as unknown as Timers['clearInterval'],
  } satisfies Timers;
  async function advance(ms: number) {
    const target = now + ms;
    await real();
    for (;;) {
      const due = [...pending.entries()].filter(([, t]) => t.at <= target).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      pending.delete(due[0]); now = Math.max(now, due[1].at); due[1].fn(); await real();
    }
    now = target; await real();
  }
  return { now: () => now, timers, advance };
}

/** The analysis worker as the main thread sees it (AnalysisWorker, below the AnalysisService): one serial queue; the head
 *  request starts when every earlier request has replied, and its `onStart` is called a microtask later, standing for the
 *  worker's `started` message. A row calls `job.onProgress?.()` where the worker would report a finished part. `close`
 *  rejects every pending request, like AnalysisWorker.close; a step that ends or is cancelled closes the worker at once. */
type Job = { request: AnalysisRequest; onStart?: () => void; onProgress?: () => void; started: boolean; resolve(v: unknown): void; reject(e: unknown): void };
class FakeWorker {
  jobs: Job[] = []; closed = false;
  private queue: Job[] = [];
  init() { return Promise.resolve({ id: 0, ok: true, value: true, elapsedMs: 0, backends: {} }); }
  run(request: AnalysisRequest, _transfer: Transferable[] = [], _ticket?: unknown, onStart?: () => void, onProgress?: () => void) {
    if (this.closed) return Promise.reject(new AnalysisError('ANALYSIS_CANCELLED', 'The analysis worker is closed.'));
    return new Promise((resolve, reject) => { const job: Job = { request, onStart, onProgress, started: false, resolve, reject }; this.jobs.push(job); this.queue.push(job); this.pump(); });
  }
  finish(job: Job, value: unknown) {
    expect(this.queue[0]).toBe(job); // only the running request can reply
    this.queue.shift(); job.resolve({ id: 0, ok: true, value, elapsedMs: 0, backends: {} }); this.pump();
  }
  close(error: unknown) { this.closed = true; for (const j of this.queue) j.reject(error); this.queue = []; }
  private pump() { const head = this.queue[0]; if (head && !head.started) { head.started = true; queueMicrotask(() => head.onStart?.()); } }
}
function rig() {
  const workers: FakeWorker[] = [];
  const svc = new AnalysisService('/models/', (() => { const w = new FakeWorker(); workers.push(w); return w; }) as never);
  vi.spyOn(svc, 'available').mockResolvedValue({ analysis: true, transcription: true, embeddings: true, beats: true });
  h.svc = svc;
  vi.mocked(runWorker).mockImplementation((async (req: { op: string; times: number[] }) => req.op === 'pcm' ? new Float32Array(SECONDS * 16000) : frames(req.times)) as never);
  return { workers, jobs: () => workers.flatMap(w => w.jobs) };
}
function prepare(store: ProjectStore, asset: Asset, time: ReturnType<typeof fakeTime>, kind: Kind) {
  const promise = prepareAsset(store, asset.id, { clock: time.now, timers: time.timers, steps: { probe: async () => INFO as never, ...kind.steps } });
  const t = { promise, settled: false }; void promise.then(() => { t.settled = true; }); return t;
}
/** One clip whose step has started in the worker, at fake time 0. */
async function started(kind: Kind) {
  const store = setup(), [asset] = await upload(store, ['clip.mp4']), time = fakeTime(), { workers, jobs } = rig();
  const step = prepare(store, asset, time, kind); await vi.waitFor(() => expect(jobs()).toHaveLength(1));
  const [job] = jobs(); expect(job.started).toBe(true);
  return { store, asset, time, workers, step, job };
}
/** Two clips to describe: the first has started, the second waits behind it. */
async function queued() {
  const store = setup(), [a, b] = await upload(store, ['ahead.mp4', 'waiting.mp4']), time = fakeTime(), { workers, jobs } = rig();
  const pa = prepare(store, a, time, DESCRIPTION); await vi.waitFor(() => expect(jobs()).toHaveLength(1));
  const pb = prepare(store, b, time, DESCRIPTION); await vi.waitFor(() => expect(jobs()).toHaveLength(2));
  const [ja, jb] = jobs(); expect(ja.started).toBe(true); expect(jb.started).toBe(false);
  return { store, a, b, time, workers, jobs, pa, pb, ja, jb };
}
/** The step is complete and there is no error code anywhere. */
async function complete(store: ProjectStore, id: string, kind: Kind) {
  expect(await stored(store, id)).toMatchObject({ processing_status: 'ready', last_error_code: null, processing_steps: { [kind.step]: 'complete' } });
  expect((await record(store, id))?.stepErrors).toBeUndefined();
  expect(await store.row(kind.row, id)).toBeDefined();
}
/** The step ran out of time: today's error, the step's own code, no result, and the asset is ready. */
async function timedOut(store: ProjectStore, id: string, kind: Kind) {
  expect(await stored(store, id)).toMatchObject({ processing_status: 'ready', last_error_code: kind.code, last_error_message: mediaError(kind.code).message, processing_steps: { [kind.step]: 'failed' } });
  expect(await record(store, id)).toMatchObject({ phase: 'finished', code: kind.code, stepErrors: { [kind.step]: { code: 'CLIENT_PREPARATION_TIMEOUT' } } });
  expect(await store.row(kind.row, id)).toBeUndefined();
}

describe('T47 a step that goes on reporting is never ended, and one that stands still ends after 5 minutes', () => {
  for (const kind of KINDS) {
    it(`row 1 ${kind.name}: the worker reports every 4 minutes and needs three times the old limit: the step completes, no error code`, async () => {
      const { store, asset, time, workers, step, job } = await started(kind);
      for (let at = 0; at < 3 * kind.old; at += 4 * MIN) {
        await time.advance(4 * MIN);
        expect(workers[0].closed, `ended ${at / MIN + 4} minutes after started`).toBe(false);
        job.onProgress?.();
      }
      expect(step.settled).toBe(false);
      workers[0].finish(job, kind.value);
      expect(await step.promise).toBe('prepared');
      await complete(store, asset.id, kind);
    });
    it(`row 2 ${kind.name}: one report after 4 minutes, then nothing: still running at 8 min 59 s, ended at 9 min 1 s with CLIENT_PREPARATION_TIMEOUT, asset ready`, async () => {
      const { store, asset, time, workers, step, job } = await started(kind);
      await time.advance(4 * MIN); job.onProgress?.();
      await time.advance(STANDSTILL - 1000);
      expect(workers[0].closed, 'ended 1 s before the 5 minutes after the report are over').toBe(false);
      await time.advance(2000);
      expect(workers[0].closed, 'ended 1 s after the 5 minutes after the report are over').toBe(true);
      expect(await step.promise).toBe('prepared');
      await timedOut(store, asset.id, kind);
    });
    it(`row 3 ${kind.name}: the worker is silent from the start: still running 1 s before 5 minutes after started, ended 1 s after with CLIENT_PREPARATION_TIMEOUT, asset ready`, async () => {
      const { store, asset, time, workers, step } = await started(kind);
      await time.advance(STANDSTILL - 1000);
      expect(workers[0].closed, 'ended 1 s before the 5 minutes after started are over').toBe(false);
      await time.advance(2000);
      expect(workers[0].closed, 'ended 1 s after the 5 minutes after started are over').toBe(true);
      expect(await step.promise).toBe('prepared');
      await timedOut(store, asset.id, kind);
    });
    it(`row 4 ${kind.name} guard: a user cancels a step that has reported: the worker is closed at once, CLIENT_PREPARATION_CANCELLED, no retry used, no result`, async () => {
      const { store, asset, time, workers, step, job } = await started(kind);
      await time.advance(4 * MIN); job.onProgress?.(); await time.advance(MIN / 2);
      expect(workers[0].closed).toBe(false);
      expect(cancelPreparation(asset.id)).toBe(true);
      expect(workers[0].closed).toBe(true);
      expect(await step.promise).toBe('failed');
      expect(await stored(store, asset.id)).toMatchObject({ processing_status: 'failed', preparationAttempts: 0, last_error_code: 'CLIENT_PREPARATION_CANCELLED', last_error_message: mediaError('CLIENT_PREPARATION_CANCELLED').message, processing_steps: { [kind.step]: 'failed' } });
      expect(await record(store, asset.id)).toMatchObject({ phase: 'cancelled', cancelledBy: 'user', code: 'CLIENT_PREPARATION_CANCELLED' });
      expect(await store.row(kind.row, asset.id)).toBeUndefined();
      expect(workers).toHaveLength(1);
    });
  }
});

describe('T47 row 5: a step that waits in the queue', () => {
  it('row 5 (a): the step ahead is slow and goes on reporting for longer than the old queue limit: both complete, the worker is never closed', async () => {
    const { store, a, b, time, workers, pa, pb, ja, jb } = await queued();
    for (let at = 0; at < OLD_QUEUE; at += 4 * MIN) {
      await time.advance(4 * MIN);
      expect(workers[0].closed, `closed ${at / MIN + 4} minutes after the step ahead started`).toBe(false);
      ja.onProgress?.();
    }
    expect(pa.settled).toBe(false); expect(pb.settled).toBe(false);
    workers[0].finish(ja, DESCRIPTION.value);
    expect(jb.started).toBe(true);
    await time.advance(MIN); expect(workers[0].closed).toBe(false);
    workers[0].finish(jb, DESCRIPTION.value);
    expect(await pa.promise).toBe('prepared'); expect(await pb.promise).toBe('prepared');
    await complete(store, a.id, DESCRIPTION); await complete(store, b.id, DESCRIPTION);
    expect(workers).toHaveLength(1);
  });
  it('row 5 (b): the step ahead stands still: it ends after 5 minutes, the waiting step runs again on a new worker and completes, ANALYSIS_QUEUE_TIMEOUT nowhere', async () => {
    const { store, a, b, time, workers, jobs, pa, pb } = await queued();
    await time.advance(STANDSTILL - 1000);
    expect(workers[0].closed, 'closed 1 s before the 5 minutes are over').toBe(false);
    await time.advance(2000);
    expect(workers[0].closed, 'closed 1 s after the 5 minutes are over').toBe(true);
    await vi.waitFor(() => expect(jobs()).toHaveLength(3));
    expect(workers).toHaveLength(2);
    const again = jobs()[2]; expect(again.started).toBe(true);
    await time.advance(MIN); expect(workers[1].closed).toBe(false);
    workers[1].finish(again, DESCRIPTION.value);
    expect(await pa.promise).toBe('prepared'); expect(await pb.promise).toBe('prepared');
    await timedOut(store, a.id, DESCRIPTION); await complete(store, b.id, DESCRIPTION);
    expect(JSON.stringify([await record(store, a.id), await record(store, b.id)])).not.toContain('ANALYSIS_QUEUE_TIMEOUT');
  });
});

/** Rows 6 and 7: the real worker module in this process, new for each row. `send` posts a message and waits for its answer. */
type Posted = { id: number; ok?: boolean; value?: unknown; started?: true; progress?: true };
async function realWorker() {
  // The word aligner reads its letters from a file below the model root, not through the library.
  const root = mkdtempSync(join(tmpdir(), 't47-')), aligner = join(root, MODEL_IDS.aligner); folders.push(root);
  mkdirSync(aligner, { recursive: true });
  writeFileSync(join(aligner, 'vocab.json'), JSON.stringify({ '<pad>': 0, '|': 1, h: 2, e: 3, l: 4, o: 5 }));
  const posted: Posted[] = [];
  vi.stubGlobal('onmessage', null);
  vi.stubGlobal('postMessage', (message: Posted) => { posted.push(message); if (message.progress) h.log.push('report'); });
  vi.resetModules();
  await import('../apps/web/src/analysis/analysis.worker');
  const send = async (message: { id: number; request: AnalysisRequest; started?: true }) => {
    (globalThis as unknown as { onmessage(event: { data: unknown }): void }).onmessage({ data: message });
    const answer = () => posted.find(m => m.id === message.id && m.ok !== undefined);
    await vi.waitFor(() => expect(answer()).toBeDefined(), { timeout: 10_000 });
    return answer();
  };
  expect(await send({ id: 1, request: { task: 'init', options: { modelRoot: root, device: 'wasm' } } })).toMatchObject({ ok: true });
  return { posted, send };
}
/** Three frames of a 6 s clip. */
const describeRequest = (): AnalysisRequest => ({ task: 'describe', frames: frames([0.5, 2.5, 4.5]), duration: 6 });
/** 45 s of sound: 6 sound windows (one every 8 s) and 5 voice windows (one every 9 s, the last one ends at the end). */
const transcribeRequest = (): AnalysisRequest => ({ task: 'transcribe', pcm: { sampleRate: 16000, channels: 1, data: [new Float32Array(45 * 16000)] } });
const times = (n: number, part: string) => Array<string>(n).fill(part);
const FRAME_PARTS = [...times(3, 'frame'), ...times(3, 'picture vector')];
const PIECE = [...times(3, 'token'), 'piece of speech'];
const SOUND_PARTS = [...times(6, 'sound window'), ...times(5, 'voice window'), 'language', ...PIECE, ...PIECE, 'word alignment', 'speaker vector'];
/** The finished parts, in order. */
const parts = () => h.log.filter(e => e !== 'report' && e !== 'load' && e !== 'prompt');
/** The finished parts and model loads that no report follows at once. Files loaded one after another are one model load. */
const unreported = () => h.log.filter((e, i) => e !== 'report' && e !== 'prompt' && h.log[i + 1] !== 'report' && !(e === 'load' && h.log[i + 1] === 'load'));
/** The prompts that a report follows directly. A prompt is no finished work. */
const reportedPrompts = () => h.log.filter((e, i) => e === 'prompt' && h.log[i + 1] === 'report');

describe('T47 row 6: the real worker reports each finished part', () => {
  for (const [name, request, expected] of [['(a) description of 3 frames', describeRequest, FRAME_PARTS], ['(b) transcription of 2 pieces of speech', transcribeRequest, SOUND_PARTS]] as const) {
    it(`row 6 ${name}: a report follows each model load and each finished part, before the next part is finished`, async () => {
      const { posted, send } = await realWorker();
      expect(await send({ id: 2, request: request(), started: true })).toMatchObject({ ok: true });
      expect(parts()).toEqual(expected);
      expect(unreported()).toEqual([]);
      expect(reportedPrompts()).toEqual([]);
      expect(posted.filter(m => m.progress).every(m => m.id === 2)).toBe(true);
    });
    it(`row 6 ${name} guard: a request that did not ask for started gets no report`, async () => {
      const { posted, send } = await realWorker();
      expect(await send({ id: 2, request: request() })).toMatchObject({ ok: true });
      expect(parts()).toEqual(expected);
      expect(posted.map(m => m.id)).toEqual([1, 2]); // the two answers and nothing else
    });
  }
});

describe('T47 row 7: one piece of speech reports at most 448 tokens', () => {
  it('row 7: a piece that writes 600 tokens in two passes gives 448 token reports, the next piece reports its 5 tokens again, and the transcript and the decode are the same as without reports', async () => {
    h.tokens = [600, 5];
    const { send } = await realWorker();
    const silent = await send({ id: 2, request: transcribeRequest() }), silentDecodes = h.decodes.splice(0);
    h.log.length = 0;
    const asked = await send({ id: 3, request: transcribeRequest(), started: true });
    expect(silent).toMatchObject({ ok: true, value: { status: 'complete', transcript: { segments: [{ text: 'hello' }] } } });
    expect(asked).toMatchObject({ ok: true });
    expect(asked!.value).toEqual(silent!.value);
    expect(h.decodes).toEqual(silentDecodes); // the limit is on the reports: the decode gets no limit or stop of its own
    expect(parts().filter(e => e === 'token')).toHaveLength(605);
    // The token reports of each piece: the reports that directly follow one of its tokens.
    const first = h.log.indexOf('piece of speech');
    const tokenReports = (log: string[]) => log.filter((e, i) => e === 'token' && log[i + 1] === 'report').length;
    expect([tokenReports(h.log.slice(0, first)), tokenReports(h.log.slice(first))]).toEqual([448, 5]);
    expect(h.log.filter(e => e === 'prompt')).toHaveLength(3); // two passes, then one
    expect(reportedPrompts()).toEqual([]);
  });
});

/** The browser's Worker as AnalysisWorker uses it: `sent` is what the page posted, `say` a message from the worker. */
class PageWorker {
  static made: PageWorker[] = [];
  sent: { id: number }[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  constructor() { PageWorker.made.push(this); }
  postMessage(message: { id: number }) { this.sent.push(message); }
  terminate() {}
  say(data: unknown) { this.onmessage!({ data }); }
}

describe('T47 row 8: the page hears the reports', () => {
  it('row 8: with two requests open, a progress message calls the onProgress of its own request only and settles nothing; after the answer it calls nothing more', async () => {
    PageWorker.made = []; vi.stubGlobal('Worker', PageWorker);
    const client = new AnalysisWorker(), [worker] = PageWorker.made, heard: string[] = [], settled: string[] = [];
    // The type names the fifth parameter, so this file also compiles before the change.
    const run = client.run.bind(client) as (request: AnalysisRequest, transfer: Transferable[], ticket: undefined, onStart: () => void, onProgress: () => void) => Promise<{ value: unknown }>;
    const open = (name: string) => {
      const answer = run(describeRequest(), [], undefined, () => heard.push(`${name} started`), () => heard.push(`${name} progress`));
      void answer.then(() => settled.push(name), () => settled.push(`${name} failed`)); return answer;
    };
    const first = open('first'), second = open('second'), [a, b] = worker.sent.map(m => m.id);
    expect(() => worker.say({ id: a, progress: true })).not.toThrow();
    expect(heard).toEqual(['first progress']);
    worker.say({ id: b, progress: true }); worker.say({ id: a, progress: true });
    expect(heard).toEqual(['first progress', 'second progress', 'first progress']);
    await real(); expect(settled).toEqual([]);
    worker.say({ id: a, ok: true, value: 'described', elapsedMs: 0, backends: {} });
    expect(await first).toMatchObject({ value: 'described' });
    worker.say({ id: a, progress: true });
    await real(); expect(heard).toHaveLength(3); expect(settled).toEqual(['first']);
    worker.say({ id: b, ok: true, value: 'described too', elapsedMs: 0, backends: {} });
    expect(await second).toMatchObject({ value: 'described too' });
  });
});
