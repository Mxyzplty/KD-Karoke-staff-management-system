// SPDX-License-Identifier: AGPL-3.0-only
// T48, red first (items 275 and 276, form B): a transcription starts only in a worker that has run no model before, a description only in one that
// has run no speech model, and a new worker is made only when the one before it is gone, whatever ended it.
// Real prepareAsset, steps, AnalysisService and AnalysisWorker, and in each worker the real analysis.worker.ts, engine and models. Stand-ins: the
// browser's Worker, the model library, and frame and sound extraction. Synthetic data only.
import 'fake-indexeddb/auto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** `use`: every load, run and release of a model in the library below. `words`: what is said in a clip, by its length in seconds. */
const h = vi.hoisted(() => ({
  svc: undefined as unknown as object, use: undefined as unknown as (model: string, what: 'load' | 'run' | 'release') => Promise<void>,
  words: { 20: 'hell', 30: 'hello', 40: 'heel', 45: 'hole' } as Record<number, string>,
}));
vi.mock('../apps/web/src/media/worker-client', () => ({ runWorker: vi.fn(), browserSteps: vi.fn() }));
// The steps reach the worker through the `analysisService` singleton: here it forwards to this test's own AnalysisService.
vi.mock('../apps/web/src/analysis/service', async original => ({
  ...await original<typeof import('../apps/web/src/analysis/service')>(),
  analysisService: new Proxy({}, { get: (_t, key) => { const v = Reflect.get(h.svc, key); return typeof v === 'function' ? v.bind(h.svc) : v; } }),
}));
// Each answer comes from the input: a caption and a picture vector from the frame's first two bytes, a transcript from the length of the sound.
vi.mock('@huggingface/transformers', () => {
  type Scene = { scene: number[] };
  class Tensor { constructor(public type: string, public data: unknown, public dims: number[]) {} }
  class RawImage { size: number[]; constructor(public data: unknown, public width: number, public height: number, public channels: number) { this.size = [width, height]; } }
  /** A model that is called like a function. */
  const model = (name: string, output: (input: Scene) => unknown, more: object = {}) => Object.assign(async (input: Scene) => { await h.use(name, 'run'); return output(input); }, { dispose: () => h.use(name, 'release') }, more);
  const loads = (name: string, make: () => unknown) => ({ from_pretrained: async () => { await h.use(name, 'load'); return make(); } });
  const plain = (value: unknown) => ({ from_pretrained: async () => value });
  /** One processor for every model: each uses the methods it needs. */
  const processor = Object.assign(async (input: { data?: number[] }) => ({ scene: [input.data?.[0], input.data?.[1]] }), {
    construct_prompts: (task: string) => task,
    batch_decode: (scene: number[]) => [`scene ${scene[0]} at ${scene[1]}`],
    post_process_generation: (text: string, task: string) => ({ [task]: text }),
    post_process_speaker_diarization: (_logits: unknown, length: number) => [[{ id: 1, start: 0, end: length / 16000, confidence: 1 }]], // voice everywhere
  });
  const whisper = () => Object.assign(async (samples: Float32Array) => {
    await h.use('whisper', 'run'); const text = ` ${h.words[samples.length / 16000]}`;
    return { text, chunks: [{ text, timestamp: [1, 2] }] };
  }, {
    processor, dispose: () => h.use('whisper', 'release'),
    model: model('whisper', () => ({ logits: new Tensor('float32', Float32Array.of(5, 0), [1, 1, 2]) }), {
      generation_config: { decoder_start_token_id: 0, lang_to_id: { '<|en|>': 0, '<|id|>': 1 } }, generate: async () => ({}), _extract_token_timestamps: () => undefined,
    }),
  });
  const PIPELINES: Record<string, [name: string, make: () => unknown]> = {
    'audio-classification': ['sound', () => ({ processor, model: model('sound', () => ({ logits: { data: Float32Array.of(5, -5) } }), { config: { id2label: { 0: 'Speech', 1: 'Music' } } }), dispose: () => h.use('sound', 'release') })], // speech, no music
    'automatic-speech-recognition': ['whisper', whisper],
    'feature-extraction': ['embedding', () => Object.assign(async (texts: string[]) => { await h.use('embedding', 'run'); return { tolist: () => texts.map(text => [text.length, 1]) }; }, { dispose: () => h.use('embedding', 'release') })],
  };
  return {
    env: { version: '4.3.2', backends: { onnx: { wasm: {} } } }, Tensor, RawImage,
    pipeline: async (task: string) => { const [name, make] = PIPELINES[task]; await h.use(name, 'load'); return make(); },
    AutoProcessor: plain(processor), AutoTokenizer: plain(async () => ({})),
    Florence2ForConditionalGeneration: loads('vision', () => ({ generate: async ({ scene }: Scene) => { await h.use('vision', 'run'); return scene; }, dispose: () => h.use('vision', 'release') })),
    CLIPVisionModelWithProjection: loads('clip', () => model('clip', ({ scene }) => ({ image_embeds: { data: Float32Array.of(scene[0], scene[1] + 1) } }))),
    CLIPTextModelWithProjection: loads('clip', () => model('clip', () => ({ text_embeds: { data: Float32Array.of(1, 1), dims: [1, 2] } }))),
    AutoModelForAudioFrameClassification: loads('voice', () => model('voice', () => ({ logits: {} }))),
    AutoModelForCTC: loads('aligner', () => model('aligner', () => ({ logits: { data: new Float32Array(100 * 6), dims: [1, 100, 6] } }))),
    AutoModel: loads('speaker', () => model('speaker', () => ({ last_hidden_state: { data: Float32Array.of(1, 0) } }))),
  };
});

