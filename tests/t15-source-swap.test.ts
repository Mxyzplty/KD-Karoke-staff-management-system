// SPDX-License-Identifier: AGPL-3.0-only
// T15 L3 (red-first, D115): while a clip plays, its picture can come from another place from one paint to the next, and it must
// never jump back to an older picture. A stacked-alpha clip is drawn from its element through glMergeInto. When that gives
// false (the WebGL2 context was lost), the clip moves to the decoder pool, whose latest frame is from before the handoff.
// Oracle (lane D's rule for T15 L3): the clip keeps the merged picture it had until the pool has a frame for the paint; a
// repeated picture is stale, not notReady, and is not a pool frame.
// The import-row hitch (rulings item 130; last describe): when a fresh import's probe or proxy reaches the editor, the clip's
// source is built again. Oracle (lane D's rule): the old source plays on, in its own size, until the new one has a frame for the
// paint; only for the same asset, and not after a failed rebuild. Its element is an opaque clip's, so no merge is involved.
// No DOM: the real playback.ts, sources.ts, resolver and decoder pool on a fake store and a fake host, as in
// t14-f15c-playing-rotation.test.ts, and the fake clock of t15-skip-diagnostics.test.ts (setTimeout, clearTimeout, performance;
// requestAnimationFrame on setTimeout). Mocked: the sound, glMergeInto (gl.fail: how many of the next calls give false; else it
// marks the canvas with the media time of the element's picture) and mergeStackedAlpha (no merge worker). The worker stub answers with the 30 fps
// frame at the asked time and holds the answers of frames from WorkerStub.holdFrom on.
// The element's picture at the hand-off (H1 to H3) and after it (H4), 23 Dec 2026: a <video> that is not in the page keeps an old picture until somebody
// asks for it; the asker still gets the old one and the refresh comes right after (VideoStub.picture).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import type { Draw } from '../apps/web/src/render/model';
import { dispatch } from '../apps/web/src/editor/commands';
import { setView } from '../apps/web/src/editor/view';
import '../apps/web/src/media/worker-client'; // decoder-pool.ts imports it on its first decode: loaded here, so that decode does not wait for it
import { currentFrame } from '../apps/web/src/mg/video-frame';
import { closeDecoderPool } from '../apps/web/src/render/decoder-pool';
import { attachPlayback, driftLog, livePicture, playbackStats, resetPlaybackStats, START_WAIT_MS } from '../apps/web/src/render/playback';
import { clearSources } from '../apps/web/src/render/sources';
import { sourceTime } from '../apps/web/src/timeline/properties';
import { mkDoc, mkTrack } from './t13-support';

/** ages: per merge, how old the element's picture was (ms). */
const gl = vi.hoisted(() => ({ fail: 0, ages: [] as number[] }));
vi.mock('../apps/web/src/render/gl-merge', () => ({
  glMergeInto: (el: { currentTime: number; picture(): number }, width: number, height: number, out: { width: number; height: number; merged?: number }) => {
    if (gl.fail > 0) { gl.fail--; return false; } // as the real one: `out` is not touched
    out.width = width >> 1; out.height = height; out.merged = el.picture(); gl.ages.push((el.currentTime - out.merged) * 1000);
    return true;
  },
}));
vi.mock('../apps/web/src/render/merge-pool', async original => ({
  ...await original<typeof import('../apps/web/src/render/merge-pool')>(),
  mergeStackedAlpha: async (data: ArrayBuffer, width: number, height: number) => ({ bitmap: bitmapOf(new Float64Array(data)[0], width >> 1, height), width: width >> 1, height }),
}));
vi.mock('../apps/web/src/audio/source', () => ({ storeAudioSource: vi.fn(), clearAudioSources: () => {} }));
vi.mock('../apps/web/src/audio/preview', () => ({
  PreviewAudio: class { primed = true; prime() { return Promise.resolve(); } begin() { return 0; } scheduled() { return false; } audible() { return false; } at() { return null; } follow() {} pump() {} stop() {} },
}));

const FPS = 30;
/** A decoded frame's bitmap, with its frame number and, for an opaque clip, its source key and rotation; close() sets the size
 *  to 0 as ImageBitmap's does. */
