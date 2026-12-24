// SPDX-License-Identifier: AGPL-3.0-only
// T15 audit F12 (red-first, D115): a merge request has a time limit, so a hung merge worker no longer leaves its picture pending for ever.
// Oracle: the merge takes the limit of the pool that asked for the picture (lane D, 22 Dec 2026). Preview: the decoder pool's 5 s
// per request (T15 notes P3, final since D119). Export: its own 30 s. A timed-out worker is replaced and only the request it holds is
// rejected (review L1, lane A, 22 Dec 2026): preview and export share the pool, and a slow preview merge must not end the export's
// requests. The other requests wait on the main thread, one per worker is posted, and the limit runs from that post (L1 rest, 23 Dec
// 2026). A worker error still rejects every pending request (findings §13), the waiting ones too.
// The two worker-error tests of F12 are guards. The other F12 tests were red before their fix: no request had a timer.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportDecoders, REQUEST_TIMEOUT_MS as EXPORT_LIMIT } from '../apps/web/src/export/decoders';
import { REQUEST_TIMEOUT_MS as PREVIEW_LIMIT } from '../apps/web/src/render/decoder-pool';
import { closeMergePool, mergeStackedAlpha } from '../apps/web/src/render/merge-pool';

type Req = { id: number; width: number; height: number };
/** A scripted Worker: `script(worker, request)` decides what each posted request does (reply, or nothing). */
class StubWorker {
  static all: StubWorker[] = [];
  static script: (w: StubWorker, r: Req) => void = () => undefined;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
  posted: Req[] = []; terminated = false;
  constructor(public url: unknown, public options?: { type?: string }) { StubWorker.all.push(this); }
  postMessage(r: Req) { this.posted.push(r); queueMicrotask(() => { if (!this.terminated) StubWorker.script(this, r); }); }
  terminate() { this.terminated = true; }
  merged(r: Req) { this.onmessage?.({ data: { id: r.id, bitmap: { close() { /* stub */ } }, width: r.width >> 1, height: r.height } }); }
  decoded(r: Req) { this.onmessage?.({ data: { id: r.id, ok: true, ts: 0, nextTs: 1, first: true, width: 4, height: 2, data: new ArrayBuffer(32) } }); }
}
const hang = () => undefined, answer = (w: StubWorker, r: Req) => w.merged(r);
const merge = () => mergeStackedAlpha(new ArrayBuffer(32), 4, 2);
/** A merge that its width tells apart; `widths` lists what a worker was sent. */
const sized = (width: number) => mergeStackedAlpha(new ArrayBuffer(width * 8), width, 2), widths = (w: StubWorker) => w.posted.map(r => r.width);
/** Follows a promise without waiting for it. */
function watch(p: Promise<{ width: number }>) {
  const s = { state: 'pending', name: '', message: '', width: 0 };
  p.then(v => { s.state = 'resolved'; s.width = v.width; }, (e: Error) => { s.state = 'rejected'; s.name = e.name; s.message = e.message; });
  return s;
}
const cores = (hardwareConcurrency: number) => vi.stubGlobal('navigator', { hardwareConcurrency });
const TIMED_OUT = 'Color/alpha merge timed out after 5 s.';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  StubWorker.all = []; StubWorker.script = hang;
  vi.stubGlobal('Worker', StubWorker); cores(1);
});
afterEach(() => { closeMergePool(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('T15 audit F12: the merge pool\'s time limit', () => {
  it('a worker that never answers: pending just before the preview\'s 5 s, rejected at 5 s, the worker ended and replaced', async () => {
    expect(PREVIEW_LIMIT).toBe(5000);
    const s = watch(merge());
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT - 1);
    expect(s.state, 'just before the limit').toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(s, 'at the limit').toMatchObject({ state: 'rejected', message: TIMED_OUT });
    expect(StubWorker.all.map(w => w.terminated)).toEqual([true, false]);
  });

  it('a timeout rejects only the request that hung, ends only its worker, and the next waiting request goes to the new worker', async () => {
    cores(2);
    const a = watch(merge()); // worker 0
    await vi.advanceTimersByTimeAsync(1000);
    const b = watch(merge()), c = watch(merge()), d = watch(merge()); // worker 1, then two that wait
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT - 1000);
    expect(a, 'the request that hung').toMatchObject({ state: 'rejected', message: TIMED_OUT });
    expect([b.state, c.state, d.state], 'the other requests').toEqual(['pending', 'pending', 'pending']);
    expect(StubWorker.all.map(w => w.terminated)).toEqual([true, false, false]);
    expect(StubWorker.all.map(w => w.posted.length), 'c is on the new worker, d waits').toEqual([1, 1, 1]);
    expect(vi.getTimerCount(), 'the timers of b and c').toBe(2);
  });

  it('a 5 s timeout on one worker leaves an export\'s 30 s request on another worker waiting, and it then resolves', async () => {
    cores(2);
    const preview = watch(merge()), exported = watch(mergeStackedAlpha(new ArrayBuffer(32), 4, 2, 'bitmap', EXPORT_LIMIT));
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    expect(preview).toMatchObject({ state: 'rejected', message: TIMED_OUT });
    expect(exported.state, 'the export\'s request').toBe('pending');
    answer(StubWorker.all[1], StubWorker.all[1].posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(exported).toMatchObject({ state: 'resolved', width: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the next request after a timeout is answered by the new worker', async () => {
    const first = watch(merge());
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    expect(first.state).toBe('rejected');
    StubWorker.script = answer;
    const second = watch(merge());
    await vi.advanceTimersByTimeAsync(0);
    expect(second).toMatchObject({ state: 'resolved', width: 2 });
    expect(StubWorker.all.map(w => w.posted.length)).toEqual([1, 1]);
  });

  it('an answer in time leaves no timer behind', async () => {
    StubWorker.script = answer;
    const s = watch(merge());
    expect(vi.getTimerCount(), 'the limit runs from the post').toBe(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.state).toBe('resolved');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closeMergePool() leaves no timer behind, and no worker starts in the closed pool', async () => {
    watch(merge());
    expect(vi.getTimerCount(), 'the limit runs from the post').toBe(1);
    closeMergePool();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    expect(StubWorker.all.length).toBe(1);
  });

  it('guard: a worker error keeps its text and leaves no timer behind', async () => {
    const s = watch(merge());
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    await vi.advanceTimersByTimeAsync(0);
    expect(s).toMatchObject({ state: 'rejected', message: 'Color/alpha merge worker error' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('guard: a worker error rejects the requests of every worker, and ends and replaces only the failed one (findings §13)', async () => {
    cores(2);
    const a = watch(merge()), b = watch(merge()); // workers 0, 1
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    await vi.advanceTimersByTimeAsync(0);
    expect([a, b]).toMatchObject([{ state: 'rejected', message: 'Color/alpha merge worker error' }, { state: 'rejected', message: 'Color/alpha merge worker error' }]);
    expect(StubWorker.all.map(w => w.terminated)).toEqual([true, false, false]);
    expect(vi.getTimerCount(), 'worker 1 is still busy').toBe(1);
    answer(StubWorker.all[1], StubWorker.all[1].posted[0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('through the export\'s decoders: still pending at 5 s, rejected at the export\'s 30 s', async () => {
    expect(EXPORT_LIMIT).toBe(30_000);
    StubWorker.script = (w, r) => { if (w.options?.type === 'module') w.decoded(r); }; // the decoder answers, the merge worker hangs
    const d = new ExportDecoders();
    const s = watch(d.frame({ key: 'a', blob: new Blob(['x']), rotation: 0, stackedAlpha: true }, 0));
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    expect(StubWorker.all.map(w => w.posted.length), 'one decode, one merge').toEqual([1, 1]);
    expect(s.state, 'at the preview\'s limit').toBe('pending');
    await vi.advanceTimersByTimeAsync(EXPORT_LIMIT - PREVIEW_LIMIT - 1);
    expect(s.state, 'just before the export\'s limit').toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect(s).toMatchObject({ state: 'rejected', message: 'Color/alpha merge timed out after 30 s.' });
    d.closeAll();
  });
});

describe('T15 audit L1 rest: the main thread keeps the waiting merges', () => {
  it('one worker: a merge that hangs is rejected at 5 s, the one behind it gets its own 5 s on the new worker', async () => {
    const a = watch(merge()), b = watch(merge());
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    expect([a.state, b.state], 'at 5 s').toEqual(['rejected', 'pending']);
    expect(a.message).toBe(TIMED_OUT);
    answer(StubWorker.all[0], StubWorker.all[0].posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(b.state, 'after a late answer of the replaced worker').toBe('pending');
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT - 1);
    expect(b.state, 'just before its own limit').toBe('pending');
    answer(StubWorker.all[1], StubWorker.all[1].posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(b).toMatchObject({ state: 'resolved', width: 2 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a late error of a worker replaced after a timeout does nothing: the new worker stays and its request resolves', async () => {
    watch(merge()); const b = watch(merge());
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT);
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    await vi.advanceTimersByTimeAsync(0);
    expect(StubWorker.all.map(w => w.terminated)).toEqual([true, false]);
    expect(b.state).toBe('pending');
    answer(StubWorker.all[1], StubWorker.all[1].posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(b).toMatchObject({ state: 'resolved', width: 2 });
  });

  it('one worker: two merges of 4 s each both resolve', async () => {
    let held = 0; // like a real worker, one after the other
    StubWorker.script = (w, r) => { setTimeout(() => { held--; w.merged(r); }, ++held * 4000); };
    const a = watch(merge()), b = watch(merge());
    await vi.advanceTimersByTimeAsync(4000);
    expect([a.state, b.state], 'at 4 s').toEqual(['resolved', 'pending']);
    await vi.advanceTimersByTimeAsync(4000);
    expect([a.state, b.state], 'at 8 s').toEqual(['resolved', 'resolved']);
    expect(StubWorker.all.length, 'no worker replaced').toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a busy worker has one posted request, and the queue goes out first in, first out', async () => {
    const all = [watch(sized(4)), watch(sized(6)), watch(sized(8))], [worker] = StubWorker.all;
    expect(widths(worker), 'one posted').toEqual([4]);
    expect(vi.getTimerCount(), 'only the posted request has a timer').toBe(1);
    answer(worker, worker.posted[0]);
    expect(widths(worker), 'after the first answer').toEqual([4, 6]);
    answer(worker, worker.posted[1]);
    expect(widths(worker), 'after the second answer').toEqual([4, 6, 8]);
    answer(worker, worker.posted[2]);
    await vi.advanceTimersByTimeAsync(0);
    expect(all).toMatchObject([{ state: 'resolved', width: 2 }, { state: 'resolved', width: 3 }, { state: 'resolved', width: 4 }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('free workers take the requests in turn, a busy one is passed over', () => {
    cores(3);
    for (const width of [4, 6, 8]) watch(sized(width)); // workers 0, 1, 2
    const [w0, w1, w2] = StubWorker.all;
    answer(w1, w1.posted[0]);
    watch(sized(10));
    expect([w0, w1, w2].map(widths), 'only worker 1 is free').toEqual([[4], [6, 10], [8]]);
    answer(w0, w0.posted[0]); answer(w2, w2.posted[0]);
    watch(sized(12)); watch(sized(14));
    expect([w0, w1, w2].map(widths), 'worker 2 is next, then worker 0').toEqual([[4, 14], [6, 10], [8, 12]]);
  });

  it('a worker error also rejects the requests in the queue, and the new worker gets none of them', async () => {
    const a = watch(merge()), b = watch(merge());
    expect(StubWorker.all[0].posted.length, 'b is in the queue').toBe(1);
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    await vi.advanceTimersByTimeAsync(0);
    expect([a, b]).toMatchObject([{ state: 'rejected', message: 'Color/alpha merge worker error' }, { state: 'rejected', message: 'Color/alpha merge worker error' }]);
    expect(StubWorker.all.map(w => w.posted.length)).toEqual([1, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after a worker error, a worker that is still busy with its rejected request gets the next one when it has answered', async () => {
    cores(2);
    watch(sized(4)); watch(sized(6)); // workers 0, 1
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    watch(sized(8)); const d = watch(sized(10));
    const [, w1, replaced] = StubWorker.all;
    expect([replaced, w1].map(widths), 'worker 1 still holds its first').toEqual([[8], [6]]);
    answer(w1, w1.posted[0]);
    expect(widths(w1), 'worker 1 has answered').toEqual([6, 10]);
    answer(w1, w1.posted[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(d).toMatchObject({ state: 'resolved', width: 5 });
  });

  it('a worker that hangs after another worker\'s error is replaced at its limit, and the new worker answers', async () => {
    cores(2);
    const a = watch(merge()), b = watch(merge()); // workers 0, 1
    await vi.advanceTimersByTimeAsync(1000);
    StubWorker.all[0].onerror!({ message: '', preventDefault() { /* stub */ } });
    await vi.advanceTimersByTimeAsync(PREVIEW_LIMIT - 1001);
    expect([a, b]).toMatchObject([{ state: 'rejected', message: 'Color/alpha merge worker error' }, { state: 'rejected', message: 'Color/alpha merge worker error' }]);
    expect(StubWorker.all.map(w => w.terminated), 'just before the limit').toEqual([true, false, false]);
    await vi.advanceTimersByTimeAsync(1);
    expect(StubWorker.all.map(w => w.terminated), 'at the limit').toEqual([true, true, false, false]);
    expect(b.message, 'keeps its first text').toBe('Color/alpha merge worker error');
    StubWorker.script = answer;
    const c = watch(merge()), d = watch(merge()); // the new workers 0, 1
    await vi.advanceTimersByTimeAsync(0);
    expect(StubWorker.all.map(w => w.posted.length)).toEqual([1, 1, 1, 1]);
    expect([c.state, d.state]).toEqual(['resolved', 'resolved']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a post that throws rejects only its own request, leaves no timer, and the worker takes the next one', async () => {
    const a = watch(sized(4)), b = watch(sized(6)), c = watch(sized(8)), [worker] = StubWorker.all;
    const post = worker.postMessage;
    worker.postMessage = () => { worker.postMessage = post; throw new DOMException('An ArrayBuffer is detached.', 'DataCloneError'); }; // once
    answer(worker, worker.posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect([a, b, c]).toMatchObject([{ state: 'resolved' }, { state: 'rejected', message: 'An ArrayBuffer is detached.' }, { state: 'pending' }]);
    expect(widths(worker)).toEqual([4, 8]);
    expect(vi.getTimerCount(), 'the timer of c').toBe(1);
    answer(worker, worker.posted[1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(c).toMatchObject({ state: 'resolved', width: 4 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closeMergePool() empties the queue: nothing old starts in the new pool', async () => {
    watch(sized(4)); watch(sized(6));
    expect(widths(StubWorker.all[0]), 'the second is in the queue').toEqual([4]);
    closeMergePool();
    expect(vi.getTimerCount()).toBe(0);
    const c = watch(sized(8)), fresh = StubWorker.all[1];
    answer(fresh, fresh.posted[0]);
    await vi.advanceTimersByTimeAsync(0);
    expect(c).toMatchObject({ state: 'resolved', width: 4 });
    expect(widths(fresh), 'only the new request').toEqual([8]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a late error of worker 1 of a closed pool does nothing: the next request gets a worker and resolves', async () => {
    cores(2);
    vi.resetModules(); // a pool of its own: without the fix, this one can't be closed again
    const pool = await import('../apps/web/src/render/merge-pool');
    watch(pool.mergeStackedAlpha(new ArrayBuffer(32), 4, 2));
    pool.closeMergePool();
    StubWorker.all[1].onerror!({ message: '', preventDefault() { /* stub */ } });
    StubWorker.script = answer;
    const s = watch(pool.mergeStackedAlpha(new ArrayBuffer(32), 4, 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(s).toMatchObject({ state: 'resolved', width: 2 });
    expect(StubWorker.all.length, 'two closed, two new').toBe(4);
    pool.closeMergePool();
  });
});

describe('T15 audit L4: an error in the merge worker\'s handler', () => {
  it('rejects only its own request, with the error\'s name and message, and the same worker takes the next one', async () => {
    // The real worker source: a fresh module makes its Blob here, and the Blob's text runs with stubs for the worker's globals.
    const sources: Blob[] = [];
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(b => { sources.push(b as Blob); return 'blob:merge'; });
    vi.resetModules();
    const pool = await import('../apps/web/src/render/merge-pool');
    try {
      const a = watch(pool.mergeStackedAlpha(new ArrayBuffer(32), 4, 2)), b = watch(pool.mergeStackedAlpha(new ArrayBuffer(32), 4, 2));
      const [worker] = StubWorker.all;
      let images = 0;
      const createImageBitmap = () => { if (!images++) throw new RangeError('Array buffer allocation failed'); return { close() { /* stub */ } }; };
      const handler = new Function('postMessage', 'ImageData', 'createImageBitmap', `let onmessage;\n${await sources[0].text()}\nreturn onmessage;`)(
        (data: unknown) => worker.onmessage?.({ data }), class { /* stub */ }, createImageBitmap) as (e: { data: Req }) => Promise<void>;
      const run = (r: Req) => handler({ data: r }).catch(() => undefined); // in a real worker too, nobody hears this rejection
      await run(worker.posted[0]);
      await vi.advanceTimersByTimeAsync(0);
      expect(a).toMatchObject({ state: 'rejected', name: 'RangeError', message: 'Array buffer allocation failed' });
      expect(b.state).toBe('pending');
      expect(pool.mergeStats.errors).toBe(1);
      await run(worker.posted[1]);
      await vi.advanceTimersByTimeAsync(0);
      expect(b).toMatchObject({ state: 'resolved', width: 2 });
      expect(StubWorker.all.map(w => w.terminated), 'the worker stays').toEqual([false]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { pool.closeMergePool(); create.mockRestore(); }
  });
});