import { ProjectStore } from '../apps/web/src/store/database';
import type { Asset } from '../apps/web/src/store/model';
import type { MediaStore } from '../apps/web/src/store/media';
import { mediaError } from '../apps/web/src/media/codes';
import { uploadToLibrary } from '../apps/web/src/media/ingest';
import { cancelPreparation, prepareAsset, STANDSTILL_MS } from '../apps/web/src/media/prepare';
import type { PreparationRecord, PrepareOptions } from '../apps/web/src/media/prepare';
import { runWorker } from '../apps/web/src/media/worker-client';
import { AnalysisService, assetInput, QUEUE_SLACK_MS, UNTIMED_AHEAD_MS } from '../apps/web/src/analysis/service';
import { analysisStep, embeddingsStep, frameTimes, transcriptionStep } from '../apps/web/src/analysis/steps';
import type { AnalysisMessage, AnalysisProgress, AnalysisReply, AnalysisRequest, AnalysisStarted } from '../apps/web/src/analysis/protocol';
import type { SearchRequest, Transcript } from '../apps/web/src/analysis/types';

type Message = { id: number; request: AnalysisRequest };
type Script = (event: { data: unknown }) => void;
const real = (ms: number) => new Promise<void>(res => setTimeout(res, ms));
/** The worker whose script runs now; undefined in the page. */
const inWorker = new AsyncLocalStorage<BrowserWorker | undefined>();
/** Every worker the page made, in order. */
const workers: BrowserWorker[] = [];
/** Goes up with everything that happens in a worker or between it and the page. */
let moved = 0;
let loading = 0, chain: Promise<unknown> = Promise.resolve();
/** A fresh analysis.worker.ts for one worker; one at a time, because the script puts its `onmessage` on the global object. */
function loadScript(): Promise<Script> {
  loading++;
  const script = chain.then(async () => {
    vi.stubGlobal('onmessage', null); vi.resetModules();
    await import('../apps/web/src/analysis/analysis.worker');
    loading--; moved++; return (globalThis as unknown as { onmessage: Script }).onmessage;
  });
  chain = script; return script;
}
/** Nothing moves any more: what is still open waits for something. */
async function idle() { for (let seen = moved, still = 0; still < 20;) { await real(2); if (loading || moved !== seen) { seen = moved; still = 0; } else still++; } }

/** What a row keeps from finishing. 'release': a released model and an ended worker leave the memory only after it. 'vision 45': a run of that model
 *  for the clip of 45 s. */
const holds = new Map<string, { until: Promise<void>; free(): void }>();
function hold(what: string) {
  let free!: () => void; const until = new Promise<void>(res => { free = () => { holds.delete(what); res(); }; });
  holds.set(what, { until, free }); return free;
}

/** The browser's Worker. After terminate() its script does nothing more, but it lives on, with its models and its Web Locks. It is gone only when
 *  nothing else moves: a page that waits for its end gets it, and a page that goes on without waiting still has it in memory. */