function bitmapOf(frame: number, width: number, height: number, of: { source?: string; rotation?: number } = {}) {
  const b = { frame, width, height, ...of, close() { b.width = 0; b.height = 0; } };
  return b;
}
type Sent = { id: number; timeS: number; key: string; rotation: number; raw: boolean };
/** The decoder worker: a 640x180 picture (packed when asked for raw), 30 frames per second. holdSource: hold only this key. */
class WorkerStub {
  static holdFrom = Infinity;
  static holdSource: string | null = null;
  static held: { frame: number; answer: () => void }[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: unknown;
  postMessage(r: Sent) {
    const frame = Math.floor(r.timeS * FPS + 1e-6), [width, height] = r.rotation === 90 ? [180, 640] : [640, 180];
    const picture = r.raw ? { data: new Float64Array([frame]).buffer } : { bitmap: bitmapOf(frame, width, height, { source: r.key, rotation: r.rotation }) };
    const answer = () => this.onmessage?.({ data: { id: r.id, ok: true, ts: frame / FPS, nextTs: (frame + 1) / FPS, first: frame === 0, width, height, ...picture } });
    if (frame >= WorkerStub.holdFrom && (WorkerStub.holdSource ?? r.key) === r.key) WorkerStub.held.push({ frame, answer }); else queueMicrotask(answer);
  }
  terminate() {}
  /** Answers the held requests of one frame, or of all frames and holds no more. */
  static release(frame?: number) {
    const go = WorkerStub.held.filter(h => frame === undefined || h.frame === frame);
    WorkerStub.held = WorkerStub.held.filter(h => !go.includes(h));
    if (frame === undefined) WorkerStub.holdFrom = Infinity;
    for (const h of go) h.answer();
  }
}
/** A <video> element that plays exactly with performance.now(). Its picture gets old while nobody asks for it (Chromium's own refresh
 *  every 250 ms is left out). hasPicture false: a source it plays without a picture. */
class VideoStub {
  static hasPicture = true;
  muted = false; playsInline = false; preload = ''; src = ''; paused = true; ended = false; seeking = false; error = null;
  readyState = 4; videoWidth = VideoStub.hasPicture ? 640 : 0; videoHeight = 180;
  private base = 0; private since = 0; private rate = 1; private shown = 0;
  get currentTime() { return this.paused ? this.base : this.base + (performance.now() - this.since) / 1000 * this.rate; }
  set currentTime(s: number) { this.base = s; this.since = performance.now(); this.shown = s; }
  /** Asks for the picture: gives the media time of the one it has, and refreshes it right after (not for this asker). */
  picture() { const had = this.shown; queueMicrotask(() => { this.shown = this.currentTime; }); return had; }
  get playbackRate() { return this.rate; }
  set playbackRate(r: number) { this.base = this.currentTime; this.since = performance.now(); this.rate = r; }
  play() { this.since = performance.now(); this.paused = false; return Promise.resolve(); }
  pause() { this.base = this.currentTime; this.paused = true; }
  addEventListener() {} removeAttribute() {} load() {}
}
class CanvasStub { merged?: number; constructor(public width: number, public height: number) {} }

const clip = (id: string, trackId: string): RecordData => ({ id, type: 'video', trackId, display: { from: 0, to: 10_000 }, trim: { from: 0 }, playbackRate: 1, properties: {}, details: { name: id }, metadata: { assetId: 'a1' },
  effects: [{ id: 'e1', effectId: 'stacked-alpha', enabled: true, order: 0, parameters: {} }] });
const asset = { id: 'a1', type: 'video', name: 'packed.mp4', mimeType: 'video/mp4', media: { video: { displayWidth: 640, displayHeight: 180, rotation: 0 } } } as unknown as Asset;
const store = { row: async () => structuredClone(asset), media: { read: async () => new Blob(['original bytes'], { type: 'video/mp4' }), readProxy: vi.fn() } } as unknown as ProjectStore;

/** What one draw showed at its paint: an element picture (merged, or an opaque clip's element) or a pool frame, with its media
 *  time (s), its drawn size and, for an opaque clip, its source; null for no picture or a closed bitmap (which draws nothing). */
type Shot = { from: 'element' | 'pool'; t: number; width: number; height: number; source?: string; rotation?: number } | null;
function shot(s: unknown): Shot {
  const p = s as { image: { width?: number; merged?: number; frame?: number; currentTime?: number; src?: string; source?: string; rotation?: number }; width: number; height: number } | null;
  if (!p || p.image.width === 0) return null;
  const { image, width, height } = p;
  return image.frame === undefined ? { from: 'element', t: (image.merged ?? image.currentTime)!, width, height, source: image.src } : { from: 'pool', t: image.frame / FPS, width, height, source: image.source, rotation: image.rotation };
}
/** at: performance.now() of the paint. */
type Paint = { n: number; at: number; shots: Shot[] };
/** Plays the clips from 0 in the fake clock; paints: every paint so far, one shot per clip (null before the clip starts). pair: the
 *  timeline ms of a transition, in which every clip is drawn, past its own range too, with a tag as model.ts framePlan gives it. */
function playing(clips: RecordData[], from: { store: ProjectStore; asset: (id: string) => Asset | undefined; pair?: [number, number] } = { store, asset: () => asset }) {
  const doc = mkDoc(clips.map(c => mkTrack(c.trackId, { kind: 'video' })), clips), paints: Paint[] = [];
  const detach = attachPlayback({ ...from, doc: () => doc, paint: ms => {
    paints.push({ n: Math.round(ms * FPS / 1000), at: performance.now(), shots: doc.items.map(item => {
      const local = ms - item.display.from, tag = !!from.pair && ms >= from.pair[0] && ms < from.pair[1];
      return local < 0 && !tag ? null : shot(livePicture({ kind: 'video', item, local, sourceMs: sourceTime(item, local), stackedAlpha: !!item.effects, ...tag && { transition: { id: 't1' } } } as unknown as Draw));
    }) });
  } });
  dispatch({ type: 'togglePlayback' });
  /** Runs `ms` of the clock and returns the paints made in it. */
  const run = async (ms: number) => { const n = paints.length; await vi.advanceTimersByTimeAsync(ms); return paints.slice(n); };
  return { detach, run, doc };
}
const times = (paints: Paint[], clipIndex = 0) => paints.map(p => p.shots[clipIndex]?.t ?? NaN);
const ascending = (list: number[]) => list.every((t, i) => !Number.isNaN(t) && (i === 0 || t >= list[i - 1]));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('Worker', WorkerStub); vi.stubGlobal('OffscreenCanvas', CanvasStub);
  vi.stubGlobal('document', { createElement: () => new VideoStub() });
  vi.stubGlobal('AudioContext', class { state = 'running'; currentTime = 0; onstatechange = null; resume() { return Promise.resolve(); } close() { return Promise.resolve(); } });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 5));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  gl.fail = 0; gl.ages = []; WorkerStub.holdFrom = Infinity; WorkerStub.holdSource = null; WorkerStub.held = []; VideoStub.hasPicture = true;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(b => (b as Blob).type); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  setView({ playheadMs: 0 }); resetPlaybackStats();
});
afterEach(() => { clearSources(); closeDecoderPool(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('T15 L3: a stacked-alpha clip whose WebGL2 merge is lost while playing never shows an older picture', () => {
  it('keeps the last merged picture until the pool answers, then shows the pool frame of the paint', async () => {
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      const last = (await run(1000)).at(-1)!.shots[0]!;
      expect(playbackStats.handoffs, 'before the loss: the clip moved to its element').toBe(1);
      expect(last, 'before the loss: a merged element picture at half the packed width').toMatchObject({ from: 'element', width: 320, height: 180 });
      const before = { ...playbackStats };
      WorkerStub.holdFrom = 0; gl.fail = 1;
      const kept = await run(200);
      expect(kept.length, 'paints without a pool answer').toBeGreaterThan(3);
      for (const p of kept) expect(p.shots[0], `paint ${p.n}, no pool answer yet: the last merged picture`).toEqual(last);
      expect(playbackStats.notReady - before.notReady, 'a kept picture is not notReady').toBe(0);
      expect(playbackStats.stale - before.stale, 'a repeated picture is stale').toBe(kept.length);
      expect(playbackStats.poolDrawnFrames - before.poolDrawnFrames, 'a kept picture is not a pool frame').toBe(0);
      expect(driftLog.at(-1)?.path, 'its drift entry names the element').toBe('element');
      WorkerStub.release();
      const after = await run(200), end = after.at(-1)!;
      expect(ascending([last.t, ...times(after)]), `no step back: ${times(after)}`).toBe(true);
      expect(end.shots[0], 'the pool frame of the paint').toEqual({ from: 'pool', t: end.n / FPS, width: 320, height: 180 });
    } finally { detach(); }
  });

  it('a pool answer asked for before the handoff that arrives after the loss does not replace the kept picture', async () => {
    WorkerStub.holdFrom = 4; // the pool falls behind at frame 4, so the clip moves to its element with frame 4 still asked for
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      const last = (await run(2000)).at(-1)!.shots[0]!; // the start waits START_WAIT_MS (1000) for the held frames
      expect(playbackStats.behindHandoffs, 'before the loss: the clip moved early, the pool was behind').toBe(1);
      expect(last.from, 'before the loss: a merged element picture').toBe('element');
      gl.fail = 1;
      const kept = await run(100);
      expect(kept.length).toBeGreaterThan(1);
      for (const p of kept) expect(p.shots[0], `paint ${p.n}, no pool answer yet: the last merged picture`).toEqual(last);
      expect(WorkerStub.held.some(h => h.frame === 4), 'frame 4 was asked for and is not answered').toBe(true);
      WorkerStub.release(4);
      const late = await run(100);
      expect(late.length).toBeGreaterThan(1);
      for (const p of late) expect(p.shots[0], `paint ${p.n}, only the old answer: still the last merged picture`).toEqual(last);
      WorkerStub.release();
      const end = (await run(200)).at(-1)!;
      expect(end.shots[0], 'the pool frame of the paint').toMatchObject({ from: 'pool', t: end.n / FPS });
    } finally { detach(); }
  });

  it('two clips of one source: the loss met by the first one makes neither step back', async () => {
    const { detach, run } = playing([clip('vid', 'v1'), clip('vid2', 'v2')]);
    try {
      const last = (await run(1000)).at(-1)!.shots;
      expect(last.map(s => s?.from), 'before the loss: two merged element pictures').toEqual(['element', 'element']);
      WorkerStub.holdFrom = 0; gl.fail = 1; // the second clip's own merge would work again, but the source leaves its elements
      const kept = await run(200);
      expect(kept.length).toBeGreaterThan(3);
      WorkerStub.release();
      const after = await run(200), end = after.at(-1)!;
      for (const i of [0, 1]) {
        expect(kept.map(p => p.shots[i]?.from), `clip ${i + 1}, no pool answer yet: merged pictures only`).toEqual(kept.map(() => 'element'));
        const t = [last[i]!.t, ...times([...kept, ...after], i)];
        expect(ascending(t), `clip ${i + 1}, no step back: ${t}`).toBe(true);
        expect(end.shots[i], `clip ${i + 1}: the pool frame of the paint`).toMatchObject({ from: 'pool', t: end.n / FPS });
      }
    } finally { detach(); }
  });

  // Guard (green before the fix): nothing was merged yet, so the pool's own frames go on.
  it('guard: the first merge after the handoff fails: the pool frames go on, with no blank paint and no step back', async () => {
    gl.fail = 1;
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      const paints = await run(1000);
      expect(playbackStats.handoffs, 'the clip left the pool phase').toBe(1);
      expect(gl.fail, 'the first merge failed').toBe(0);
      expect(paints.map(p => p.shots[0]?.from), 'pool frames only').toEqual(paints.map(() => 'pool'));
      expect(ascending(times(paints)), `no step back: ${times(paints)}`).toBe(true);
    } finally { detach(); }
  });
});

