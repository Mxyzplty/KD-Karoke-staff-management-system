// SPDX-License-Identifier: AGPL-3.0-only
// T16 W12 (shared decoder, per-time streams): apps/web/src/export/decoders.ts against a fake worker that emulates the real
// worker's stream rule (render/decoder.worker.ts frameAt: one stream per request key, reopened when the request is behind the
// stream's frame (unless it is frame 0) or more than 2 s ahead). Oracle: the decoders.ts header (T16 W12): cells of one asset at
// different source times each get their own stream, so none seeks back and forth; the frame a time gets is the export pick at
// that time, whatever the stream; streams count toward the cap of 4. The old single-stream design is computed as a baseline.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportDecoders } from '../apps/web/src/export/decoders';

const FPS = 30, FRAMES = 900, EPS = 0.0001;
/** The export pick at source time `timeS`: the last frame with ts <= timeS + EPS, frame 0 if none. */
const pick = (timeS: number) => {
  let i = Math.floor((timeS + EPS) * FPS);
  while (i + 1 < FRAMES && (i + 1) / FPS <= timeS + EPS) i++;
  while (i > 0 && i / FPS > timeS + EPS) i--;
  return Math.max(0, Math.min(FRAMES - 1, i));
};
/** The worker's stream rule on one stream (cur = current frame index, undefined = no stream): returns the new cur and whether it opened. */
const step = (cur: number | undefined, timeS: number) => {
  const open = cur === undefined || timeS + EPS < cur / FPS && cur !== 0 || timeS - cur / FPS > 2;
  return { open, cur: pick(timeS) };
};