class BrowserWorker {
  onmessage?: (event: { data: unknown }) => void; onerror?: (event: { message: string }) => void;
  /** How many older workers were still in memory when this one was made. */
  beside = workers.filter(w => w.alive).length;
  alive = true; terminated = false;
  /** The models that this worker has in memory, from the start of their load, each with the request that loaded it. `released`: on its way out. */
  models: { name: string; by: Message; released?: true }[] = [];
  /** Every model that this worker ever loaded. */
  used: { name: string; by: Message }[] = [];
  /** The requests without an answer; the first one is running. */
  open: Message[] = [];
  private go!: () => void;
  ended = new Promise<void>(res => { this.go = res; });
  private script: Promise<Script> = inWorker.run(this, loadScript);
  constructor() { workers.push(this); moved++; }
  postMessage(message: AnalysisMessage) {
    if (this.terminated) return;
    moved++; if ('id' in message) this.open.push(message);
    void this.script.then(run => { if (!this.terminated) inWorker.run(this, () => run({ data: message })); });
  }
  /** The script's own postMessage. */
  say(message: AnalysisReply | AnalysisStarted | AnalysisProgress) {
    if (this.terminated) return;
    moved++; if ('ok' in message) this.open = this.open.filter(m => m.id !== message.id);
    inWorker.run(undefined, () => this.onmessage?.({ data: message }));
  }
  terminate() { if (this.terminated) return; this.terminated = true; moved++; void idle().then(() => holds.get('release')?.until).then(() => this.end()); }
  end() { this.alive = false; this.go(); }
}

const SPEECH = ['sound', 'voice', 'whisper', 'aligner', 'speaker'];
/** For each request, the models of other requests that were in memory while it worked, from its first model to its answer, and the ones that its own
 *  worker had used and released before ('vision earlier'). */
const steps = new Map<Message, Set<string>>();
/** The request that was running at each load of the vision model. */
const visionLoads: Message[] = [];
let whisperRuns = 0;
function measure() {
  const models = workers.filter(w => w.alive).flatMap(w => w.models);
  for (const w of workers) {
    const job = w.open[0], others = w.terminated ? undefined : steps.get(job);
    if (others) for (const m of [...models, ...w.used]) if (m.by !== job) others.add(models.includes(m) ? m.name : `${m.name} earlier`);
  }
}
h.use = async (model, what) => {
  const worker = inWorker.getStore()!, job = worker.open[0], stopped = () => worker.terminated ? new Promise<void>(() => {}) : undefined;
  await stopped(); moved++;
  if (what === 'load') { const loaded = { name: model, by: job }; worker.models.push(loaded); worker.used.push(loaded); if (model === 'vision') visionLoads.push(job); }
  const own = worker.models.find(m => m.name === model && !m.released);
  if (what === 'run' && !own) throw new Error(`${model} ran after its release`);
  if (what !== 'release' && !steps.has(job)) steps.set(job, new Set());
  measure();
  if (what === 'release' && own) { // it takes time
    own.released = true; for (let i = 0; i < 3; i++) await real(2); await holds.get('release')?.until;
    if (!worker.terminated) worker.models = worker.models.filter(m => m !== own);
  }
  if (what === 'run') { if (model === 'whisper') whisperRuns++; await holds.get(`${model} ${seconds(job)}`)?.until; }
  await new Promise<void>(res => setImmediate(res)); await stopped();
};
const seconds = ({ request }: Message) => request.task === 'transcribe' ? request.pcm.data[0].length / request.pcm.sampleRate : request.task === 'describe' ? request.duration : 0;
/** Each clip whose `task` worked, by its length, with what `steps` has for it: all models, or only those in `kind`. */
function inMemory(task: 'transcribe' | 'describe', kind?: string[]) {
  const clips = new Map<number, string[]>();
  for (const [message, others] of steps) if (message.request.task === task) clips.set(seconds(message), [...clips.get(seconds(message)) ?? [], ...others]);
  return [...clips].map(([length, names]) => `${length} s: ${[...new Set(names)].filter(name => !kind || kind.includes(name.split(' ')[0])).sort().join('+') || 'none'}`).sort().join(', ');
}
const speechSteps = () => inMemory('transcribe');
const oneWorker = () => expect(Math.max(...workers.map(w => w.beside)), 'older workers still in memory when a new one was made').toBe(0);
/** Each clip whose description worked, once for each time it was asked. */
const described = () => expect([...steps.keys()].filter(m => m.request.task === 'describe').map(seconds), 'the descriptions that worked').toEqual([30, 45]);
/** The end of a row: which clips had a speech step, each one with the memory for itself, and never two workers. */
function speech(expected: string) { expect(speechSteps(), WHILE).toBe(expected); oneWorker(); }
const WHILE = 'models of other requests in memory, or used earlier in the same worker, while each speech step worked', BEFORE = 'speech steps that worked before the old models had left the memory';

