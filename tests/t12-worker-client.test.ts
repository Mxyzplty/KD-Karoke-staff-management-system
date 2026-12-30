// SPDX-License-Identifier: AGPL-3.0-only
// T12 the real MaskWorker client and the real job queue over a controlled browser Worker (M1, M2): a closed worker answers every later
// request with the error it closed on, nothing posted to a dead worker waits for ever, and a crash is followed by a job that finishes.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Asset } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack, resetIds, video } from './t03-fixtures';
import { cancelMaskJob, installMaskJobs, startRemoval, useMaskEngine, useMaskJobs } from '../apps/web/src/masks/jobs';
import { MASK_CODES, MaskError } from '../apps/web/src/masks/protocol';
import type { MaskRequest } from '../apps/web/src/masks/protocol';
import { MaskWorker } from '../apps/web/src/masks/worker-client';

class FakeWorker {
  static made: FakeWorker[] = [];
  sent: { id?: number }[] = []; terminated = 0;
  onmessage: ((e: { data: unknown }) => void) | null = null; onerror: ((e: { message: string }) => void) | null = null;
  constructor() { FakeWorker.made.push(this); }
  postMessage(m: { id?: number }) { this.sent.push(m); }
  terminate() { this.terminated++; }
  get requests() { return this.sent.filter(m => m.id !== undefined); }
}
const frame = { task: 'frame', source: { blob: new Blob(['x']), rotation: 0 }, atUs: 0 } as MaskRequest;
const within = (p: Promise<unknown>) => Promise.race([p.then(() => 'resolved', (e: { code?: string; message?: string }) => e), new Promise(r => setTimeout(() => r('still waiting'), 50))]);
const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  FakeWorker.made = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('location', { href: 'http://localhost/' });
});
afterEach(() => { vi.unstubAllGlobals(); resetIds(); });

describe('MaskWorker: closing', () => {
  it('a request after close rejects with the error it closed on and posts nothing', async () => {
    const w = new MaskWorker(), worker = FakeWorker.made[0], error = new MaskError(MASK_CODES.failed, 'closed here');
    w.close(error);
    expect(await within(w.run(frame))).toBe(error);
    expect(worker.requests).toEqual([]);
  });
  it('`closed` turns true on close and on a crash, not before', () => {
    const closing = new MaskWorker(), crashing = new MaskWorker();
    expect(closing.closed).toBe(false);
    closing.close();
    expect(closing.closed).toBe(true);
    FakeWorker.made[1].onerror!({ message: 'boom' });
    expect(crashing.closed).toBe(true);
  });
  it('a crash rejects what is running with MASK_FAILED and its message, and the next request gets the same answer', async () => {
    const w = new MaskWorker(), running = w.run(frame);
    FakeWorker.made[0].onerror!({ message: 'boom' });
    expect(await within(running)).toMatchObject({ code: MASK_CODES.failed, message: 'boom' });
    expect(await within(w.run(frame))).toMatchObject({ code: MASK_CODES.failed, message: 'boom' });
  });
  it('close twice terminates once and keeps the first error', async () => {
    const w = new MaskWorker(), first = new MaskError(MASK_CODES.failed, 'first');
    w.close(first); w.close(new MaskError(MASK_CODES.failed, 'second'));
    expect(FakeWorker.made[0].terminated).toBe(1);
    expect(await within(w.run(frame))).toBe(first);
  });
});

const webgpuFailed = (id: number | undefined, message = 'x') => ({ data: { id, kind: 'failed', code: 'MASK_WEBGPU_FAILED', message } });
const initOf = (w: FakeWorker) => (w.sent[0] as { id?: number; init: { root: string; wasm: object } }).init;

