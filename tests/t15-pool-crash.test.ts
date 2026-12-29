// SPDX-License-Identifier: AGPL-3.0-only
// D115-DW1 (red-first, D115): 'The decoder worker failed.' One Worker `error` event with no message on the preview pool
// restarts the worker and rejects the waiting requests as transient DECODE_ERROR (render/decoder-pool.ts restart).
// Oracle: the decider's ruling of 1 Dec 2026 (P and R adopted). decodeFrame itself retries once after one temporary
// failure (a timeout or a worker error), as export/decoders.ts frame() does (tests/t16a-decoders.test.ts:43-59).
// render/sources.ts picture() no longer adds its own retry, so the paused view keeps exactly two tries.
// P1, P2 and R1 are red on master. R2 and G1-G4 are guards green on master.
// Why the browser fired the worker error in the T21 and T42 runs was not found. This file tests the pool's reaction to the event.
// D115-DW2: D1, D2, D4 and D5 are red on eea7ba12, D3 is a guard. Oracle: lane A's choice of Fix 1 on 22 Dec 2026 (Author's
// items 112 and 118): after a load failure the one retry goes to a sibling worker. The trigger of the real worker error is
// still unknown.
// D6 and D7 are guards, green on eea7ba12 (review F2). P1's title says "its replacement answers", but since D115-DW2 a
// sibling answers there (review F4).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDecoderPool, decodeFrame, decoderCount, decoderFaults, decoderStats } from '../apps/web/src/render/decoder-pool';
import { picture, clearSources } from '../apps/web/src/render/sources';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import type { Draw } from '../apps/web/src/render/model';

vi.mock('../apps/web/src/mg/frames', () => ({ clearGraphics: vi.fn(), graphicPicture: vi.fn() }));
vi.mock('../apps/web/src/render/model', async () => ({ isStackedAlpha: (await vi.importActual<typeof import('../apps/web/src/render/model')>('../apps/web/src/render/model')).isStackedAlpha }));

type Req = { id: number; key: string; timeS: number; forceWasm: boolean; raw: boolean };
/** A scripted Worker: `script(worker, request)` decides what each posted request does (reply, error, or nothing). */
class StubWorker {
  static all: StubWorker[] = [];
  static script: (w: StubWorker, r: Req) => void = () => undefined;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string; preventDefault(): void }) => void) | null = null;
  posted: Req[] = []; terminated = false;
  constructor(public url: unknown, public options: unknown) { StubWorker.all.push(this); }
  postMessage(r: Req) { this.posted.push(r); queueMicrotask(() => { if (!this.terminated) StubWorker.script(this, r); }); }
  terminate() { this.terminated = true; }
  /** A frame valid from timeS for 1/30 s (first: false), so each request gets its own cache interval. */
  ok(r: Req) { this.onmessage?.({ data: { id: r.id, ok: true, ts: r.timeS, nextTs: r.timeS + 1 / 30, first: false, width: 2, height: 2, bitmap: { width: 2, close() { /* stub */ } } } }); }
  fail(r: Req, code: string) { this.onmessage?.({ data: { id: r.id, ok: false, code, message: `${code} from stub` } }); }
  /** The `error` event the browser fires when a module worker cannot load or start (empty message). */
  crash() { this.onerror?.({ message: '', preventDefault() { /* stub */ } }); }
}
const src = (key = 'crash') => ({ key, blob: new Blob(['x']), rotation: 0 as const });
const posted = () => StubWorker.all.reduce((n, w) => n + w.posted.length, 0);
const crashFirst = (count: number) => { let n = 0; StubWorker.script = (w, r) => { if (++n <= count) w.crash(); else w.ok(r); }; };
const realWorker = (globalThis as { Worker?: unknown }).Worker;
beforeEach(() => {
  closeDecoderPool();
  Object.assign(decoderStats, { requests: 0, hits: 0, reused: 0, timeouts: 0, evicted: 0 });
  StubWorker.all = [];
  StubWorker.script = (w, r) => w.ok(r);
  (globalThis as { Worker?: unknown }).Worker = StubWorker;
});
afterEach(() => {
  closeDecoderPool();
  clearSources();
  (globalThis as { Worker?: unknown }).Worker = realWorker;
  decoderFaults.timeouts = 0;
});