/** From now on it keeps every waiting time over 10 ms that is set outside prepareAsset's own `timers`, also the ones set as a signal. The returned
 *  function lets them all run out at once. (While a worker's script loads, the test runner sets its own.) */
function waitingTimes() {
  const ends: (() => void)[] = [];
  for (const name of ['setTimeout', 'setInterval'] as const) {
    const set = globalThis[name] as unknown as (fire: () => void, ms: number, ...rest: unknown[]) => unknown;
    vi.spyOn(globalThis, name).mockImplementation(((fire: () => void, ms = 0, ...rest: unknown[]) => { if (!loading && ms > 10) ends.push(fire); return set(fire, ms, ...rest); }) as never);
  }
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => { const end = new AbortController(); ends.push(() => end.abort(new DOMException('synthetic', 'TimeoutError'))); return end.signal; });
  return () => { for (const end of ends.slice()) end(); };
}
/** prepareAsset's own limits, on a clock that moves only in pass(). */
function limits() {
  let now = 0, last = 0; const set = new Map<number, { at: number; end: () => void }>();
  const timers = { setTimeout: (end: () => void, ms = 0) => { set.set(++last, { at: now + ms, end }); return last; }, clearTimeout: (id: number) => { set.delete(id); }, setInterval: () => 0, clearInterval: () => {} };
  return { options: { timers } as unknown as PrepareOptions, /** What is left of each one, in ms. */ left: () => [...set.values()].map(limit => limit.at - now).sort((a, b) => a - b), pass(ms: number) { now += ms; for (const [id, limit] of [...set]) if (limit.at <= now && set.delete(id)) limit.end(); } };
}

const opened: ProjectStore[] = [];
let tick = Date.parse('2026-12-31T00:00:00Z');
beforeEach(() => {
  workers.length = 0; visionLoads.length = 0; steps.clear(); whisperRuns = 0;
  vi.stubGlobal('location', { href: 'http://localhost/', origin: 'http://localhost' }); vi.stubGlobal('Worker', BrowserWorker);
  vi.stubGlobal('postMessage', (message: AnalysisReply) => inWorker.getStore()!.say(message));
  // Every model file is there; the word aligner reads its letters from one.
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ '<pad>': 0, '|': 1, h: 2, e: 3, l: 4, o: 5 }), { headers: { 'content-type': 'application/json' } }));
  // A worker's Web Locks are free when it is gone.
  const request = navigator.locks.request.bind(navigator.locks) as unknown as (...args: unknown[]) => Promise<unknown>;
  vi.spyOn(navigator.locks, 'request').mockImplementation(((...args: unknown[]) => {
    const worker = inWorker.getStore(), run = args.pop() as (lock: unknown) => unknown;
    return request(...args, worker ? (lock: unknown) => Promise.race([inWorker.run(worker, () => run(lock)), worker.ended]) : run);
  }) as never);
  vi.mocked(runWorker).mockImplementation((async ({ op, times, info }: { op: string; times: number[]; info: { durationMs: number } }) => {
    const length = info.durationMs / 1000;
    if (op === 'pcm') return new Float32Array(length * 16000);
    return times.map((timestamp, i) => { const data = new Uint8ClampedArray(16); data[0] = length; data[1] = i; return { timestamp, width: 2, height: 2, data }; });
  }) as never);
});
afterEach(async () => {
  for (const { free } of [...holds.values()]) free();
  await idle(); for (const w of workers) w.end(); await idle(); // no lock outlives its test
  vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.mocked(runWorker).mockReset(); for (const s of opened.splice(0)) await s.close();
});

