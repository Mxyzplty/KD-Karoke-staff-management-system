// SPDX-License-Identifier: AGPL-3.0-only
// T15 (red-first, D115): when the page's sound output starts, in a film whose first sound comes in the middle. In the browser the page draws
// nothing for 46 to 58 ms about 0.1 s after a clip with sound starts over silent ones (t15-playback-start-gap.spec.ts), and not when that clip
// has no sound. This row looks at the order of things, not at the time they take.
// The film is that of t15-playback-mount.spec.ts, S1 (no sound) at [0, 10) and [10, 20) on V1, S2 (with sound) at [14 s, 20 s) on V2, played
// from 10 s to save time.
// No DOM: the real playback.ts, audio/preview.ts, mix, sources.ts, resolver and decoder pool on a fake store and a fake host, with the fake
// clock and the stubs of t15-source-swap.test.ts, a synthetic sound source and a fake audio graph. An animation frame comes every 16 ms.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectStore } from '../apps/web/src/store/database';
import type { Asset, RecordData } from '../apps/web/src/store/model';
import { dispatch } from '../apps/web/src/editor/commands';
import { setView } from '../apps/web/src/editor/view';
import '../apps/web/src/media/worker-client'; // decoder-pool.ts imports it on its first decode: loaded here, so that decode does not wait for it
import { closeDecoderPool } from '../apps/web/src/render/decoder-pool';
import { attachPlayback, START_WAIT_MS, usePlayback } from '../apps/web/src/render/playback';
import { clearSources } from '../apps/web/src/render/sources';
import { FS, mkDoc, mkTrack, peak } from './t13-support';

vi.mock('../apps/web/src/audio/source', async () => {
  const { synthSource } = await import('./t13-support');
  const source = synthSource({ c: () => 0.5 }, 10); // S2_LEVEL, and nothing for the clips of S1
  return { storeAudioSource: () => source, clearAudioSources: () => {} };
});

const FPS = 30, FROM = 10_000, S2_FROM = 14_000, S2_LEVEL = 0.5;
/** One render quantum (ms), and the greatest level of a sound before S2's, of full scale: -60 dBFS. */
const QUANTUM_MS = 128 / FS * 1000, QUIET = 0.001;

type Sent = { id: number; timeS: number };
/** The decoder worker: answers each request at once with the 30 fps frame at the asked time. */
class WorkerStub {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: unknown;
  postMessage(r: Sent) {
    const frame = Math.floor(r.timeS * FPS + 1e-6), bitmap = { width: 640, height: 360, close() { bitmap.width = 0; bitmap.height = 0; } };
    queueMicrotask(() => this.onmessage?.({ data: { id: r.id, ok: true, ts: frame / FPS, nextTs: (frame + 1) / FPS, first: frame === 0, width: 640, height: 360, bitmap } }));
  }
  terminate() {}
}
/** A <video> element that plays exactly with performance.now(). */
class VideoStub {
  muted = false; playsInline = false; preload = ''; src = ''; paused = true; ended = false; seeking = false; error = null;
  readyState = 4; videoWidth = 640; videoHeight = 360;
  private base = 0; private since = 0; private rate = 1;
  get currentTime() { return this.paused ? this.base : this.base + (performance.now() - this.since) / 1000 * this.rate; }
  set currentTime(s: number) { this.base = s; this.since = performance.now(); }
  get playbackRate() { return this.rate; }
  set playbackRate(r: number) { this.base = this.currentTime; this.since = performance.now(); this.rate = r; }
  play() { this.since = performance.now(); this.paused = false; return Promise.resolve(); }
  pause() { this.base = this.currentTime; this.paused = true; }
  addEventListener() {} removeAttribute() {} load() {}
}
/** WebCodecs' VideoFrame of a <video>. */
class FrameStub {
  readonly timestamp: number; readonly duration = null;
  constructor(el: VideoStub) { this.timestamp = el.currentTime * 1e6; }
  close() {}
}