/** WebCodecs' VideoFrame of a <video>: an ask for its picture, logged with the state it was made in. */
class FrameStub {
  static asked: FrameStub[] = [];
  readonly timestamp: number; readonly duration = null; readonly paused: boolean; readonly handoffs = playbackStats.handoffs; closed = false;
  constructor(el: VideoStub) { this.timestamp = el.picture() * 1e6; this.paused = el.paused; FrameStub.asked.push(this); }
  close() { this.closed = true; }
}

describe('T15 hand-off: the first element picture is fresh', () => {
  beforeEach(() => { FrameStub.asked = []; vi.stubGlobal('VideoFrame', FrameStub); });
  /** The first element picture was refreshed at the paint before it or later. */
  const fresh = (paints: Paint[]) => {
    const i = paints.findIndex(p => p.shots[0]?.from === 'element');
    expect(i, 'pool paints, then an element paint').toBeGreaterThan(0);
    expect(gl.ages[0], `the first element picture (paint ${paints[i].n}) is at most one paint old (ms)`).toBeLessThanOrEqual(paints[i].at - paints[i - 1].at + 0.01);
    expect(FrameStub.asked.filter(f => f.handoffs === 0).length, 'the element was asked for its picture in the pool phase').toBeGreaterThan(0);
  };

  it('H1 a normal hand-off: the first element picture is at most one paint old', async () => {
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      const paints = await run(1000);
      expect([playbackStats.handoffs, playbackStats.behindHandoffs], 'one normal hand-off').toEqual([1, 0]);
      fresh(paints);
    } finally { detach(); }
  });

  it('H2 the early hand-off (the pool is behind): the first element picture is at most one paint old', async () => {
    WorkerStub.holdFrom = 4;
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      const paints = await run(2000); // the start waits START_WAIT_MS (1000) for the held frames
      expect([playbackStats.handoffs, playbackStats.behindHandoffs], 'one early hand-off').toEqual([1, 1]);
      fresh(paints);
    } finally { detach(); }
  });

  // Guard. So that it is not green only because nothing was asked: its first lines show that the log sees an ask, and H1 and H2 go red
  // when playback asks for nothing in the pool phase. After the hand-off playback may ask: H4 needs it.
  it('H3 guard: nobody asks before play or while paused, and every asked VideoFrame is closed', async () => {
    currentFrame(new VideoStub() as unknown as HTMLVideoElement);
    expect(FrameStub.asked.map(f => [f.paused, f.closed]), 'the log sees an ask of a paused element, closed').toEqual([[true, true]]);
    FrameStub.asked = [];
    WorkerStub.holdFrom = 4;
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      expect((await run(500)).length, 'the start waits for the held frames').toBe(0);
      expect(FrameStub.asked.length, 'asks before play').toBe(0);
      WorkerStub.release();
      const paints = await run(1000);
      expect([playbackStats.handoffs, playbackStats.behindHandoffs], 'one normal hand-off').toEqual([1, 0]);
      expect(paints.at(-1)!.shots[0]?.from, 'the element draws').toBe('element');
      expect(FrameStub.asked.filter(f => f.paused).length, 'asks of an element that does not play').toBe(0);
      const before = FrameStub.asked.length;
      dispatch({ type: 'togglePlayback' });
      expect((await run(500)).length, 'paused: no paint').toBe(0);
      expect(FrameStub.asked.length, 'asks while paused').toBe(before);
      expect(FrameStub.asked.filter(f => !f.closed).length, 'asked VideoFrames left open').toBe(0);
    } finally { detach(); }
  });

  // One animation frame is 5 ms here. The stub's element follows the clock exactly, so playback never uses the catch-up rate and media
  // time runs as the clock does. When only the paint asks, each picture is one paint old (about 33 ms).
  it('H4 after a normal hand-off every element picture is at most one animation frame old', async () => {
    const { detach, run } = playing([clip('vid', 'v1')]);
    try {
      await run(1300); // the hand-off comes after about 250 ms
      expect([playbackStats.handoffs, playbackStats.behindHandoffs], 'one normal hand-off').toEqual([1, 0]);
      expect(gl.ages.length, 'element pictures').toBeGreaterThanOrEqual(20);
      expect(Math.max(...gl.ages), `the oldest element picture (ms), of ${gl.ages.map(a => a.toFixed(1)).join(' ')}`).toBeLessThanOrEqual(5.01);
    } finally { detach(); }
  });
});