/** A fresh page (its own AnalysisService) and its library: a video clip for each length in seconds, or the named files. */
async function page(...clips: (number | string)[]) {
  const files = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { files.set(id, blob); }), read: vi.fn(async id => { const b = files.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; }),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') files.delete(id); }), list: vi.fn(async () => [...files.keys()]),
  };
  const store = new ProjectStore(crypto.randomUUID(), () => tick++, media), names = clips.map(clip => typeof clip === 'string' ? clip : `clip${clip}.mp4`); opened.push(store);
  h.svc = new AnalysisService();
  const assets = (await uploadToLibrary(store, names.map(n => new File([`synthetic ${n}`], n)), async () => 'rename', { prepare: false })).assets;
  return { store, clips: names.map(n => assets.find(a => a.name === n)!) };
}
const video = (durationMs: number) => ({ container: 'mp4', mimeType: 'video/mp4', durationMs, video: { displayWidth: 640, displayHeight: 360 }, audio: { codec: 'aac', sampleRate: 48000, channels: 2 }, image: null, capturedAt: null, latitude: null, longitude: null, decoder: null });
/** The app's own order for one clip: description, transcription, search index. */
function prepare(store: ProjectStore, clip: Asset, options: PrepareOptions = {}) {
  const probe = async (_blob: Blob, a: Asset) => ({ ...video(Number(a.name.slice(4, 6)) * 1000), ...(a.type === 'audio' ? { video: null } : {}) }) as never;
  const done = prepareAsset(store, clip.id, { ...options, steps: { probe, analysis: analysisStep, transcription: transcriptionStep, embeddings: embeddingsStep } });
  done.catch(() => {}); return done;
}
const stored = (store: ProjectStore, id: string) => store.row<Asset>('assets', id);
const record = (store: ProjectStore, id: string) => store.row<PreparationRecord>('preparations', id);
/** Every step complete (a sound file has no description), no error code anywhere. */
async function complete(store: ProjectStore, id: string) {
  expect((await record(store, id))?.stepErrors).toBeUndefined();
  const asset = await stored(store, id), described = asset?.type === 'audio' ? 'skipped' : 'complete';
  expect(asset).toMatchObject({ processing_status: 'ready', last_error_code: null, processing_steps: { analysis: described, transcription: 'complete', embeddings_description: described, embeddings_transcript: 'complete' } });
}
/** What the three steps stored for a clip, without its id and the times of storing. */
async function results(store: ProjectStore, id: string) {
  const row = (name: 'analyses' | 'transcripts' | 'search_index') => store.row<Record<string, unknown>>(name, id);
  const analysis = await row('analyses'), speechRow = await row('transcripts'), index = await row('search_index');
  return JSON.parse(JSON.stringify({ analysis: analysis?.analysis, status: speechRow?.status, music: speechRow?.music, transcript: speechRow?.transcript, index: index?.entry }).replaceAll(id, 'id'));
}
/** The clip has its own description, one part per frame, and its own words. */
function own(result: Awaited<ReturnType<typeof results>>, length: number) {
  expect(result.analysis.segments.map((s: { description: string }) => s.description)).toEqual(frameTimes(length).map((_, i) => `scene ${length} at ${i}`));
  expect(result.transcript.segments.map((s: { text: string }) => s.text)).toEqual([h.words[length]]);
}
/** Every worker that was told to end is gone. */
const gone = () => vi.waitFor(() => expect(workers.filter(w => w.terminated && w.alive).length).toBe(0), { timeout: 10_000 });
/** The page has asked for the clip's speech step, and nothing moves any more. (A step that doesn't wait can be complete before the first look.) */
async function speechAsked(store: ProjectStore, clip: Asset) {
  await vi.waitFor(async () => expect((await stored(store, clip.id))?.processing_steps?.transcription).toMatch(/processing|complete/), { timeout: 10_000 }); await idle();
}
/** Clip A (30 s) is described and its speech step waits: the description of clip B (45 s) goes on only after free(). `ask` runs while both
 *  descriptions are still open in the worker. */
async function speechWaits(ask = (_store: ProjectStore) => {}) {
  const go = hold('vision 30'), free = hold('vision 45'), time = limits(), { store, clips: [a, b] } = await page(30, 45);
  const first = prepare(store, a, time.options); await vi.waitFor(() => expect(visionLoads.length).toBe(1), { timeout: 10_000 });
  const second = prepare(store, b, time.options); await vi.waitFor(() => expect(vi.mocked(runWorker).mock.calls.length).toBe(2), { timeout: 10_000 }); await idle(); // B's frames are read and its request waits
  ask(store); await idle();
  go(); await speechAsked(store, a);
  return { free, time, store, a, b, first, second };
}
const SEARCH: SearchRequest = { query: 'scene', mode: 'general', options: { threshold: 'low', limit: 100 } };
const cancelled = { phase: 'cancelled', code: 'CLIENT_PREPARATION_CANCELLED', cancelledBy: 'user' };
/** Three words, the first one at `at` seconds. */
const said = (at: number): Transcript => ({ language: 'en', languages: ['en'], total_duration: at + 3, segments: [{ id: 0, start: at, end: at + 3, text: 'one two three', speaker: 0, words: ['one', 'two', 'three'].map((word, i) => ({ word, start: at + i, end: at + i + 1 })) }] });

