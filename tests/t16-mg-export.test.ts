// SPDX-License-Identifier: AGPL-3.0-only
// T16 W9 MG export (graphic.ts, mg/cache.ts, mg/frames.ts graphicCache, pipeline.ts wiring), the parts that need no browser.
// Oracles:
//   "T16 R21 (T08 notes, master plan §1b)" = a frame whose graphic still fails after T08's retry is drawn once more, its sources
//                     one at a time; only MG_RENDER_FAILED is retried, a second failure fails the export, any other error at once
//   "master plan §1b" = the MG frame cache holds <= 64 MB, evicted oldest first, and the export reports its peak
//   "T08 renderAgain" = a capture render asked again once on MG_WATCHDOG (static only on a preview frame)
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ExportError } from '../apps/web/src/export/errors';
import { graphicBitmap, graphicFaults, oneAtATime, withGraphicRetry } from '../apps/web/src/export/graphic';
import { FrameCache, MAX_FRAME_CACHE_BYTES } from '../apps/web/src/mg/cache';
import { MotionGraphicError, renderAgain, renderWithRetry } from '../apps/web/src/mg/errors';

const deferred = <T = void>() => {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
};
const mgFail = (n: string) => new ExportError('MG_RENDER_FAILED', n);

describe('withGraphicRetry (R21)', () => {
  it('R21: success first time = one call with false, no retry', async () => {
    const sources = vi.fn(async (_one: boolean) => 'ok'), onRetry = vi.fn();
    expect(await withGraphicRetry(sources, onRetry)).toBe('ok');
    expect(sources.mock.calls).toEqual([[false]]);
    expect(onRetry).not.toHaveBeenCalled();
  });
  it('R21: MG_RENDER_FAILED then success = one retry, the retry\'s value, second call gets true', async () => {
    const sources = vi.fn(async (one: boolean) => { if (!one) throw mgFail('first'); return 'second'; }), onRetry = vi.fn();
    expect(await withGraphicRetry(sources, onRetry)).toBe('second');
    expect(sources.mock.calls).toEqual([[false], [true]]);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
  it('R21: MG_RENDER_FAILED twice = rejects with the second error after exactly 2 calls', async () => {
    const second = mgFail('second'), sources = vi.fn(async (one: boolean) => { throw one ? second : mgFail('first'); }), onRetry = vi.fn();
    await expect(withGraphicRetry(sources, onRetry)).rejects.toBe(second);
    expect(sources).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
  it('R21: another ExportError code (DECODE_ERROR) is rethrown at once, 1 call, no onRetry', async () => {
    const e = new ExportError('DECODE_ERROR', 'x'), sources = vi.fn(async (_one: boolean) => { throw e; }), onRetry = vi.fn();
    await expect(withGraphicRetry(sources, onRetry)).rejects.toBe(e);
    expect(sources).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });
  it('R21: a plain Error, and a MotionGraphicError with code MG_RENDER_FAILED (not an ExportError), are rethrown at once, 1 call', async () => {
    for (const e of [new Error('boom'), new MotionGraphicError('MG_RENDER_FAILED', 'raw')]) {
      const sources = vi.fn(async (_one: boolean) => { throw e; }), onRetry = vi.fn();
      await expect(withGraphicRetry(sources, onRetry)).rejects.toBe(e);
      expect(sources).toHaveBeenCalledTimes(1);
      expect(onRetry).not.toHaveBeenCalled();
    }
  });
});

describe('oneAtATime (R21)', () => {
  it('R21: results come back in list order, empty list gives []', async () => {
    expect(await oneAtATime([3, 1, 2], async x => x * 10)).toEqual([30, 10, 20]);
    expect(await oneAtATime([], async x => x)).toEqual([]);
  });
  it('R21: at most one call in flight, the next starts only after the previous settles', async () => {
    const gates = [deferred<string>(), deferred<string>(), deferred<string>()], started: number[] = [];
    let inFlight = 0, max = 0;
    const run = oneAtATime([0, 1, 2], async i => {
      started.push(i); max = Math.max(max, ++inFlight);
      try { return await gates[i].promise; } finally { inFlight--; }
    });
    await Promise.resolve();
    expect(started).toEqual([0]);
    gates[0].resolve('a'); await vi.waitFor(() => expect(started).toEqual([0, 1]));
    gates[1].resolve('b'); await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    gates[2].resolve('c');
    expect(await run).toEqual(['a', 'b', 'c']);
    expect(max).toBe(1);
  });
  it('R21: a rejection stops later items and propagates', async () => {
    const seen: number[] = [], e = new Error('stop');
    await expect(oneAtATime([0, 1, 2], async i => { seen.push(i); if (i === 1) throw e; return i; })).rejects.toBe(e);
    expect(seen).toEqual([0, 1]);
  });
});

describe('FrameCache peak (§1b)', () => {
  it('§1b: peakBytes is 0 on a new cache and tracks the most held, not the current', () => {
    const c = new FrameCache<string>(100);
    expect(c.peakBytes).toBe(0);
    c.set('a', 'a', 30); c.set('b', 'b', 40);
    expect(c.peakBytes).toBe(70);
    c.clear();
    expect(c.stats).toEqual({ bytes: 0, entries: 0 });
    expect(c.peakBytes).toBe(70);
  });
  it('§1b: eviction under the cap keeps the peak at the most held at once (never above maxBytes)', () => {
    const c = new FrameCache<string>(100);
    c.set('a', 'a', 60); c.set('b', 'b', 30);
    expect(c.peakBytes).toBe(90);
    c.set('c', 'c', 50); // evicts a (oldest): 30 + 50 = 80
    expect(c.get('a')).toBeUndefined();
    expect(c.stats).toEqual({ bytes: 80, entries: 2 });
    expect(c.peakBytes).toBe(90);
    c.set('d', 'd', 100); // evicts everything
    expect(c.stats).toEqual({ bytes: 100, entries: 1 });
    expect(c.peakBytes).toBe(100);
    expect(c.peakBytes).toBeLessThanOrEqual(c.maxBytes);
  });
  it('§1b: replacing a key and an entry larger than the cap (not stored) do not raise the peak wrongly', () => {
    const c = new FrameCache<string>(100);
    c.set('a', 'a', 80); c.set('a', 'a2', 50);
    expect(c.stats).toEqual({ bytes: 50, entries: 1 });
    expect(c.peakBytes).toBe(80);
    c.set('big', 'x', 101);
    expect(c.get('big')).toBeUndefined();
    expect(c.peakBytes).toBe(80);
  });
  it('§1b: resetPeak sets the peak to what is held now, later sets raise it again', () => {
    const c = new FrameCache<string>(100);
    c.set('a', 'a', 90); c.set('b', 'b', 20); // evicts a: held 20
    expect(c.peakBytes).toBe(90);
    c.resetPeak();
    expect(c.peakBytes).toBe(20);
    c.set('c', 'c', 30);
    expect(c.peakBytes).toBe(50);
    c.clear(); c.resetPeak();
    expect(c.peakBytes).toBe(0);
  });
  it('§1b: stats keeps its {bytes, entries} shape and the 64 MB ceiling is unchanged', () => {
    const c = new FrameCache<string>(); c.set('a', 'a', 5);
    expect(Object.keys(c.stats).sort()).toEqual(['bytes', 'entries']);
    expect(c.stats).toEqual({ bytes: 5, entries: 1 });
    expect(MAX_FRAME_CACHE_BYTES).toBe(64 * 1024 * 1024);
    expect(c.maxBytes).toBe(MAX_FRAME_CACHE_BYTES);
    expect(new FrameCache<string>(MAX_FRAME_CACHE_BYTES * 2).maxBytes).toBe(MAX_FRAME_CACHE_BYTES);
  });
});

describe('graphicFaults.watchdog', () => {
  it('R21 fault hook: with 2, two graphicBitmap calls reject MG_WATCHDOG and the counter ends at 0', async () => {
    graphicFaults.watchdog = 2;
    try {
      for (let i = 0; i < 2; i++) await expect(graphicBitmap('data:image/png;base64,AAAA')).rejects.toMatchObject({ code: 'MG_WATCHDOG', name: 'MotionGraphicError' });
      expect(graphicFaults.watchdog).toBe(0);
    } finally { graphicFaults.watchdog = 0; }
  });
});

describe('capture purpose (T08 renderAgain)', () => {
  it('T08 renderAgain: MG_WATCHDOG on a capture render is asked again once, never on a preview', () => {
    expect(renderAgain('MG_WATCHDOG', 0, 'capture')).toBe(true);
    expect(renderAgain('MG_WATCHDOG', 1, 'capture')).toBe(false);
    expect(renderAgain('MG_WATCHDOG', 0, 'preview')).toBe(false);
  });
  it('T08 renderAgain: renderWithRetry(capture) calls twice on MG_WATCHDOG, then rethrows; preview calls once', async () => {
    const fail = () => { throw new MotionGraphicError('MG_WATCHDOG', 'timeout'); };
    const capture = vi.fn(async () => fail()), preview = vi.fn(async () => fail());
    await expect(renderWithRetry(capture, 'capture')).rejects.toMatchObject({ code: 'MG_WATCHDOG' });
    expect(capture).toHaveBeenCalledTimes(2);
    await expect(renderWithRetry(preview, 'preview')).rejects.toMatchObject({ code: 'MG_WATCHDOG' });
    expect(preview).toHaveBeenCalledTimes(1);
  });
  it('T08 renderAgain: renderWithRetry(capture) recovers when the second attempt succeeds', async () => {
    let n = 0;
    expect(await renderWithRetry(async () => { if (n++ === 0) throw new MotionGraphicError('MG_WATCHDOG', 't'); return 'ok'; }, 'capture')).toBe('ok');
    expect(n).toBe(2);
  });
  it('pipeline source text (no browser): drawSource passes \'capture\' to graphicPicture, and the frame loop wraps sources in withGraphicRetry', () => {
    const src = readFileSync(new URL('../apps/web/src/export/pipeline.ts', import.meta.url), 'utf8');
    expect(src).toContain("graphicPicture(store, d, 'capture', graphicBitmap)");
    expect(src).toContain('withGraphicRetry(');
    expect(src).toContain('oneAtATime(draws, source)');
  });
});
