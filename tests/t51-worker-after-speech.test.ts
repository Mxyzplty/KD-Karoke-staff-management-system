// SPDX-License-Identifier: AGPL-3.0-only
// T51, red first: a worker is ended as soon as its transcription is settled and nothing else waits in it, and a worker that was asked for a
// transcription takes no search index. The real AnalysisService over a fake worker. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { AnalysisService } from '../apps/web/src/analysis/service';
import { AnalysisError } from '../apps/web/src/analysis/types';
import type { AssetInput, Pcm } from '../apps/web/src/analysis/types';
import type { AnalysisRequest } from '../apps/web/src/analysis/protocol';

const real = (ms: number) => new Promise<void>(res => setTimeout(res, ms));
/** The answer, or a clear error when none comes. */
async function soon<T>(answer: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer after 5 s: ${what}`)), 5000); });
  try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
}
const PCM: Pcm = { sampleRate: 16000, channels: 1, data: [new Float32Array(16)] };
const clip = (id: string): AssetInput => ({ id, filename: `${id}.mp4`, type: 'video', duration: 1 });
/** What `index()` gives back for a clip. */
const row = (id: string) => ({ id, embedder: 'synthetic', entry: { asset: clip(id), chunks: [], transcript: null } });

/** A page with its own service. `broken`: every transcription ends with this error. */
function rig(broken?: AnalysisError) {
  const workers: FakeWorker[] = [], holds = new Map<string, Promise<void>>();
  /** Answers one request after another, as the real worker does. It is gone some milliseconds after the first `close`. */
  class FakeWorker {
    asked: string[] = []; ends = 0; alive = true;
    /** How many older workers were not gone when this one was made. */
    beside = workers.filter(w => w.alive).length;
    private go!: () => void;
    gone = new Promise<void>(res => { this.go = res; });
    private line: Promise<unknown> = Promise.resolve();
    private open = new Set<(error: Error) => void>();
    init() { return Promise.resolve({ value: true }); }
    run(request: AnalysisRequest) {
      if (this.ends) return Promise.reject(new AnalysisError('ANALYSIS_CANCELLED', 'The analysis worker is closed.'));
      this.asked.push(request.task);
      return new Promise<{ value: unknown }>((resolve, reject) => {
        this.open.add(reject);
        this.line = this.line.then(async () => {
          await real(1); await holds.get(request.task);
          if (!this.open.delete(reject)) return; // closed meanwhile
          if (request.task === 'transcribe' && broken) reject(broken);
          else resolve({ value: request.task === 'entry' ? { entry: row(request.assetId).entry, embedder: 'synthetic' } : `${request.task} done` });
        });
      });
    }
    close(error: Error = new AnalysisError('ANALYSIS_CANCELLED', 'Analysis was cancelled.')) {
      if (!this.ends++) setTimeout(() => { this.alive = false; this.go(); }, 5);
      for (const reject of this.open) reject(error);
      this.open.clear();
    }
  }
  const svc = new AnalysisService('/models/', (() => { const w = new FakeWorker(); workers.push(w); return w; }) as never);
  return {
    svc, workers,
    /** The worker stops at this task until the returned function is called. */
    hold(task: AnalysisRequest['task']) { let free!: () => void; holds.set(task, new Promise<void>(res => { free = res; })); return free; },
    describe: () => soon(svc.request({ task: 'describe', frames: [], duration: 1 }), 'description'),
    transcribe: (signal?: AbortSignal) => soon(svc.request({ task: 'transcribe', pcm: PCM }, [], signal), 'transcription'),
    index: (id: string) => soon(svc.index(clip(id), null, null), `index of ${id}`),
    /** The first worker has been asked for a transcription. */
    speaking: () => vi.waitFor(() => expect(workers[0]?.asked).toContain('transcribe')),
    work: () => workers.map(w => w.asked),
    /** Each worker that transcribed was ended once, and no worker was made beside an older one. */
    check() {
      const spoken = workers.filter(w => w.asked.includes('transcribe'));
      expect(spoken.map(w => w.ends), 'ends of each worker that transcribed').toEqual(spoken.map(() => 1));
      expect(workers.map(w => w.beside), 'older workers not gone when each one was made').toEqual(workers.map(() => 0));
    },
  };
}
/** Longer than the page needs to end a worker that it wants to end. */
const quiet = () => real(30);
const WORK = 'the requests of each worker', ENDS = 'ends of the worker of the transcription';

describe('T51 the worker of a transcription is ended when it is settled, and takes no index', () => {
  it('row 1: the transcription is answered and nothing more is asked: its worker is ended once', async () => {
    const { workers, transcribe, work, check } = rig();
    expect(await transcribe()).toBe('transcribe done'); await quiet();
    expect(workers[0].ends, ENDS).toBe(1);
    expect(work(), WORK).toEqual([['transcribe']]); check();
  });
  it('row 2: description, transcription and index of one clip: three workers', async () => {
    const { describe, transcribe, index, work, check } = rig();
    await describe(); await transcribe();
    expect(await index('a')).toEqual(row('a'));
    expect(work(), WORK).toEqual([['describe'], ['transcribe'], ['index', 'entry']]); check();
  });
  it('row 3: three clips at once: the three indexes share one worker, which was never asked for a transcription', async () => {
    const { describe, transcribe, index, work, check } = rig(), ids = ['a', 'b', 'c'];
    const rows = await Promise.all(ids.map(async id => { await describe(); await transcribe(); return index(id); }));
    expect(rows).toEqual(ids.map(row));
    expect(work(), WORK).toEqual([['describe', 'describe', 'describe'], ['transcribe'], ['transcribe'], ['transcribe'], ['index', 'entry', 'index', 'entry', 'index', 'entry']]); check();
  });
  it('row 4: the transcription ends with an error: the caller gets it, its worker is ended once, and the index is made in another one', async () => {
    const error = new AnalysisError('ANALYSIS_FAILED', 'synthetic'), { workers, transcribe, index, work, check } = rig(error);
    await expect(transcribe()).rejects.toBe(error);
    await quiet(); expect(workers[0].ends, ENDS).toBe(1);
    expect(await index('a')).toEqual(row('a'));
    expect(work(), WORK).toEqual([['transcribe'], ['index', 'entry']]); check();
  });
  it('row 5: a request waits behind the transcription: the worker is ended only after the answer of that request', async () => {
    const { svc, workers, hold, transcribe, speaking, work, check } = rig(), freeSpeech = hold('transcribe'), freeTexts = hold('embed');
    const speech = transcribe(); await speaking();
    const texts = soon(svc.request({ task: 'embed', texts: ['cut'] }), 'embed'); texts.catch(() => {});
    freeSpeech(); expect(await speech).toBe('transcribe done'); await quiet();
    expect(workers[0].ends, `${ENDS} while a request still waits in it`).toBe(0);
    freeTexts(); expect(await texts).toBe('embed done'); await quiet();
    expect(workers[0].ends, `${ENDS} after the last answer`).toBe(1);
    expect(work(), WORK).toEqual([['transcribe', 'embed']]); check();
  });
  it('row 6 guard: Cancel of a running transcription: its worker is ended once, and two indexes after it share one new worker', async () => {
    const { workers, hold, transcribe, index, speaking, work, check } = rig(), cancel = new AbortController(); hold('transcribe');
    const speech = transcribe(cancel.signal).catch((error: unknown) => error); await speaking();
    cancel.abort(); const first = index('a'); // in the same turn, before the page has seen the end of the transcription
    expect(await speech).toBe(cancel.signal.reason);
    expect(await first).toEqual(row('a')); expect(await index('b')).toEqual(row('b')); await quiet();
    expect(workers[0].ends, ENDS).toBe(1);
    expect(work(), WORK).toEqual([['transcribe'], ['index', 'entry', 'index', 'entry']]); check();
  });
});