class Param {
  constructor(public value: number) {}
  setValueAtTime(v: number) { this.value = v; return this; }
  linearRampToValueAtTime(v: number) { this.value = v; return this; }
  exponentialRampToValueAtTime(v: number) { this.value = v; return this; }
  setTargetAtTime(v: number) { this.value = v; return this; }
}
const audioBuffer = (channels: number, length: number, rate: number) => {
  const data = Array.from({ length: channels }, () => new Float32Array(length));
  return { length, sampleRate: rate, numberOfChannels: channels, duration: length / rate, getChannelData: (c: number) => data[c], copyToChannel: (x: Float32Array, c: number, at = 0) => data[c].set(x, at) };
};
/** One node of the fake audio graph. A started source keeps when start() was called and when it begins to sound (performance.now(), ms). */
class SoundNode {
  gain = new Param(1); offset = new Param(1); frequency = new Param(440); type = 'sine'; loop = false;
  buffer: ReturnType<typeof audioBuffer> | null = null;
  called = NaN; begins = NaN; skipS = 0; ends = Infinity;
  /** Its greatest level at the destination, read at each paint until its stop() (0: not connected, a gain of 0, or a buffer of zeros). The end
   *  of a buffer is not looked at. */
  heard = 0;
  private readonly to = new Set<SoundNode>();
  constructor(private readonly ctx: AudioStub, private readonly kind: 'destination' | 'gain' | 'buffer' | 'constant' | 'oscillator') {}
  connect(node: SoundNode) { this.to.add(node); return node; }
  disconnect() { this.to.clear(); }
  start(atS = 0, skipS = 0) { this.called = performance.now(); this.begins = this.ctx.wall(atS); this.skipS = skipS; started.push(this); }
  stop(atS = 0) { this.ends = this.ctx.wall(atS); }
  private out(): number { return this.kind === 'destination' ? 1 : this.gain.value * Math.max(0, ...[...this.to].map(n => n.out())); }
  private own(): number {
    if (this.kind === 'buffer') return this.buffer ? peak(this.buffer.getChannelData(0)) : 0;
    return this.kind === 'constant' ? Math.abs(this.offset.value) : 1;
  }
  listen() { if (performance.now() < this.ends) this.heard = Math.max(this.heard, this.own() * this.out()); }
}
const started: SoundNode[] = [];
/** The AudioContext: it runs at once and exactly with performance.now(). Its baseLatency gives playback's greatest start margin, 125 ms, so
 *  the animation frames lie on whole ms of the film clock. */
class AudioStub {
  state = 'running'; sampleRate = FS; baseLatency = 0.1; onstatechange = null;
  readonly destination = new SoundNode(this, 'destination');
  private readonly made = performance.now();
  get currentTime() { return (performance.now() - this.made) / 1000; }
  /** performance.now() at context second atS, or now when that is past. */
  wall(atS: number) { return Math.max(this.made + atS * 1000, performance.now()); }
  createBuffer(channels: number, length: number, rate: number) { return audioBuffer(channels, length, rate); }
  createBufferSource() { return new SoundNode(this, 'buffer'); }
  createOscillator() { return new SoundNode(this, 'oscillator'); }
  createConstantSource() { return new SoundNode(this, 'constant'); }
  createGain() { return new SoundNode(this, 'gain'); }
  resume() { return Promise.resolve(); }
  close() { return Promise.resolve(); }
}

/** For the rows on the start wait. How long the output has to sound before the first start of a context (the context's own time; TONE_S in
 *  render/playback.ts, which is not exported), and how late the context begins to run here: a wait by performance.now() would be over before the
 *  output has sounded that long. */
const SOUND_FIRST_MS = 300, LATE_MS = 100;
/** What a start may take besides that wait: playback's start margin with a baseLatency of 10 ms (52.7 ms), and three looks 16 ms apart. */
const SOON_MS = 53 + 3 * 16;
const contexts: AudioStub[] = [];
/** A context whose time stands at 0 for LATE_MS, then runs exactly with performance.now(). */
class LateStub extends AudioStub {
  baseLatency = 0.01;
  constructor() { super(); contexts.push(this); }
  get currentTime() { return Math.max(0, super.currentTime - LATE_MS / 1000); }
}
/** A new context as the browser makes it: suspended for LATE_MS, then it runs and says so. */
class StartingStub extends LateStub {
  state = 'suspended';
  constructor() { super(); setTimeout(() => { this.state = 'running'; (this.onstatechange as (() => void) | null)?.(); }, LATE_MS); }
}
/** A context that never runs. */
class SuspendedStub extends LateStub {
  state = 'suspended';
  get currentTime() { return 0; }
}

