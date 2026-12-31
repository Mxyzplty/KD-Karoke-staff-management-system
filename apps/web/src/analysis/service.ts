// SPDX-License-Identifier: AGPL-3.0-only
// T19: the main thread's one analysis worker. Models load from the same-origin model root; a capability without its
// models is "unavailable" (C12), never faked. Cancelling a request terminates the worker and the next request starts a
// fresh one (a cancelled search only drops its answer; a sync not started yet is only skipped, audit F1 (c)). The footage index lives in the worker and is kept per asset in `search_index`; before each search it is
// brought in line with the stored rows, the current asset names and the project links (Footage search filters on them).
// T48: a transcription starts in a worker that has run no model, a description in one that has not transcribed. The worker
// before it finishes what it was asked and is ended; a new one is made only when every worker before it is gone.
// T51: an index starts in one that has not transcribed either, and a worker is ended as soon as its transcription is settled. This
// makes the overlap of old and new models smaller and wins time; nothing tells the page that the memory of an ended worker is back.
import { AnalysisWorker } from './worker-client';
import type { QueueTicket } from './worker-client';
import { AnalysisError } from './types';
import { unavailableError } from './availability';
import type { Availability, Capability } from './availability';
import type { AnalysisRequest } from './protocol';
import type { IndexEntry } from './search';
import type { SyncResult } from './sync';
import type { AssetInput, BeatAnalysis, Pcm, SearchRequest, SearchResponse, Transcript, VisualAnalysis } from './types';
import type { MediaInfo } from '../media/probe';
import type { ProjectStore } from '../store/database';
import type { Asset, AssetLink } from '../store/model';

/** Same-origin model root (dev: served from $CUTFRAME_FIXTURES by the Vite plugin). */
export const MODEL_ROOT = '/models/';
/** T36: the models that may use WebGPU (LocalModels' load keys, 'vision' first); an entry needs that model's T36 acceptance 1 to 4 green.
 *  The first entry moves the whole worker to ONNX Runtime's asyncify build (worker-client.ts), so it also needs, on that build: the other
 *  models' results compared with today's, vision on WASM checked (time and memory), and the harness's real device-loss test green. */
export const WEBGPU_MODELS: readonly string[] = [];
export type IndexRow = { id: string; embedder: string; entry: IndexEntry };
export type AnalysisRow = { id: string; analysis: VisualAnalysis; created_at: string };
/** `failed` is a voice-over whose transcription failed (Xapp part 2 §25: the asset is ready, transcription failed). */
export type TranscriptRow = { id: string; status: 'complete' | 'skipped' | 'failed'; transcript: Transcript | null; music?: boolean; reason?: string; error?: string; created_at: string };
/** `analysis: null` = audio the classifier treats as speech or sound (BEATS_NOT_MUSIC), kept so it is not re-run. */
export type RhythmRow = { id: string; analysis: BeatAnalysis | null; reason?: 'BEATS_NOT_MUSIC'; created_at: string };
/** `ms` (T37): what a request counts in a later request's queue cap. `wait` (T47): arms its own cap from now, with a fresh sum. */
type Ahead = { ms: number; wait?: () => void };
/** T48: the tasks that run a model. */
const MODEL_TASKS = new Set<AnalysisRequest['task']>(['transcribe', 'beats', 'describe', 'index', 'search', 'embed']);
/** `open` (T48): how many requests on this worker are not settled; `answered` is called when none is left. `used`: it was
 *  asked to run a model; `spoken`: a transcription. */
type Current = { worker: AnalysisWorker; ready: Promise<unknown>; indexed: Map<string, string>; open: number; answered?: () => void; used?: boolean; spoken?: boolean };
/** T37 (D120 item 4): a model step's request. `onQueued` arms its queue cap before it waits, and again (T47) each time the
 *  worker sends something for a request ahead; `onStart` arms its model deadline when the worker starts it; `onProgress`
 *  (T47): the worker finished a part of it (prepare.ts keeps the step's timer). */
export type ModelTiming = { deadlineMs: number; onQueued(capMs: number): void; onStart(): void; onProgress(): void };
/** The queue cap's fixed part. Lane A, 26 Nov about 04:40: about 10 × the 2 854 ms gap (T37 notes l.19). */
export const QUEUE_SLACK_MS = 30_000;
/** What a request ahead with no deadline of its own (search, sync, embed, beats, available, …), running or queued, counts
 *  in a queue cap: the 30 min ceiling of preparationBudgetMs (prepare.ts:42), lane A 27 Nov 06:30. */
export const UNTIMED_AHEAD_MS = 1_800_000;