/** The asset row before the probe, after it (the display size is not the 640x180 of the stubs' pictures, so a drawn size tells
 *  which source's fit it has), and with a proxy. */
const pending = (): Asset => ({ id: 'a1', type: 'video', name: 'fresh.mp4', mimeType: 'video/mp4' } as Asset);
const probed = (video: object = {}): Asset => ({ ...pending(), media: { video: { displayWidth: 1280, displayHeight: 360, rotation: 0, ...video } } } as unknown as Asset);
const withProxy = (): Asset => ({ ...probed(), proxy: { container: 'webm', width: 640, height: 180 } } as unknown as Asset);
const ORIGINAL = 'a1:original', PROXY = 'a1:proxy';
/** An opaque clip of asset a1 on a store whose rows the test replaces (the host has the same ones). `opts.delay`: ms until a file
 *  read answers, so a rebuild takes more than one paint; `opts.fail`: reads reject. A file's type names its source, and so does
 *  the src of its element. `over`: other fields of the clip; `more`: other clips; `pair`: see playing. */
function importing(row: Asset, over: Partial<RecordData> = {}, more: RecordData[] = [], pair?: [number, number]) {
  const rows: Record<string, Asset> = { a1: row, a2: { ...probed(), id: 'a2' } }, opts = { delay: 0, fail: false };
  const read = (kind: string) => async (id: string) => {
    if (opts.delay) await new Promise(r => setTimeout(r, opts.delay));
    if (opts.fail) throw new Error('The file could not be read.');
    return new Blob(['bytes'], { type: `${id}:${kind}` });
  };
  const files = { row: async (_table: string, id: string) => structuredClone(rows[id]), media: { read: read('original'), readProxy: read('proxy') } } as unknown as ProjectStore;
  const { effects: _, ...item } = { ...clip('vid', 'v1'), ...over };
  return { rows, opts, item, ...playing([item, ...more], { store: files, asset: id => rows[id], pair }) };
}
const only = (paints: Paint[]) => paints.map(p => p.shots[0]);
/** Every paint has a picture of `source`, drawn 640x180: the old source with its own size, not the new one's. */
function expectOld(paints: Paint[], source: string) {
  expect(paints.length, 'paints while the new source has no picture').toBeGreaterThan(1);
  for (const p of paints) {
    expect(p.shots[0], `paint ${p.n}: the old source, in its own size`).toMatchObject({ source, width: 640, height: 180 });
    expect(Math.abs(p.shots[0]!.t - p.n / FPS), `paint ${p.n}: it plays on`).toBeLessThanOrEqual(1 / FPS);
  }
}