const clip = (id: string, trackId: string, assetId: string, from: number, to: number): RecordData => ({ id, type: 'video', trackId, display: { from, to }, trim: { from: 0 }, playbackRate: 1, properties: {}, details: { name: id }, metadata: { assetId } });
const asset = (id: string) => ({ id, type: 'video', name: `${id}.mp4`, mimeType: 'video/mp4', media: { video: { displayWidth: 640, displayHeight: 360, rotation: 0 } } }) as unknown as Asset;
const rows: Record<string, Asset> = { a1: asset('a1'), a2: asset('a2') };
const store = { row: async (_table: string, id: string) => structuredClone(rows[id]), media: { read: async (id: string) => new Blob(['bytes'], { type: `${id}:original` }), readProxy: vi.fn() } } as unknown as ProjectStore;

/** Plays the film from FROM past the start of S2. All times are the film clock's (ms): it runs on performance.now() from the first paint, at
 *  FROM. output: the page's first sound, when its start() was called and when it begins (NaN: none); s2Sound: where S2's own sound starts;
 *  before: the greatest level of the sounds that begin before S2's place (0: none). */
async function film() {
  const items = [clip('a', 'v1', 'a1', 0, 10_000), clip('b', 'v1', 'a1', 10_000, 20_000), clip('c', 'v2', 'a2', S2_FROM, 20_000)];
  const doc = mkDoc([mkTrack('v1', { kind: 'video' }), mkTrack('v2', { kind: 'video' })], items), paints: { at: number; ms: number }[] = [];
  const detach = attachPlayback({ store, doc: () => doc, asset: id => rows[id], paint: ms => {
    for (const node of started) node.listen();
    paints.push({ at: performance.now(), ms });
  } });
  try {
    dispatch({ type: 'togglePlayback' });
    await vi.advanceTimersByTimeAsync(START_WAIT_MS + S2_FROM - FROM + 600);
  } finally { detach(); }
  expect(paints[0]?.ms, 'the first paint is at the playhead').toBe(FROM);
  const zero = paints[0].at - FROM, clock = (at = NaN) => Math.round((at - zero) * 1000) / 1000;
  const heard = started.filter(n => n.heard > 0).sort((a, b) => a.begins - b.begins);
  // S2's own sound is loud, unlike one that nobody is to hear: the time of its first loud sample.
  const loud = (x: number) => Math.abs(x) >= S2_LEVEL / 2;
  const ofS2 = heard.filter(n => n.buffer && loud(n.heard)).map(n => n.begins + Math.max(0, n.buffer!.getChannelData(0).findIndex(loud) / FS - n.skipS) * 1000);
  const before = Math.max(0, ...heard.filter(n => clock(n.begins) < S2_FROM - QUANTUM_MS).map(n => n.heard));
  return { output: { called: clock(heard[0]?.called), begins: clock(heard[0]?.begins) }, s2Sound: clock(Math.min(...ofS2)), before };
}

/** Presses Play (or Pause, in turn) at each of these times (ms), and lets the film run on after the last one. For each start: how long after its
 *  Play the clock runs, and the context's own time then (ms). */