describe('T48 every speech step has a fresh worker and the memory for itself', () => {
  it('row 1: one clip', async () => {
    const { store, clips: [a] } = await page(30);
    expect(await prepare(store, a)).toBe('prepared'); await complete(store, a.id);
    speech('30 s: none');
  });
  it('row 2: two clips one after the other: also for the second one', async () => {
    const { store, clips } = await page(30, 45);
    for (const clip of clips) { expect(await prepare(store, clip)).toBe('prepared'); await complete(store, clip.id); }
    speech('30 s: none, 45 s: none');
  });
  // A step that another request's end cancels runs again at most twice (prepare.ts), so the fourth clip fails when each description ends the worker that the others wait in.
  it('row 3: four clips at the same time, as after one import: the same, and all four complete', async () => {
    const { store, clips } = await page(20, 30, 40, 45);
    expect(await Promise.all(clips.map(clip => prepare(store, clip)))).toEqual(clips.map(() => 'prepared'));
    for (const clip of clips) await complete(store, clip.id);
    speech('20 s: none, 30 s: none, 40 s: none, 45 s: none');
  });
  it('row 4: the vision model needs long to leave the memory: no speech model starts before that, Cancel ends the clip at once, and the next clip completes', async () => {
    const free = hold('release'), { store, clips: [a, b] } = await page(30, 45), first = prepare(store, a);
    await speechAsked(store, a);
    expect(speechSteps(), BEFORE).toBe('');
    expect(cancelPreparation(a.id)).toBe(true); expect(await first).toBe('failed'); // prepareAsset's own result for a cancel. The model is still there
    expect(await record(store, a.id)).toMatchObject(cancelled);
    free(); await gone(); await idle(); expect(workers.length, 'workers after the cancel, before the next clip').toBe(1);
    expect(await prepare(store, b)).toBe('prepared'); await complete(store, b.id);
    speech('45 s: none');
  });
  it('row 8: two sound files one after the other: also none of the first one\'s speech models', async () => {
    const { store, clips } = await page('clip30.mp3', 'clip45.mp3');
    for (const clip of clips) { expect(await prepare(store, clip)).toBe('prepared'); await complete(store, clip.id); }
    speech('30 s: none, 45 s: none');
  });
  it('row 9: two clips one after the other: the second one is described in a worker that has run no speech model', async () => {
    const { store, clips } = await page(30, 45);
    for (const clip of clips) { expect(await prepare(store, clip)).toBe('prepared'); await complete(store, clip.id); }
    expect(inMemory('describe', SPEECH), 'speech models in memory, or used earlier in the same worker, while each description worked').toBe('30 s: none, 45 s: none');
    oneWorker();
  });
  it('row 10: the vision model stays in memory and every waiting time runs out: still no speech model works; when the model is out, the clip completes', async () => {
    const free = hold('release'), { store, clips: [a] } = await page(30), runOut = waitingTimes(), done = prepare(store, a, limits().options);
    await speechAsked(store, a);
    for (let i = 0; i < 3; i++) { runOut(); await idle(); } // more than once: one waiting time can start the next
    expect(speechSteps(), BEFORE).toBe('');
    free(); expect(await done).toBe('prepared'); await complete(store, a.id);
    speech('30 s: none');
  });
  it.each([
    ['a: the user cancels clip B', /^30 s: none$/], ['b: clip B stands still until its limit', /^30 s: none, 45 s: none$/],
    ['c: the worker crashes', /^(30 s: none, )?45 s: none$/], // today a crash also ends the speech step that waits in the worker
    ['d: the user cancels clip A', /^45 s: none$/],
  ] as const)('row 11%s while the speech of clip A waits for the description of clip B: a new worker is made only when the old one is gone', async (cause, speeches) => {
    const { free, time, store, a, b, first, second } = await speechWaits();
    if (cause[0] === 'a' || cause[0] === 'd') {
      const [[clip, done], [other, rest]] = cause[0] === 'a' ? [[b, second], [a, first]] as const : [[a, first], [b, second]] as const;
      expect(cancelPreparation(clip.id)).toBe(true); expect(await done).toBe('failed'); expect(await record(store, clip.id)).toMatchObject(cancelled); // before free()
      free(); expect(await rest).toBe('prepared'); await complete(store, other.id);
    } else {
      if (cause[0] === 'b') time.pass(STANDSTILL_MS); else workers.at(-1)!.onerror!({ message: 'synthetic crash' });
      expect(await second).toBe('prepared'); expect(await stored(store, b.id)).toMatchObject({ last_error_code: 'GEMINI_FAILED', processing_steps: { analysis: 'failed', transcription: 'complete' } });
      expect(await first).toBe('prepared'); if (cause[0] === 'b') await complete(store, a.id);
    }
    oneWorker(); described(); expect(speechSteps(), WHILE).toMatch(speeches); // d: Cancel of a step that only waits doesn't end the worker of clip B
  });
  it('row 13: camera syncs and searches, asked before the speech of clip A and while it waits, all get their answers; the open description works once; none of them uses the worker of a speech step before it', async () => {
    const answers: Promise<unknown>[] = [];
    const ask = (of: ProjectStore) => { const svc = h.svc as AnalysisService; for (const asked of [svc.syncOffset(said(1), said(0)), svc.search(of, SEARCH)] as Promise<unknown>[]) { asked.catch(() => {}); answers.push(asked); } };
    const { free, store, a, b, first, second } = await speechWaits(ask);
    ask(store); await idle(); free();
    const sync = { offset: 1, confidence: 1 }, search = { query: 'scene' };
    expect(await Promise.all(answers)).toMatchObject([sync, search, sync, search]);
    for (const done of [first, second]) expect(await done).toBe('prepared');
    for (const clip of [a, b]) await complete(store, clip.id);
    described(); speech('30 s: none, 45 s: none');
  });
  it.each<[string, (svc: AnalysisService, store: ProjectStore, clip: Asset) => Promise<unknown>]>([
    ['a: a footage search', (svc, store) => svc.search(store, SEARCH)],
    ['b: the beats of a sound file', svc => expect(svc.request({ task: 'beats', pcm: { sampleRate: 16000, channels: 1, data: [new Float32Array(16000)] }, asset: { filename: 'loop.mp3', type: 'audio' } })).rejects.toMatchObject({ code: 'BEATS_NOT_MUSIC' })], // the sound model says speech
    ['c: the search index of a clip', (svc, _store, clip) => svc.index(assetInput(clip), null, null)],
    ['d: a help search', svc => svc.embed(['cut'])],
  ])('row 14%s comes first: the transcription after it gets a fresh worker', async (_first, use) => {
    const { store, clips: [a] } = await page('clip30.mp3'); await use(h.svc as AnalysisService, store, a);
    expect(await prepare(store, a)).toBe('prepared'); await complete(store, a.id);
    speech('30 s: none');
  });
  it('row 15: the old worker does not go: the step\'s own limit ends the transcription with an error and starts no worker; when the old one is gone, the clip gets its search index', async () => {
    const free = hold('release'), time = limits(), { store, clips: [a] } = await page(30), done = prepare(store, a, time.options);
    const state = async () => (await stored(store, a.id))?.processing_steps?.transcription;
    await speechAsked(store, a);
    expect(speechSteps(), BEFORE).toBe('');
    time.pass(QUEUE_SLACK_MS - 1); await idle(); expect(await state()).toBe('processing');
    time.pass(UNTIMED_AHEAD_MS); await vi.waitFor(async () => expect(await state()).toBe('failed'), { timeout: 10_000 }); await idle(); // no limit of a step is longer
    expect(workers.length, 'workers while the old one is still there').toBe(1);
    free(); expect(await done).toBe('prepared');
    expect(await stored(store, a.id)).toMatchObject({ last_error_code: 'TRANSCRIPTION_FAILED', processing_steps: { analysis: 'complete', transcription: 'failed', embeddings_description: 'complete' } });
    speech('');
  });
  it('row 18: beats hang in the worker and a transcription waits for them: its queue limit ends the step and the hung worker, and the next clip completes in a new one', async () => {
    hold('sound 0'); const time = limits(), { store, clips: [a, b] } = await page('clip30.mp3', 'clip45.mp3');
    (h.svc as AnalysisService).rhythm(store, b, async () => ({ sampleRate: 16000, channels: 1, data: [new Float32Array(16000)] })).catch(() => {}); // beats have no limit of their own
    await vi.waitFor(() => expect(steps.size).toBe(1), { timeout: 10_000 });
    const first = prepare(store, a, time.options); await speechAsked(store, a);
    expect(time.left(), 'the limit of the wait').toEqual([UNTIMED_AHEAD_MS + QUEUE_SLACK_MS]);
    time.pass(UNTIMED_AHEAD_MS + QUEUE_SLACK_MS); await idle(); expect(workers[0].terminated, 'the hung worker was told to end').toBe(true);
    expect(await first).toBe('prepared'); expect(await record(store, a.id)).toMatchObject({ stepErrors: { transcription: { code: 'ANALYSIS_QUEUE_TIMEOUT' } } });
    expect(await stored(store, a.id)).toMatchObject({ last_error_code: 'TRANSCRIPTION_FAILED', processing_steps: { transcription: 'failed' } });
    expect(await prepare(store, b)).toBe('prepared'); await complete(store, b.id);
    oneWorker(); expect(speechSteps(), WHILE).toBe('45 s: none');
  });
});