// Red before the fix unless a row says guard: the first paint after the publish has no picture.
describe('T15 import-row hitch: a clip whose source is built again while playing keeps its picture until the new source has one', () => {
  it.each([['no rotation', {}], ['rotation 90', { rotation: 90 }]] as const)('the probe arrives (same key, %s) with the clip on its element: the same element plays on, then has the new size', async (_name, video) => {
    const { rows, opts, detach, run } = importing(pending());
    try {
      const last = only(await run(1000)).at(-1)!;
      expect(last, 'before the probe').toMatchObject({ from: 'element', source: ORIGINAL, width: 640, height: 180 });
      const before = { ...playbackStats };
      opts.delay = 100; rows.a1 = probed(video);
      expectOld(await run(80), ORIGINAL);
      const after = await run(300);
      expect(only(after).map(s => s?.from), 'the element draws every paint').toEqual(after.map(() => 'element'));
      expect(only(after).at(-1), 'the new source: the probed size').toMatchObject({ source: ORIGINAL, width: 1280, height: 360 });
      expect(ascending([last.t, ...times(after)]), `no step back: ${times(after)}`).toBe(true);
      expect([playbackStats.notReady - before.notReady, playbackStats.stale - before.stale], 'a running old element is drawn: no notReady, no stale').toEqual([0, 0]);
      expect([playbackStats.elements - before.elements, playbackStats.handoffs - before.handoffs], 'no new element, no new handoff').toEqual([0, 0]);
    } finally { detach(); }
  });

  it('the probe finds HDR (same key) with the clip on its element: the element plays on until the pool has a frame, then the pool draws', async () => {
    const { rows, opts, detach, run } = importing(pending());
    try {
      const last = only(await run(1000)).at(-1)!;
      expect(last, 'before the probe').toMatchObject({ from: 'element', source: ORIGINAL });
      const notReady = playbackStats.notReady;
      WorkerStub.holdFrom = 0; opts.delay = 50; rows.a1 = probed({ hdr: true });
      const kept = await run(200);
      expectOld(kept, ORIGINAL);
      WorkerStub.release();
      const after = await run(200), end = after.at(-1)!;
      expect(end.shots[0], 'the HDR source: the pool frame of the paint').toMatchObject({ from: 'pool', t: end.n / FPS, width: 1280, height: 360 });
      expect(ascending([last.t, ...times([...kept, ...after])]), `no step back: ${times([...kept, ...after])}`).toBe(true);
      expect(playbackStats.notReady - notReady, 'never without a picture').toBe(0);
    } finally { detach(); }
  });

  // 1000: the clip is on its element; 150: it is still drawn from the pool (HANDOFF_SETTLE_MS), so the old picture is a bitmap.
  it.each([['element', 1000], ['pool', 150]] as const)('the probe and the proxy arrive together (new key) with the clip on its %s: the old source plays on until the proxy has a frame', async (from, ms) => {
    const { rows, opts, detach, run } = importing(pending());
    try {
      const last = only(await run(ms)).at(-1)!;
      expect(last, 'before the row').toMatchObject({ from, source: ORIGINAL, width: 640, height: 180 });
      const before = { ...playbackStats };
      WorkerStub.holdFrom = 0; WorkerStub.holdSource = PROXY; opts.delay = 50; rows.a1 = withProxy();
      const kept = await run(200);
      expect(kept[0].shots[0]?.from, 'the first paint: from the same place').toBe(from);
      expectOld(kept, ORIGINAL);
      WorkerStub.release();
      const after = await run(600), first = after.find(p => p.shots[0]?.source === PROXY);
      expect(first?.shots[0], 'the proxy starts with the pool frame of the paint').toMatchObject({ from: 'pool', t: first!.n / FPS, width: 1280, height: 360 });
      expect(only(after).at(-1), 'then its element takes over').toMatchObject({ from: 'element', source: PROXY, width: 1280, height: 360 });
      expect(ascending([last.t, ...times([...kept, ...after])]), `no step back: ${times([...kept, ...after])}`).toBe(true);
      expect([playbackStats.notReady - before.notReady, playbackStats.stale - before.stale], 'no notReady, no stale').toEqual([0, 0]);
    } finally { detach(); }
  });

  it('the rebuild rejects: the old source ends there, and a later rebuild shows no older picture', async () => {
    const { rows, opts, detach, run } = importing(pending());
    try {
      const last = only(await run(1000)).at(-1)!;
      expect(last, 'before the probe').toMatchObject({ from: 'element', source: ORIGINAL });
      opts.delay = 100; opts.fail = true; rows.a1 = probed();
      expectOld(await run(80), ORIGINAL);
      const failed = only(await run(200));
      expect(failed.at(-1), 'after the rejection: no picture').toBeNull();
      opts.fail = false; opts.delay = 0;
      const back = only(await run(400)).filter(s => s !== null);
      expect(back.at(-1), 'the next rebuild: the new source').toMatchObject({ source: ORIGINAL, width: 1280, height: 360 });
      expect(ascending([last.t, ...back.map(s => s.t)]), `no step back: ${back.map(s => s.t)}`).toBe(true);
    } finally { detach(); }
  });

  // Red before the fix: once a2 is built, its paints show the pool frame of a1 from before the handoff.
  it('the clip gets another asset: no picture of the old asset is shown', async () => {
    const { doc, item, opts, detach, run } = importing(probed());
    try {
      expect(only(await run(1000)).at(-1), 'before the change').toMatchObject({ from: 'element', source: ORIGINAL });
      WorkerStub.holdFrom = 0; opts.delay = 50; doc.items = [{ ...item, metadata: { assetId: 'a2' } }];
      const waiting = only(await run(200));
      expect(waiting, 'a2 has no picture yet: nothing is drawn').toEqual(waiting.map(() => null));
      WorkerStub.release();
      expect(only(await run(100)).at(-1), 'the other asset').toMatchObject({ source: 'a2:original' });
    } finally { detach(); }
  });

  // The one exception (lane D, 23 Dec 2026), as before the fix: the old pool frame is sideways. t14-f15c-playing-rotation.test.ts
  // asserts the same. Before the fix this row is red only on the paints while the source is built.
  it('the probe finds rotation 90 (same key) with the clip on the pool: no picture from the new source on until its first rotated frame', async () => {
    VideoStub.hasPicture = false; // a source no element shows: the clip stays on the pool
    const { rows, opts, detach, run } = importing(pending());
    try {
      expect(only(await run(500)).at(-1), 'before the probe').toMatchObject({ from: 'pool', source: ORIGINAL, rotation: 0 });
      WorkerStub.holdFrom = 0; opts.delay = 80; rows.a1 = probed({ displayWidth: 360, displayHeight: 1280, rotation: 90 });
      expectOld(await run(75), ORIGINAL);
      await run(40); // the new source is ready in here
      const waiting = only(await run(100));
      expect(waiting, 'no rotated frame yet: nothing is drawn').toEqual(waiting.map(() => null));
      WorkerStub.release();
      const after = await run(200), end = after.at(-1)!;
      expect(only(after).filter(s => s?.rotation === 0), 'no sideways frame').toEqual([]);
      expect(end.shots[0], 'the rotated pool frame of the paint').toMatchObject({ from: 'pool', rotation: 90, t: end.n / FPS, width: 360, height: 1280 });
    } finally { detach(); }
  });

  // Review F1: the pool answers each frame of the new source 5 frames after its paint, so it never has the paint's own frame.
  // An element that shows no picture leaves the clip on the pool; one that does takes it over at once (poolBehind).
  it.each([
    ['new key, on the pool', withProxy, PROXY, 'pool'],
    ['HDR found on the element, same key', () => probed({ hdr: true }), ORIGINAL, 'pool'],
    ['new key, its element ready', withProxy, PROXY, 'element'],
  ] as const)('a pool slower than real time (%s): the old source plays on for START_WAIT_MS, then the new one takes over for good', async (_name, row, source, from) => {
    const { rows, detach, run } = importing(pending());
    try {
      expect(only(await run(1000)).at(-1), 'before the row').toMatchObject({ from: 'element', source: ORIGINAL });
      const behind = playbackStats.behindHandoffs;
      VideoStub.hasPicture = from === 'element'; // of the elements made from here on: the new source's
      WorkerStub.holdFrom = 0; WorkerStub.holdSource = source; rows.a1 = row();
      const kept: Paint[] = [];
      let newest = NaN; // the newest frame the pool answered
      for (let ms = 0; ms < START_WAIT_MS - 50; ms += 50) {
        kept.push(...await run(50)); newest = kept.at(-1)!.n - 5;
        for (const { frame } of [...WorkerStub.held]) if (frame <= newest) WorkerStub.release(frame);
      }
      expectOld(kept, ORIGINAL);
      const taken = only(await run(150)).at(-1)!;
      expect(taken, 'after START_WAIT_MS: the new source').toMatchObject({ from, source, width: 1280, height: 360 });
      if (from === 'pool') expect(taken.t, 'its newest frame').toBe(newest / FPS);
      expect(playbackStats.behindHandoffs - behind, 'handed to its element because the pool is behind').toBe(from === 'element' ? 1 : 0);
      for (const s of only(await run(200))) expect(s, 'never the old source again').toMatchObject({ from, source, width: 1280, height: 360 });
      WorkerStub.release();
      const end = (await run(200)).at(-1)!;
      expect(end.shots[0], 'the pool has caught up').toMatchObject({ from, source, width: 1280, height: 360 });
      expect(Math.abs(end.shots[0]!.t - end.n / FPS), 'the frame of the paint').toBeLessThanOrEqual(1 / FPS);
    } finally { detach(); }
  });

  // Review F2: the clip starts at 1 s with its in-point at source frame 30, and no element shows the source. The proxy has every
  // frame before the in-point and none from it on; the old source has them from the preroll.
  it('the proxy arrives in the preroll: the clip does not start with a frame from before its in-point', async () => {
    VideoStub.hasPicture = false;
    const { rows, detach, run } = importing(pending(), { display: { from: 1000, to: 10_000 }, trim: { from: 1000 } });
    try {
      await run(500);
      WorkerStub.holdFrom = 30; WorkerStub.holdSource = PROXY; rows.a1 = withProxy();
      const started = (await run(700)).filter(p => p.n >= 30);
      expect(started.length, 'paints of the clip while the proxy has not its first frame').toBeGreaterThan(3);
      expectOld(started, ORIGINAL);
      WorkerStub.release();
      const after = await run(200), end = after.at(-1)!;
      expect(end.shots[0], 'the pool frame of the paint').toMatchObject({ from: 'pool', source: PROXY, t: end.n / FPS });
      const drawn = times([...started, ...after]);
      expect(drawn.filter(t => !(t >= 1)), 'no blank paint, and no frame from before the in-point (1 s) from either source').toEqual([]);
    } finally { detach(); }
  });

  // The clip ends at 1 s and is drawn until 4 s; the other clip (another asset) only makes the project long enough.
  it('the proxy arrives in the tail of a transition: the old source is drawn until the proxy has the frame', async () => {
    const { effects: _, ...next }: RecordData = { ...clip('next', 'v2'), display: { from: 1000, to: 10_000 }, metadata: { assetId: 'a2' } };
    const { rows, opts, detach, run } = importing(pending(), { display: { from: 0, to: 1000 } }, [next], [500, 4000]);
    try {
      const last = (await run(1500)).at(-1)!;
      expect(last.shots[0], 'before the proxy: the pool frame of the paint, after the end of the clip').toMatchObject({ from: 'pool', source: ORIGINAL, t: last.n / FPS });
      opts.delay = 50; rows.a1 = withProxy();
      const after = await run(1400), swap = after.findIndex(p => p.shots[0]?.source === PROXY);
      expect(after.filter(p => !p.shots[0]).map(p => p.n), 'paints without a picture').toEqual([]);
      expect(swap, 'paints until the proxy is drawn: the pool answers at once').toBeLessThan(10);
      expectOld(after.slice(0, swap), ORIGINAL);
      for (const p of after.slice(swap)) expect(p.shots[0], `paint ${p.n}: the proxy's frame of the paint`).toMatchObject({ from: 'pool', source: PROXY, t: p.n / FPS, width: 1280, height: 360 });
    } finally { detach(); }
  });

  // The clip starts at 1 s with its in-point at source frame 30 and is drawn from 0.5 s (frame 15) on. The proxy arrives right after a
  // paint and has that paint's frame but not the next one's, so it takes over between the two.
  it('the proxy arrives in the lead-in of a transition: no paint is without a picture', async () => {
    const { rows, detach, run } = importing(pending(), { display: { from: 1000, to: 10_000 }, trim: { from: 1000 } }, [], [500, 1500]);
    try {
      await run(650);
      let last: Paint | undefined;
      while (!last) last = (await run(5)).at(-1);
      expect(last.shots[0], 'before the proxy: the pool frame of the paint, before the start of the clip').toMatchObject({ from: 'pool', source: ORIGINAL, t: last.n / FPS });
      WorkerStub.holdFrom = last.n + 1; WorkerStub.holdSource = PROXY; rows.a1 = withProxy();
      const after = await run(200);
      expect(after.filter(p => !p.shots[0]).map(p => p.n), 'paints without a picture').toEqual([]);
      expect(after[0].shots[0], 'the proxy took over with the frame it has').toMatchObject({ from: 'pool', source: PROXY, t: last.n / FPS });
      WorkerStub.release();
      const end = (await run(60)).at(-1)!;
      expect(end.n, 'still before the start of the clip').toBeLessThan(30);
      expect(end.shots[0], 'the pool frame of the paint').toMatchObject({ from: 'pool', source: PROXY, t: end.n / FPS });
    } finally { detach(); }
  });

  // S4: the start wait is for a first picture of the source the clip will have. The frames of the old source are there at once, so a
  // kept old source would end the wait.
  it('S4 the probe arrives during the start wait: the start waits for the new source', async () => {
    WorkerStub.holdFrom = 0;
    const { rows, opts, detach, run } = importing(pending());
    try {
      expect((await run(100)).length, 'the start waits for the held frames').toBe(0);
      expect(WorkerStub.held.length, 'the old source was asked for its frames').toBeGreaterThan(0);
      opts.delay = 300; rows.a1 = probed(); WorkerStub.release();
      expect((await run(200)).length, 'the new source is not built yet: no paint').toBe(0);
      const first = (await run(300))[0];
      expect(first, 'the first paint: frame 0 of the new source').toMatchObject({ n: 0, shots: [{ from: 'pool', source: ORIGINAL, t: 0, width: 1280, height: 360 }] });
    } finally { detach(); }
  });

  // The second clip overlaps the first and mounts at 1500 ms (PREROLL_MS before its start), so its element is made at the start and is
  // parked until then. load() is called on an element only when it is dropped.
  it('the probe arrives while an element is parked for a later clip of the source: it is not dropped, and the later clip gets it', async () => {
    const { effects: _, ...later }: RecordData = { ...clip('later', 'v2'), display: { from: 3000, to: 10_000 } };
    const { rows, opts, detach, run } = importing(pending(), {}, [later]);
    try {
      expect(only(await run(1000)).at(-1), 'before the probe').toMatchObject({ from: 'element', source: ORIGINAL });
      expect(playbackStats.elements, 'one element plays, one is parked').toBe(2);
      const dropped = vi.spyOn(VideoStub.prototype, 'load');
      opts.delay = 100; rows.a1 = probed();
      expectOld(await run(80), ORIGINAL); // paints while the source is built: each one ends with fillPool
      expect(dropped.mock.calls.length, 'elements dropped while the source is built').toBe(0);
      const shown = (await run(2520)).at(-1)!; // the later clip mounts at 1500 ms, starts at 3000 ms and is handed to its element 250 ms later
      expect(shown.shots[1], 'the later clip: its element draws it').toMatchObject({ from: 'element', source: ORIGINAL, width: 1280, height: 360 });
      expect(Math.abs(shown.shots[1]!.t - (shown.n / FPS - 3)), 'the later clip: the frame of the paint').toBeLessThanOrEqual(1 / FPS);
      expect([playbackStats.elements, dropped.mock.calls.length], 'elements made since the start, and dropped').toEqual([2, 0]);
    } finally { detach(); }
  });

  // Guard (green before the fix): a proxy gives readyMedia no signal, so the running clip stays on the original.
  it('guard: the proxy arrives alone: nothing changes', async () => {
    const { rows, detach, run } = importing(probed());
    try {
      expect(only(await run(1000)).at(-1), 'before the proxy').toMatchObject({ from: 'element', source: ORIGINAL });
      const before = { ...playbackStats };
      rows.a1 = withProxy();
      for (const s of only(await run(300))) expect(s).toMatchObject({ from: 'element', source: ORIGINAL, width: 1280, height: 360 });
      expect([playbackStats.notReady - before.notReady, playbackStats.elements - before.elements], 'no notReady, no new element').toEqual([0, 0]);
    } finally { detach(); }
  });
});