export const assetInput = (asset: Asset, projectIds?: string[]): AssetInput => ({ id: asset.id, filename: asset.name, type: asset.type, duration: (asset.durationMs ?? 0) / 1000, ...(projectIds ? { projectIds } : {}), ...(asset.source?.description ? { description: asset.source.description } : {}) });
export class AnalysisService {
  private current?: Current;
  private availability?: Promise<Availability>;
  /** T37: each request not settled, in order. T48: on every worker, because a new one starts only after the one before it. */
  private ahead = new Set<Ahead>();
  /** T48: resolves when every worker made so far is gone; unset while the first one is in use. */
  private gone?: Promise<unknown>;
  /** T48: the place whose worker was made last. The others have no worker any more, or not yet. */
  private live?: Current;
  constructor(private modelRoot = MODEL_ROOT, private spawn = () => new AnalysisWorker()) {}
  /** The worker that takes the next request, `task`. */
  private open(task?: AnalysisRequest['task']): Current {
    if (this.current && (task === 'transcribe' ? this.current.used : (task === 'describe' || task === 'index') && this.current.spoken)) this.retire(this.current);
    if (!this.current) {
      const gone = this.gone, current = { indexed: new Map(), open: 0 } as unknown as Current;
      // D117: WASM, the browser backend of the worker checks and memory runs (accuracy rows are Node CPU); WebGPU per model is WEBGPU_MODELS (T36).
      const start = () => ((this.live = current).worker = this.spawn()).init({ modelRoot: this.modelRoot, device: 'wasm', ...(WEBGPU_MODELS.length ? { webgpu: WEBGPU_MODELS } : {}) });
      current.ready = !gone ? start() : new Promise((resolve, reject) => {
        let over = false; // no worker yet: `close` ends the wait, and none is made
        current.worker = { close: (error?: AnalysisError) => { over = true; reject(error); } } as unknown as AnalysisWorker;
        gone.then(() => { if (!over) resolve(start()); }).catch(reject);
      });
      current.ready.catch(() => {}); // awaited by each inference request
      this.current = current;
    }
    return this.current;
  }
  /** T48: `current` takes nothing new. It is ended when its open requests are settled. */
  private retire(current: Current) {
    this.current = undefined;
    const answered = new Promise<void>(resolve => { if (current.open) current.answered = resolve; else resolve(); });
    this.gone = Promise.all([this.gone, answered.then(() => { current.worker.close(); return current.worker.gone; })]);
  }
  private drop(current: Current, error: AnalysisError) {
    if (this.current === current) this.current = undefined;
    current.worker.close(error);
    const { gone } = current.worker; if (gone) this.gone = Promise.all([this.gone, gone]); // none while it still waited: no worker was made
  }
  /** Which capabilities have their local models; probed once per page (a failed probe is retried on the next call). */
  available(): Promise<Availability> {
    return this.availability ??= this.request<Availability>({ task: 'available', modelRoot: this.modelRoot }).catch(e => { this.availability = undefined; throw e; });
  }
  /** C12: ANALYSIS_UNAVAILABLE when the capability's local models are not served. */
  async require(capability: Capability) { if (!(await this.available())[capability]) throw unavailableError(capability); }
  /** One worker request. Aborting `signal` terminates the worker (ANALYSIS_CANCELLED for every pending request).
   *  `skipQueued` (audit F1 (c), the sync only): a request not posted or not started yet is skipped instead, the worker kept.
   *  `timing` (T37): a model step's request; its queue cap is the sum of what the requests ahead count + QUEUE_SLACK_MS,
   *  counted from the worker's last message for one of them (T47), so a slow worker never ends it and a dead one does.
   *  'covered': inside a timed step whose deadline already covers it (`entry` after `index`), so it counts 0. */
  async request<T>(request: AnalysisRequest, transfer: Transferable[] = [], signal?: AbortSignal, skipQueued = false, timing?: ModelTiming | 'covered'): Promise<T> {
    signal?.throwIfAborted();
    const current = this.open(request.task), ticket: QueueTicket = {};
    current.open++; current.used ||= MODEL_TASKS.has(request.task); current.spoken ||= request.task === 'transcribe';
    const timed = timing === 'covered' ? undefined : timing, own: Ahead = { ms: timed ? timed.deadlineMs : timing ? 0 : UNTIMED_AHEAD_MS };
    if (timed) own.wait = () => { let capMs = QUEUE_SLACK_MS; for (const r of this.ahead) { if (r === own) break; capMs += r.ms; } timed.onQueued(capMs); };
    this.ahead.add(own); own.wait?.();
    const heard = () => { let later = false; for (const r of this.ahead) { if (later) r.wait?.(); else later = r === own; } };
    let posted = false;
    const cancel = () => {
      if (skipQueued && (!posted || ticket.cancelQueued?.())) return;
      const error = new AnalysisError('ANALYSIS_CANCELLED', 'Analysis was cancelled.'), { live } = this;
      this.drop(current, error);
      // T48: its queue cap ran out before it had a worker, so the worker that it waited for is dead (T47) and is ended too. A cancel leaves that worker.
      if (live !== current && live?.open && signal?.reason?.code === 'ANALYSIS_QUEUE_TIMEOUT') this.drop(live, error);
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (request.task !== 'available' || this.gone) await current.ready;
      if (skipQueued) signal?.throwIfAborted();
      posted = true;
      return (await current.worker.run(request, transfer, ticket, timed && (() => { timed.onStart(); heard(); }), timed && (() => { timed.onProgress(); heard(); }))).value as T;
    } catch (e) {
      if ((e as AnalysisError).code === 'ANALYSIS_WORKER_FAILED') this.drop(current, e as AnalysisError);
      // T51: Transformers.js gives the error of one failed model run to every later run in that worker. ANALYSIS_FAILED is an error without a
      // code of ours, so the worker is ended, and what waits in it is cancelled: its owner asks again in a new one (prepare.ts, R1).
      else if ((e as AnalysisError).code === 'ANALYSIS_FAILED' && MODEL_TASKS.has(request.task)) this.drop(current, new AnalysisError('ANALYSIS_CANCELLED', 'Analysis was cancelled.'));
      throw signal?.aborted ? signal.reason : e;
    } finally {
      own.ms = 0; heard(); this.ahead.delete(own); signal?.removeEventListener('abort', cancel);
      // T51: while this request still counts as open, so `retire` waits for `answered`. After a cancel, a limit or a dead worker `drop` was first.
      if (request.task === 'transcribe' && this.current === current) this.retire(current);
      if (!--current.open) current.answered?.();
    }
  }
  /** The footage search's text embedder on any texts (T21 help search); ANALYSIS_UNAVAILABLE without its model. */
  async embed(texts: string[]): Promise<number[][]> { await this.require('embeddings'); return this.request<number[][]>({ task: 'embed', texts }); }
  /** Multicam offset (sync.ts): `source` source time − `target` source time; SYNC_LOW_CONFIDENCE below 0.5 (C10).
   *  Aborting `signal` (syncAndSwap's deadline, audit F1) drops the worker only once the sync has started; a sync still
   *  queued behind another task is skipped and that task keeps its worker (lane A ruling (c)). */
  syncOffset(source: Transcript, target: Transcript, signal?: AbortSignal): Promise<SyncResult> { return this.request<SyncResult>({ task: 'sync', source, target }, [], signal, true); }
  /** Index one asset in the worker and return the row that persists it. `timing` (T37): the embeddings step's. `entry` is
   *  posted in the same turn as `index`, so it sits next to it in the worker's queue and that one deadline covers both
   *  (lane A 27 Nov 06:30 §4). A failed `index` wins: `entry`'s rejection is caught and no row is returned. */
  async index(asset: AssetInput, analysis: VisualAnalysis | null, transcript: Transcript | null, signal?: AbortSignal, timing?: ModelTiming): Promise<IndexRow> {
    const current = this.open('index');
    const indexed = this.request({ task: 'index', asset, analysis, transcript }, [], signal, false, timing);
    const read = this.request<{ entry: IndexEntry | null; embedder: string }>({ task: 'entry', assetId: asset.id }, [], signal, false, timing && 'covered');
    read.catch(() => {});
    await indexed;
    const { entry, embedder } = await read;
    if (!entry) throw new AnalysisError('ANALYSIS_CANCELLED', 'Analysis was cancelled.'); // the worker was replaced in between
    current.indexed.set(asset.id, indexKey(asset.filename, asset.projectIds ?? []));
    return { id: asset.id, embedder, entry };
  }
  private searching: Promise<unknown> = Promise.resolve();
  /** One footage search; searches run one after another. Aborting `signal` (the search box cancels the previous query)
   *  rejects at once but leaves the worker running: terminating it would cancel preparation work in the same worker.
   *  ANALYSIS_CANCELLED without that abort means another request terminated the worker: the run is re-run once (R1). */
  async search(store: ProjectStore, request: SearchRequest, signal?: AbortSignal): Promise<SearchResponse> {
    signal?.throwIfAborted();
    const once = async () => {
      await this.require('embeddings');
      await this.sync(store);
      return this.request<SearchResponse>({ task: 'search', request });
    };
    const run = this.searching.catch(() => {}).then(() => once().catch(e => {
      if ((e as AnalysisError).code !== 'ANALYSIS_CANCELLED' || signal?.aborted) throw e;
      return once();
    }));
    this.searching = run;
    if (!signal) return run;
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
    return Promise.race([run, aborted]).finally(() => signal.removeEventListener('abort', onAbort));
  }
  /** `tries`: a worker replaced during the pass (another request was cancelled) is brought in line again, at most 3 passes (R5). */
  private async sync(store: ProjectStore, signal?: AbortSignal, tries = 3): Promise<void> {
    const current = this.open();
    const [rows, assets, links] = await Promise.all([store.rows<IndexRow>('search_index'), store.rows<Asset>('assets'), store.rows<AssetLink>('links')]);
    const byId = new Map(assets.map(a => [a.id, a])), projects = new Map<string, string[]>();
    for (const l of links) if (!l.deleted_at) projects.set(l.assetId, [...(projects.get(l.assetId) ?? []), l.projectId]);
    const live = rows.filter(r => byId.has(r.id)), stored = new Set(live.map(r => r.id));
    for (const id of [...current.indexed.keys()]) if (!stored.has(id)) { await this.request({ task: 'remove', assetId: id }, [], signal); current.indexed.delete(id); }
    for (const row of live) {
      if (this.current !== current) break; // replaced: the next pass brings the new worker in line
      const asset = byId.get(row.id)!, projectIds = (projects.get(row.id) ?? []).sort(), key = indexKey(asset.name, projectIds);
      if (current.indexed.get(row.id) === key) continue;
      const entry: IndexEntry = { ...row.entry, asset: { ...row.entry.asset, filename: asset.name, projectIds } };
      // Kept on the worker that was asked: when it answers, another one can be the current one (T48).
      const restored = this.request<boolean>({ task: 'restore', entry, embedder: row.embedder }, [], signal), asked = this.current;
      if (await restored) asked?.indexed.set(row.id, key);
      else await this.reindex(store, asset, projectIds, signal); // made by another embedder: embed it again
    }
    if (this.current !== current && tries > 1) await this.sync(store, signal, tries - 1);
  }
  private async reindex(store: ProjectStore, asset: Asset, projectIds: string[], signal?: AbortSignal) {
    const [analysis, transcript] = await Promise.all([store.row<AnalysisRow>('analyses', asset.id), store.row<TranscriptRow>('transcripts', asset.id)]);
    await store.putRow('search_index', await this.index(assetInput(asset, projectIds), analysis?.analysis ?? null, transcript?.transcript ?? null, signal));
  }
  private rhythms = new Map<string, Promise<RhythmRow>>();
  /** C11: an audio asset's beats, computed on first read at the file's own rate (as T19a scored it) and kept in
   *  `rhythms`. Not-music is kept too (`analysis: null`); a failure is not, so the next read tries again. */
  rhythm(store: Pick<ProjectStore, 'row' | 'putRow' | 'media'>, asset: Asset, decode = decodeAudio): Promise<RhythmRow> {
    let pending = this.rhythms.get(asset.id);
    if (!pending) {
      pending = (async () => {
        const stored = await store.row<RhythmRow>('rhythms', asset.id);
        if (stored) return stored;
        await this.require('beats');
        const pcm = await decode(await store.media.read(asset.id), asset.media as MediaInfo);
        let row: RhythmRow;
        try { row = { id: asset.id, analysis: await this.request<BeatAnalysis>({ task: 'beats', pcm, asset: { filename: asset.name, type: asset.type } }, [pcm.data[0].buffer]), created_at: new Date().toISOString() }; }
        catch (e) { if ((e as AnalysisError).code !== 'BEATS_NOT_MUSIC') throw e; row = { id: asset.id, analysis: null, reason: 'BEATS_NOT_MUSIC', created_at: new Date().toISOString() }; }
        if (await store.row('assets', asset.id)) await store.putRow('rhythms', row); // not for an asset deleted meanwhile
        return row;
      })().finally(() => this.rhythms.delete(asset.id));
      this.rhythms.set(asset.id, pending);
    }
    return pending;
  }
}
/** Mono PCM at the source rate, decoded in the media worker. */
const decodeAudio = async (blob: Blob, info: MediaInfo): Promise<Pcm> => (await import('../media/worker-client')).runWorker<Pcm>({ op: 'audio', blob, info });
const indexKey = (filename: string, projectIds: string[]) => JSON.stringify([filename, projectIds]);
export const analysisService = new AnalysisService();