describe('D115-DW1 preview decoder pool retry', () => {
  it('P1: the first request\'s worker fires an error event, its replacement answers: decodeFrame resolves', async () => {
    crashFirst(1);
    const f = await decodeFrame(src(), 5);
    expect(f.width).toBe(2);
    expect(StubWorker.all.length, 'one restart').toBe(decoderCount() + 1);
    expect(StubWorker.all[0].terminated).toBe(true);
    expect(posted(), 'the request was sent again once').toBe(2);
    expect(decoderStats.timeouts).toBe(0);
  });

  it('P2: one error event with the paint decode and its prefetches waiting on the same worker: all resolve', async () => {
    let crashed = false;
    StubWorker.script = (w, r) => { if (!crashed && w.posted.length === 4) { crashed = true; w.crash(); } else if (crashed) w.ok(r); };
    const ms = [5, 40, 75, 110];   // the paint's ms first, then three ahead, as poolPicture (:328) then decodeAhead (:312) ask; ≥ 34 ms apart so no reply's interval covers the next
    const all = await Promise.allSettled(ms.map(m => decodeFrame(src(), m)));
    expect(all.map(a => a.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(StubWorker.all.length, 'one restart').toBe(decoderCount() + 1);
  });

  it('R1: decodeFrame resolves after one injected timeout', async () => {
    decoderFaults.timeouts = 1;
    const f = await decodeFrame(src(), 5);
    expect(f.width).toBe(2);
    expect(decoderStats.timeouts).toBe(1);
    expect(decoderFaults.timeouts).toBe(0);
    expect(posted(), 'the hung request is never posted; the retry is').toBe(1);
  });

  it('R2: a timeout and a worker error share one retry', async () => {
    decoderFaults.timeouts = 1;
    StubWorker.script = w => w.crash();
    const e = await decodeFrame(src(), 5).then(() => undefined, (x: unknown) => x);
    expect(e, 'rejected').toBeInstanceOf(Error);
    expect((e as { code?: string }).code).toBe('DECODE_ERROR');
    expect((e as { details?: { transient?: boolean } }).details?.transient).toBe(true);
    expect(posted()).toBeLessThanOrEqual(1);
  });

  it('G1: a source error is not retried', async () => {
    StubWorker.script = (w, r) => w.fail(r, 'DECODE_ERROR');
    const e = await decodeFrame(src(), 5).then(() => undefined, (x: unknown) => x);
    expect(e, 'rejected').toBeInstanceOf(Error);
    expect((e as Error).message).toBe('DECODE_ERROR from stub');
    expect((e as { code?: string }).code).toBe('DECODE_ERROR');
    expect((e as { details?: unknown }).details).toBeUndefined();
    expect(posted()).toBe(1);
    expect(StubWorker.all.length).toBe(decoderCount());
  });

  it('G2: consecutive worker errors reject within two requests', async () => {
    StubWorker.script = w => w.crash();
    const e = await decodeFrame(src(), 5).then(() => undefined, (x: unknown) => x);
    expect(e, 'rejected').toBeInstanceOf(Error);
    expect((e as { code?: string }).code).toBe('DECODE_ERROR');
    expect((e as { details?: { transient?: boolean } }).details?.transient).toBe(true);
    expect(posted()).toBeLessThanOrEqual(2);
    expect(StubWorker.all.length).toBeLessThanOrEqual(decoderCount() + 2);
  });

  it('G3: picture returns a frame after one worker error', async () => {
    // Today the sources.ts retry absorbs the error. After the fix the pool does.
    crashFirst(1);
    const asset = { id: 'a1', type: 'video', name: 'clip.mp4', mimeType: 'video/mp4', media: { video: { displayWidth: 320, displayHeight: 180, rotation: 0 } } } as Asset;
    const store = {
      row: vi.fn(async (table: string, id: string) => table === 'assets' && id === 'a1' ? structuredClone(asset) : undefined),
      media: { read: vi.fn(async () => new Blob(['original bytes'], { type: 'video/mp4' })), readProxy: vi.fn() },
    } as unknown as ProjectStore;
    const item: RecordData = { id: 'vid', type: 'video', details: { name: 'clip', useProxy: false }, metadata: { assetId: 'a1' } };
    const s = await picture(store, { kind: 'video', item, sourceMs: 5 } as unknown as Draw, undefined, 'capture');
    expect(s, JSON.stringify(s)).toMatchObject({ width: 320, height: 180 });
    expect(s).not.toHaveProperty('failed');
    expect((s as { image?: { width: number } }).image?.width).toBe(2);
    expect(posted(), 'one error event, then one more request').toBe(2);
    expect(StubWorker.all.length).toBe(decoderCount() + 1);
  });

  it('G4: closing the pool rejects pending work and starts no worker', async () => {
    StubWorker.script = () => undefined;
    const settled = decodeFrame(src(), 5).then(() => undefined, (x: unknown) => x);
    await vi.waitFor(() => expect(posted()).toBe(1));
    const workers = StubWorker.all.length;
    closeDecoderPool();
    const e = await settled;
    expect(e, 'rejected').toBeInstanceOf(Error);
    expect((e as Error).message).toBe('The decoder pool was closed.');
    await new Promise(r => setTimeout(r, 0));
    expect(StubWorker.all.length).toBe(workers);
    expect(posted()).toBe(1);
  });
});

/** Worker 0 and every worker built after the start fail to load; the siblings answer. */
const onlySiblingsAnswer = () => {
  const n = decoderCount();
  StubWorker.script = (w, r) => { const i = StubWorker.all.indexOf(w); if (i === 0 || i >= n) w.crash(); else w.ok(r); };
};

describe('D115-DW2 the retry after a load failure goes to a sibling worker', () => {
  it('D1: the replacement worker fails too, the siblings answer: decodeFrame resolves', async () => {
    const n = decoderCount();
    onlySiblingsAnswer();
    const [r] = await Promise.allSettled([decodeFrame(src(), 5)]);
    expect(r.status).toBe('fulfilled');
    expect(posted(), 'two tries').toBe(2);
    expect(StubWorker.all.length, 'one restart').toBe(n + 1);
    expect(StubWorker.all[n].posted.length, 'the replacement got no request').toBe(0);
    expect(decoderStats.timeouts).toBe(0);
  });

  it('D2: the same in a busy pool, where every worker holds a source', async () => {
    const n = decoderCount();
    for (let i = 0; i < n; i++) await decodeFrame(src(`s${i}`), 5);
    expect(StubWorker.all.map(w => w.posted.length), 'setup: one source on each worker').toEqual(Array(n).fill(1));
    onlySiblingsAnswer();
    const [r] = await Promise.allSettled([decodeFrame(src('s0'), 500)]);
    expect(r.status).toBe('fulfilled');
    expect(posted(), 'the setup, then two tries').toBe(n + 2);
    expect(StubWorker.all.length, 'one restart').toBe(n + 1);
    expect(StubWorker.all[n].posted.length, 'the replacement got no request').toBe(0);
  });

  it('D3: the replacement worker still gets work later', async () => {
    const n = decoderCount();
    crashFirst(1);
    await decodeFrame(src('a'), 5);
    await decodeFrame(src('b'), 5);
    expect(StubWorker.all.length, 'one restart').toBe(n + 1);
    expect(StubWorker.all[n].posted.length).toBeGreaterThan(0);
  });

  it('D4: another request binds the source to the replacement before the retry asks: the retry still goes to a sibling', async () => {
    const n = decoderCount(), others: Promise<PromiseSettledResult<unknown>[]>[] = [];
    StubWorker.script = (w, r) => {
      const i = StubWorker.all.indexOf(w);
      if (i > 0 && i < n) { w.ok(r); return; }
      w.crash();
      // Runs before the retry: decodeFrame posts at once here, so this request binds the source to the replacement.
      if (!others.length) others.push(Promise.allSettled([decodeFrame(src(), 500)]));
    };
    const [first] = await Promise.allSettled([decodeFrame(src(), 5)]);
    expect(first.status).toBe('fulfilled');
    expect((await others[0])[0].status, 'the other request').toBe('fulfilled');
    expect(StubWorker.all[n].posted.map(r => r.timeS), 'the replacement got the other request only').toEqual([0.5]);
    expect(StubWorker.all.length, 'two restarts').toBe(n + 2);
  });

  it('D5: four requests wait on the failed worker: their retries all go to one sibling', async () => {
    const n = decoderCount();
    let crashed = false;
    StubWorker.script = (w, r) => {
      const i = StubWorker.all.indexOf(w);
      if (i > 0 && i < n) w.ok(r);
      else if (i >= n) w.crash();
      else if (!crashed && w.posted.length === 4) { crashed = true; w.crash(); }
    };
    const all = await Promise.allSettled([5, 40, 75, 110].map(m => decodeFrame(src(), m)));   // the times of P2
    expect(all.map(a => a.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    expect(StubWorker.all.slice(1, n).map(w => w.posted.length).filter(Boolean), 'one sibling got all four').toEqual([4]);
    expect(StubWorker.all.length, 'one restart').toBe(n + 1);
  });

  it('D6: after a timeout the retry still goes to the replacement worker', async () => {
    const n = decoderCount();
    decoderFaults.timeouts = 1;
    await decodeFrame(src(), 5);
    expect(decoderStats.timeouts).toBe(1);
    expect(StubWorker.all.map(w => w.posted.length), 'only the replacement got a request').toEqual([...Array(n).fill(0), 1]);
  });

  it('D7: after a worker error with a message the retry still goes to the replacement worker', async () => {
    const n = decoderCount();
    StubWorker.script = (w, r) => { if (StubWorker.all.indexOf(w) === 0) w.onerror?.({ message: 'Uncaught Error: x', preventDefault() { /* stub */ } }); else w.ok(r); };
    await decodeFrame(src(), 5);
    expect(StubWorker.all.map(w => w.posted.length), 'the first worker, then the replacement').toEqual([1, ...Array(n - 1).fill(0), 1]);
  });
});