type Req = { id: number; key: string; timeS: number };
class FakeWorker {
  static all: FakeWorker[] = [];
  static opens = 0;
  static log: { worker: number; key: string; timeS: number }[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  streams = new Map<string, number>(); terminated = false; index: number;
  constructor() { this.index = FakeWorker.all.length; FakeWorker.all.push(this); }
  postMessage(r: Req) {
    FakeWorker.log.push({ worker: this.index, key: r.key, timeS: r.timeS });
    const s = step(this.streams.get(r.key), r.timeS);
    if (s.open) FakeWorker.opens++;
    this.streams.set(r.key, s.cur);
    const i = s.cur;
    queueMicrotask(() => { if (!this.terminated) this.onmessage?.({ data: { id: r.id, ok: true, ts: i / FPS, nextTs: i < FRAMES - 1 ? (i + 1) / FPS : null, first: i === 0, width: 2, height: 2, bitmap: { frame: i, close() { /* stub */ } } } }); });
  }
  terminate() { this.terminated = true; }
}
const ref = (key: string) => ({ key, blob: new Blob(['x']), rotation: 0 as const, stackedAlpha: false });
const realWorker = (globalThis as { Worker?: unknown }).Worker;
beforeEach(() => { FakeWorker.all = []; FakeWorker.opens = 0; FakeWorker.log = []; (globalThis as { Worker?: unknown }).Worker = FakeWorker; });
afterEach(() => { (globalThis as { Worker?: unknown }).Worker = realWorker; });

type Cell = { key: string; ms: (n: number) => number };
/** A cell at `trim` ms, speed `speed`: source ms at output frame n (30 fps). */
const cell = (trim: number, speed: number, key = 'a'): Cell => ({ key, ms: n => trim + (n / FPS) * 1000 * speed });
/** The pipeline's loop: per output frame, every cell asks in parallel (cell order fixed), then sweep(). 10 s at 30 fps. */
async function run(cells: Cell[], out = 300) {
  const d = new ExportDecoders();
  const current = new Set(cells.map(c => c.key));
  const got: number[][] = cells.map(() => []), want: number[][] = cells.map(() => []);
  for (let n = 0; n < out; n++) {
    const ms = cells.map(c => c.ms(n));
    const fs = await Promise.all(cells.map((c, k) => d.frame(ref(c.key), ms[k], current)));
    fs.forEach((f, k) => { got[k].push((f.bitmap as unknown as { frame: number }).frame); want[k].push(pick(ms[k] / 1000)); });
    d.sweep();
  }
  const stats = { ...d.stats }; d.closeAll();
  return { got, want, stats, opens: FakeWorker.opens };
}
/** What the old single-stream design gives: every request of the same sequence on one stream key. */
function baseline(log: { timeS: number }[]) {
  let cur: number | undefined, opens = 0;
  for (const r of log) { const s = step(cur, r.timeS); if (s.open) opens++; cur = s.cur; }
  return opens;
}
const SPEEDS = [1, 2, 0.5, 1, 1, 2];
const layout = (n: number) => Array.from({ length: n }, (_, k) => cell(3000 * k, SPEEDS[k]));

describe('T16 W12 reopens of one asset in a layout', () => {
  for (const N of [2, 3, 4]) {
    it(`${N} cells of one asset: one open per stream (${N}), none after, one worker, below the single-stream baseline`, async () => {
      const r = await run(layout(N));
      expect(r.opens).toBe(N);
      expect(r.stats.opened).toBe(1);
      expect(r.stats.maxStreams).toBe(N);
      expect(r.stats.maxStreams).toBeLessThanOrEqual(4);
      const base = baseline(FakeWorker.log);
      expect(r.opens).toBeLessThan(base);
      if (N === 2) expect(base).toBeGreaterThan(500); // ~2 per output frame x 300
    });
  }
});

describe('T16 W12 frames do not depend on the stream', () => {
  const same = (r: Awaited<ReturnType<typeof run>>) => r.got.forEach((g, k) => expect(g).toEqual(r.want[k]));
  it('cells at different trims and speeds (N = 4) get the export pick at their time', async () => { same(await run(layout(4))); });
  it('two cells at the same time share one frame and one stream (maxStreams 1, one open)', async () => {
    const r = await run([cell(1000, 1), cell(1000, 1)]);
    same(r);
    expect(r.stats.maxStreams).toBe(1);
    expect(r.opens).toBe(1);
  });
  it('a cell whose time jumps back once still gets the right frames', async () => {
    const back: Cell = { key: 'a', ms: n => n < 150 ? 8000 + (n / FPS) * 1000 : 8000 + (n / FPS) * 1000 - 6000 };
    const r = await run([cell(0, 1), back]);
    same(r);
    expect(r.stats.maxStreams).toBeLessThanOrEqual(4);
  });
  for (const N of [5, 6]) {
    it(`${N} cells (above the cap of 4): maxStreams <= 4, frames still correct`, async () => {
      const r = await run(layout(N));
      same(r);
      expect(r.stats.maxStreams).toBeLessThanOrEqual(4);
    });
  }
});

describe('T16 W12 the cap with other sources', () => {
  it('3 cells of asset a plus a video b in one frame: streams and workers <= 4, b has a worker, frames correct', async () => {
    const r = await run([...layout(3), cell(2000, 1, 'b')]);
    expect(r.stats.maxStreams).toBeLessThanOrEqual(4);
    expect(r.stats.maxOpen).toBeLessThanOrEqual(4);
    expect(r.stats.opened).toBeGreaterThanOrEqual(2);
    expect(FakeWorker.all.length).toBeGreaterThanOrEqual(2);
    expect(FakeWorker.all.some(w => w.streams.size > 0 && w !== FakeWorker.all[0])).toBe(true);
    r.got.forEach((g, k) => expect(g).toEqual(r.want[k]));
  });
});

describe('T16 W12 a single item', () => {
  it('one cell, forward at 1x: exactly one open, one stream, frames correct', async () => {
    const r = await run([cell(0, 1)]);
    expect(r.opens).toBe(1);
    expect(r.stats.maxStreams).toBe(1);
    expect(r.stats.opened).toBe(1);
    expect(r.got[0]).toEqual(r.want[0]);
  });
});