describe('T48 guards: what stays as it is', () => {
  it('row 5: Cancel while Whisper works ends the clip and its worker at once and stores no transcript, and the next clip gets its own results', async () => {
    const free = hold('whisper 30'), { store, clips: [a, b] } = await page(30, 45), first = prepare(store, a);
    await vi.waitFor(() => expect(whisperRuns).toBe(1), { timeout: 10_000 });
    const worker = workers.at(-1)!; expect(worker.terminated).toBe(false);
    expect(cancelPreparation(a.id)).toBe(true); expect(worker.terminated).toBe(true); expect(await first).toBe('failed'); // Whisper has not answered
    expect(await record(store, a.id)).toMatchObject(cancelled);
    expect(await stored(store, a.id)).toMatchObject({ processing_status: 'failed', last_error_code: 'CLIENT_PREPARATION_CANCELLED', processing_steps: { analysis: 'complete', transcription: 'failed' } });
    expect(await store.row('transcripts', a.id)).toBeUndefined();
    free(); await gone();
    expect(await prepare(store, b)).toBe('prepared'); await complete(store, b.id); own(await results(store, b.id), 45);
  });
  // The earlier pages stay open, like other tabs: a repair whose wait also covers another page's worker never gets to the second page's clip.
  it('row 6: two clips one after the other get the same description, transcript and search index as each one alone in a fresh page', async () => {
    const alone = [];
    for (const length of [30, 45]) { const { store, clips: [clip] } = await page(length); expect(await prepare(store, clip)).toBe('prepared'); alone.push(await results(store, clip.id)); }
    const { store, clips } = await page(30, 45), both = [];
    for (const clip of clips) { expect(await prepare(store, clip)).toBe('prepared'); await complete(store, clip.id); both.push(await results(store, clip.id)); }
    own(both[0], 30); own(both[1], 45);
    expect(both).toEqual(alone);
  });
  it('row 7: the vision model is loaded only in a description, and at most once in each', async () => {
    const { store, clips } = await page(30, 45);
    for (const clip of clips) expect(await prepare(store, clip)).toBe('prepared');
    const loads = visionLoads.map(message => `${message.request.task} ${seconds(message)} s`);
    expect(loads[0]).toBe('describe 30 s');
    expect(loads.slice(1).filter(load => load !== 'describe 45 s'), 'other loads of the vision model').toEqual([]);
    expect(loads.length, 'loads of the vision model for two descriptions').toBeLessThanOrEqual(2);
  });
  it('row 12: the speech of clip A waits nearly 10 minutes for the description of clip B, which goes on slowly: no limit ends either of them', async () => {
    const { free, time, store, a, b, first, second } = await speechWaits(); let go = free;
    expect(time.left(), 'the limits of the description of clip B and of the wait of clip A').toEqual([STANDSTILL_MS, STANDSTILL_MS + QUEUE_SLACK_MS]);
    for (let i = 0; i < 2; i++) { time.pass(STANDSTILL_MS - 1); go(); go = hold('vision 45'); await idle(); } // one more frame is finished each time
    go(); for (const done of [first, second]) expect(await done).toBe('prepared');
    for (const clip of [a, b]) await complete(store, clip.id);
  });
  it('row 16: a search after two clips finds both, also the one whose index was made in an earlier worker', async () => {
    const { store, clips } = await page(30, 45);
    for (const clip of clips) expect(await prepare(store, clip)).toBe('prepared');
    const { results } = await (h.svc as AnalysisService).search(store, SEARCH);
    expect([...new Set(results.map(row => row.assetId))].sort()).toEqual(clips.map(clip => clip.id).sort());
  });
  it('row 17: the worker dies by itself in a description: its lock is free, and the speech step gets a new worker', async () => {
    hold('vision 30'); const { store, clips: [a] } = await page(30), done = prepare(store, a);
    await vi.waitFor(() => expect(visionLoads.length).toBe(1), { timeout: 10_000 }); await idle();
    const worker = workers.at(-1)!; worker.end(); worker.onerror!({ message: 'synthetic crash' });
    expect(await done).toBe('prepared'); expect(await stored(store, a.id)).toMatchObject({ last_error_code: 'GEMINI_FAILED', processing_steps: { analysis: 'failed', transcription: 'complete' } });
    speech('30 s: none');
  });
});