describe('MaskWorker: WebGPU failed, so a second worker takes over on WASM', () => {
  it('the first worker is ended, then a second is made, told to use only WASM with the same root and files, and gets the open request', async () => {
    const endedWhenMade: number[] = [];
    vi.stubGlobal('Worker', class extends FakeWorker { constructor() { super(); endedWhenMade.push(FakeWorker.made[0].terminated); } });
    const w = new MaskWorker('/here/'), running = w.run(frame), first = FakeWorker.made[0];
    running.catch(() => undefined);
    first.onmessage!(webgpuFailed(1));
    await flush();
    expect(endedWhenMade).toEqual([0, 1]);
    expect(first.terminated).toBe(1);
    expect(initOf(first)).not.toHaveProperty('wasmOnly');
    expect(initOf(first).root).toBe('/here/');
    expect(FakeWorker.made[1].sent).toEqual([{ init: { ...initOf(first), wasmOnly: true } }, { id: 1, request: frame }]);
    FakeWorker.made[1].onmessage!({ data: { id: 1, kind: 'done', value: { segments: 1 } } });
    expect(await within(running)).toBe('resolved');
  });
  it('what the first worker still sends counts for nothing: the user sees the second worker\'s progress and gets its answer', async () => {
    const seen: number[][] = [], w = new MaskWorker(), running = w.run(frame, (done, total) => { seen.push([done, total]); }), first = FakeWorker.made[0];
    running.catch(() => undefined);
    first.onmessage!(webgpuFailed(1));
    await flush();
    expect(FakeWorker.made).toHaveLength(2);
    first.onmessage?.({ data: { id: 1, kind: 'progress', done: 9, total: 9, backend: 'webgpu' } });
    first.onmessage?.({ data: { id: 1, kind: 'done', value: { segments: 9 } } });
    first.onmessage?.(webgpuFailed(1));
    first.onerror?.({ message: 'the old worker crashed' });
    await flush();
    expect(w.closed).toBe(false);
    expect(FakeWorker.made).toHaveLength(2);
    FakeWorker.made[1].onmessage!({ data: { id: 1, kind: 'progress', done: 1, total: 2, backend: 'wasm' } });
    FakeWorker.made[1].onmessage!({ data: { id: 1, kind: 'done', value: { segments: 1 } } });
    expect(await within(running)).toBe('resolved');
    expect(await running).toEqual({ segments: 1 });
    expect(seen).toEqual([[1, 2]]);
  });
  it('the second worker sends the same code: that request fails with it, there is no third worker, and the next request is done', async () => {
    const w = new MaskWorker(), running = w.run(frame);
    running.catch(() => undefined);
    FakeWorker.made[0].onmessage!(webgpuFailed(1));
    await flush();
    expect(FakeWorker.made).toHaveLength(2);
    const second = FakeWorker.made[1];
    second.onmessage!(webgpuFailed(1, 'again'));
    expect(await within(running)).toMatchObject({ code: 'MASK_WEBGPU_FAILED', message: 'again' });
    const next = w.run(frame);
    second.onmessage!({ data: { id: 2, kind: 'done', value: { segments: 1 } } });
    expect(await within(next)).toBe('resolved');
    expect(second.requests.map(m => m.id)).toEqual([1, 2]);
    expect(second.terminated).toBe(0);
    expect(FakeWorker.made).toHaveLength(2);
  });
  it('a job the user cancels while the second worker is at it: cancelled, that worker is ended, nothing is attached, and the next job starts on a fresh worker', async () => {
    const e = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('vid', 'V1', 0, 2000, 0, 2000, { metadata: { assetId: 'a1' } })] }));
    const asset = { id: 'a1', durationMs: 2000, media: { video: { fps: 30, displayWidth: 10, displayHeight: 10 } } } as unknown as Asset;
    const answer = (w: FakeWorker) => ({ data: { id: w.requests[0].id, kind: 'done', value: { raster: { file: new Blob(['x']), frameCount: 1, width: 10, height: 10 }, segments: 1 } } });
    useMaskEngine(async () => new MaskWorker());
    const uninstall = installMaskJobs({ read: async () => new Blob(['src']), writeMask: async () => undefined });
    try {
      const ctx = { bus: e.bus, asset: () => asset, origin: 'user' as const };
      const one = startRemoval(ctx, 'vid');
      one.done.catch(() => undefined);
      await flush();
      const first = FakeWorker.made[0];
      first.onmessage!(webgpuFailed(first.requests[0].id));
      await flush();
      expect(FakeWorker.made).toHaveLength(2);
      const second = FakeWorker.made[1];
      expect(second.requests).toEqual(first.requests);
      cancelMaskJob(useMaskJobs.getState().jobs[0].id);
      await flush();
      second.onmessage?.(answer(second));
      await flush();
      expect(useMaskJobs.getState().jobs[0]).toMatchObject({ state: 'cancelled', code: MASK_CODES.cancelled });
      expect([first.terminated, second.terminated]).toEqual([1, 1]);
      expect(e.doc.items[0].masks ?? []).toEqual([]);
      const two = startRemoval(ctx, 'vid');
      two.done.catch(() => undefined);
      await flush();
      expect(FakeWorker.made).toHaveLength(3);
      const third = FakeWorker.made[2];
      expect(initOf(third)).not.toHaveProperty('wasmOnly');
      third.onmessage!(answer(third));
      expect(await within(two.done)).toBe('resolved');
      expect(e.doc.items[0].masks).toHaveLength(1);
    } finally { uninstall(); }
  });
});

describe('M2 through the real client: a worker crash, then a job that finishes', () => {
  it('the crashed job fails, the next one runs on a new worker, attaches and leaves the old worker alone', async () => {
    const e = createEditor(build({ tracks: [mkTrack('V1', 'video')], items: [video('vid', 'V1', 0, 2000, 0, 2000, { metadata: { assetId: 'a1' } })] }));
    const asset = { id: 'a1', durationMs: 2000, media: { video: { fps: 30, displayWidth: 10, displayHeight: 10 } } } as unknown as Asset;
    useMaskEngine(async () => new MaskWorker());
    const uninstall = installMaskJobs({ read: async () => new Blob(['src']), writeMask: async () => undefined });
    try {
      const ctx = { bus: e.bus, asset: () => asset, origin: 'user' as const };
      const one = startRemoval(ctx, 'vid');
      one.done.catch(() => undefined);
      await flush();
      FakeWorker.made[0].onerror!({ message: 'simulated worker crash' });
      await flush();
      expect(useMaskJobs.getState().jobs[0]).toMatchObject({ state: 'failed', code: MASK_CODES.failed, detail: 'simulated worker crash' });
      const two = startRemoval(ctx, 'vid');
      two.done.catch(() => undefined);
      await flush();
      expect(FakeWorker.made).toHaveLength(2);
      expect(FakeWorker.made[0].requests).toHaveLength(1);
      const { id } = FakeWorker.made[1].requests[0];
      FakeWorker.made[1].onmessage!({ data: { id, kind: 'done', value: { raster: { file: new Blob(['x']), frameCount: 1, width: 10, height: 10 }, segments: 1 } } });
      expect(await within(two.done)).toBe('resolved');
      expect(e.doc.items[0].masks).toHaveLength(1);
    } finally { uninstall(); }
  });
});