async function starts(...presses: number[]) {
  const doc = mkDoc([mkTrack('v1', { kind: 'video' }), mkTrack('v2', { kind: 'video' })], [clip('a', 'v1', 'a1', 0, 10_000), clip('b', 'v1', 'a1', 10_000, 20_000), clip('c', 'v2', 'a2', S2_FROM, 20_000)]);
  const found: { waitMs: number; contextMs: number }[] = [], zero = performance.now(), ms = (x: number) => Math.round(x * 1000) / 1000;
  let pressed = NaN;
  const off = usePlayback.subscribe((now, before) => { if (now.running && !before.running) found.push({ waitMs: ms(performance.now() - pressed), contextMs: ms(contexts.at(-1)!.currentTime * 1000) }); });
  const detach = attachPlayback({ store, doc: () => doc, asset: id => rows[id], paint: () => {} });
  try {
    for (const at of presses) {
      await vi.advanceTimersByTimeAsync(zero + at - performance.now());
      pressed = performance.now(); dispatch({ type: 'togglePlayback' });
    }
    await vi.advanceTimersByTimeAsync(START_WAIT_MS + 500);
  } finally { off(); detach(); }
  return found;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  vi.stubGlobal('Worker', WorkerStub); vi.stubGlobal('VideoFrame', FrameStub); vi.stubGlobal('AudioContext', AudioStub);
  vi.stubGlobal('document', { createElement: () => new VideoStub() });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16));
  vi.stubGlobal('cancelAnimationFrame', (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
  vi.spyOn(URL, 'createObjectURL').mockImplementation(b => (b as Blob).type); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  started.length = 0; contexts.length = 0; setView({ playheadMs: FROM });
});
afterEach(() => { clearSources(); closeDecoderPool(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('T15 clip start: the film\'s first sound starts while the clock runs', () => {
  // The page's sound output has to run before the clock does: a source that reaches the destination with a level above 0 begins to sound before
  // the first paint, and is not stopped before it. What counts is when it sounds, not when start() is called: playback calls start() up to a
  // second ahead. The first two lines keep the row honest: S2's own sound still starts at its place, within one render quantum (the limit of
  // t13-preview-start-stall.test.ts), and nobody hears what sounds before it.
  it('the page\'s sound output runs before the clock does', async () => {
    const { output, s2Sound, before } = await film();
    expect(Math.abs(s2Sound - S2_FROM), `S2's own sound against its place (ms): it starts at ${s2Sound} ms of the film clock`).toBeLessThanOrEqual(QUANTUM_MS);
    expect(before, 'the greatest level of a sound before S2\'s, of full scale').toBeLessThanOrEqual(QUIET);
    expect(output.begins, `the page's first sound begins (film clock, ms; its start() was called at ${output.called}), against the first paint`).toBeLessThan(FROM);
  });

  // The browser's redraw at the page's first sound falls on the pictures that are drawn then. So the first start of a context waits until its
  // output has sounded for SOUND_FIRST_MS, but no longer than any other start wait (START_WAIT_MS, then the start margin), and a later start does
  // not wait for it again.
  it('the first start of a context: the clock does not run before the output has sounded for a while', async () => {
    vi.stubGlobal('AudioContext', LateStub);
    const found = await starts(0);
    expect(found.length, 'starts').toBe(1);
    expect(found[0].contextMs, `the context's own time when the clock starts to run (ms; ${found[0].waitMs} ms after Play)`).toBeGreaterThanOrEqual(SOUND_FIRST_MS);
    expect(found[0].contextMs, 'the context\'s own time when the clock starts to run (ms), against the end of the wait').toBeLessThanOrEqual(SOUND_FIRST_MS + SOON_MS);
  });
  it('the first start of a context that is still suspended at Play: the same', async () => {
    vi.stubGlobal('AudioContext', StartingStub);
    const found = await starts(0);
    expect(found.length, 'starts').toBe(1);
    expect(found[0].contextMs, `the context's own time when the clock starts to run (ms; ${found[0].waitMs} ms after Play, the context runs from ${LATE_MS} ms on)`).toBeGreaterThanOrEqual(SOUND_FIRST_MS);
    expect(found[0].contextMs, 'the context\'s own time when the clock starts to run (ms), against the end of the wait').toBeLessThanOrEqual(SOUND_FIRST_MS + SOON_MS);
  });
  it('a context that never runs: the clock starts all the same, after START_WAIT_MS at the latest', async () => {
    vi.stubGlobal('AudioContext', SuspendedStub);
    const found = await starts(0);
    expect(found.length, 'starts').toBe(1);
    expect(found[0].waitMs, 'from Play until the clock runs (ms)').toBeLessThanOrEqual(START_WAIT_MS + SOON_MS);
  });
  it('a second Play on the same context does not wait for the output again', async () => {
    vi.stubGlobal('AudioContext', LateStub);
    const found = await starts(0, 1500, 1700); // Play, Pause, Play
    expect(contexts.length, 'contexts made').toBe(1);
    expect(found.length, 'starts').toBe(2);
    expect(found[1].waitMs, 'from the second Play until the clock runs (ms)').toBeLessThanOrEqual(SOON_MS);
  });
});
