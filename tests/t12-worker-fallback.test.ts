// SPDX-License-Identifier: AGPL-3.0-only
// T12 WebGPU → WASM fallback (M6, master plan §1c): an adapter can exist and still not run a graph. The real MaskWorker client, the real
// mask.worker.ts, Sam2.load and Foreground.load behind a controlled browser Worker and a controlled onnxruntime: a request that fails on WebGPU
// runs again whole on WASM in a new worker, the old one is ended, and WASM then stays for that MaskWorker. This is the branch the --disable-gpu
// oracle cannot reach: there the adapter is missing from the start.
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Foreground } from '../apps/web/src/masks/foreground';
import { MASK_CODES } from '../apps/web/src/masks/protocol';
import type { MaskError, MaskRequest } from '../apps/web/src/masks/protocol';
import { Sam2 } from '../apps/web/src/masks/sam2';
import type { Sam2Constants, Sam2Files } from '../apps/web/src/masks/sam2';
import { MaskWorker } from '../apps/web/src/masks/worker-client';

const ort = vi.hoisted(() => ({
  created: [] as string[], released: [] as string[], work: [] as string[],
  /** The same with the worker's number: every create that was asked for, also a refused one, and every run. */
  tried: [] as [number, string][], ran: [] as [number, string][], adapters: 0,
  refuse: (_backend: string, _opened: number): boolean => false, fail: (_backend: string): boolean | string => false, cardRefuses: false, undecodable: false,
  /** What a model file (worker, request id, url) or a create (worker) waits for. */
  hold: (_worker: number, _id: number | undefined, _url: string): Promise<unknown> | undefined => undefined,
  slow: (_worker: number): Promise<unknown> | undefined => undefined,
}));
/** Which worker, and which of its requests, the running code belongs to. */
const scope = new AsyncLocalStorage<BrowserWorker>(), asking = new AsyncLocalStorage<number | undefined>();
const forever = () => new Promise<never>(() => { /* never settles */ });
vi.mock('onnxruntime-web/webgpu', () => ({
  env: { wasm: {}, webgpu: {} },
  InferenceSession: { create: async (_file: Uint8Array, o: { executionProviders: string[] }) => {
    const backend = o.executionProviders[0], w = scope.getStore()!;
    if (w.stopped) return forever();
    ort.tried.push([w.no, backend]);
    // Measured with the real runtime: a card that refuses its device makes create throw a bare number, and the next create in that worker, on
    // WASM too, never ends and blocks the worker's thread. A device lost during a run is a normal Error and breaks nothing.
    if (w.broken) { w.block(); return forever(); }
    const held = ort.slow(w.no);
    if (held) { await held; if (w.stopped) return forever(); }
    if (ort.cardRefuses && backend === 'webgpu') { w.broken = true; throw 33484552; }
    if (ort.refuse(backend, ort.created.filter(b => b === backend).length)) throw new Error('unsupported graph');
    ort.created.push(backend);
    return { release: async () => { if (!w.stopped) ort.released.push(backend); } };
  } },
}));
vi.mock('../apps/web/src/media/decode', () => ({
  frameToRgba: () => ({ width: 2, height: 2, data: new Uint8ClampedArray(16) }),
  videoFrames: async function* () { if (ort.undecodable) throw Object.assign(new Error('This clip cannot be decoded.'), { code: 'DECODE_ERROR' }); yield { timestamp: 0 }; },
}));
vi.mock('../apps/web/src/masks/engine', () => {
  const step = (task: string, value: unknown) => async (s: { backend: string }) => {
    const w = scope.getStore()!;
    if (w.stopped) return forever();
    ort.work.push(`${task}:${s.backend}`); ort.ran.push([w.no, `${task}:${s.backend}`]);
    const why = ort.fail(s.backend);
    if (why) throw new Error(why === true ? 'device lost' : why);
    return value;
  };
  return { autoForeground: step('auto', { raster: null, segments: 0 }), previewStrokes: step('preview', new Uint8Array(4)), trackObject: step('track', { frameCount: 1 }), strokeSeed: () => null, boxSeed: () => null };
});

const source = { blob: new Blob(['x']), rotation: 0 };
const auto = { task: 'auto', source, startUs: 0, endUs: 1000, total: 1 };
const preview = { task: 'preview', source, atUs: 0, strokes: [] };
const track = { task: 'track', source, atUs: 0, startUs: 0, endUs: 1000, total: 1, strokes: [] };
const times = (backend: string, n: number) => Array<string>(n).fill(backend);
const ALL = 7; // five SAM graphs, the person model, the salient model
const SAM = 5;

type Sent = { init?: object; id?: number; request?: unknown };
type Said = { id: number; kind: string; code?: string; message?: string };
let made: BrowserWorker[] = [], events: string[] = [], still: Promise<string>, standsStill: () => void;
/** A browser Worker with its own copy of the real worker module. An ended or a blocked one runs nothing more and says nothing more. */
class BrowserWorker {
  readonly no: number; sent: Sent[] = []; said: Said[] = []; ended = false; blocked = false; broken = false;
  handle: ((e: { data: Sent }) => unknown) | null = null;
  onmessage: ((e: { data: Said }) => void) | null = null; onerror: ((e: { message: string }) => void) | null = null;
  /** Of two imports that overlap, only the first gets the controlled onnxruntime, the second gets the real one. So a message waits until the request
   *  before it asks for its first file (the runtime is stored by then) or has ended. `asked`: per request id, what lets the next message through. */
  private turn: Promise<unknown>; readonly asked = new Map<number | undefined, () => void>();
  constructor() {
    this.no = made.push(this);
    events.push(`made ${this.no}`);
    vi.resetModules();
    this.turn = scope.run(this, async () => { await import('../apps/web/src/masks/mask.worker'); }).catch((e: Error) => { this.onerror?.({ message: `The worker module did not load: ${e.message}` }); });
  }
  get stopped() { return this.ended || this.blocked; }
  postMessage(m: Sent) {
    this.sent.push(m);
    this.turn = this.turn.then(() => this.stopped ? undefined : new Promise<void>(next => {
      this.asked.set(m.id, next);
      scope.run(this, () => asking.run(m.id, () => { void Promise.resolve(this.handle?.({ data: m })).finally(next); }));
    }));
  }
  say(m: Said) {
    if (this.stopped) return;
    this.said.push(m);
    setImmediate(() => this.onmessage?.({ data: m }));
  }
  block() { this.blocked = true; standsStill(); }
  terminate() { if (!this.ended) { this.ended = true; events.push(`ended ${this.no}`); } }
}
/** A fresh client: `ask` gives its answer in the worker's own words, or 'stands still' as soon as a worker is blocked. */
function worker(gpu = true) {
  if (!gpu) vi.stubGlobal('navigator', {});
  const client = new MaskWorker();
  const ask = (request: unknown) => Promise.race([client.run(request as MaskRequest).then(value => ({ kind: 'done', value }), (e: MaskError) => ({ kind: 'failed', code: e.code, message: e.message })), still]);
  return { client, ask };
}
const by = (list: [number, string][], no: number) => list.filter(([n]) => n === no).map(([, what]) => what);
const gate = () => { let open = () => { /* set below */ }; const shut = new Promise<void>(r => { open = r; }); return { shut, open }; };
/** Lets everything that can still happen happen. */
const turns = async () => { for (let i = 0; i < 50; i++) await new Promise<void>(r => { setImmediate(r); }); };
beforeEach(() => {
  ort.created = []; ort.released = []; ort.work = []; ort.refuse = () => false; ort.fail = () => false;
  ort.tried = []; ort.ran = []; ort.adapters = 0; ort.cardRefuses = false; ort.undecodable = false; ort.hold = () => undefined; ort.slow = () => undefined;
  made = []; events = []; still = new Promise(r => { standsStill = () => r('stands still'); });
  vi.stubGlobal('Worker', BrowserWorker);
  vi.stubGlobal('location', { href: 'http://localhost/' });
  vi.stubGlobal('self', { set onmessage(f: BrowserWorker['handle']) { scope.getStore()!.handle = f; }, postMessage: (m: Said) => scope.getStore()!.say(m) });
  vi.stubGlobal('navigator', { gpu: { requestAdapter: async () => { ort.adapters++; return {}; } } });
  vi.stubGlobal('fetch', async (url: string) => {
    scope.getStore()!.asked.get(asking.getStore())?.();
    await ort.hold(scope.getStore()!.no, asking.getStore(), url);
    return new Response(url.endsWith('constants.json') ? '{}' : new Uint8Array(1), { headers: { 'content-type': 'application/octet-stream' } });
  });
  vi.stubGlobal('ImageData', class { constructor(public data: unknown) {} });
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return { putImageData() { /* nothing to show */ } }; } async convertToBlob() { return new Blob(['png']); } });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('M6: a request runs again on WASM, in a new worker, when WebGPU cannot', () => {
  it('a graph that will not open on WebGPU: the worker is ended with the sessions already open and the request finishes on WASM', async () => {
    ort.refuse = (backend, opened) => backend === 'webgpu' && opened === 2;
    const { ask } = worker();
    expect(await ask(auto)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(ort.created).toEqual([...times('webgpu', 2), ...times('wasm', ALL)]);
    expect(ort.released).toEqual([]); // freed with the worker
    expect(ort.work).toEqual(['auto:wasm']);
  });
  it('a session that opens and fails while running: the worker with every WebGPU session is ended and the whole request runs again', async () => {
    ort.fail = backend => backend === 'webgpu';
    const { ask } = worker();
    expect(await ask(auto)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(ort.created).toEqual([...times('webgpu', ALL), ...times('wasm', ALL)]);
    expect(ort.released).toEqual([]); // freed with the worker
    expect(ort.work).toEqual(['auto:webgpu', 'auto:wasm']);
  });
  it.each([['preview', preview], ['track', track]])('a %s request falls back the same way', async (name, request) => {
    ort.fail = backend => backend === 'webgpu';
    const { ask } = worker();
    expect(await ask(request)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(ort.work).toEqual([`${name}:webgpu`, `${name}:wasm`]);
  });
  it('WASM then stays for this MaskWorker: the next request does not try WebGPU again', async () => {
    ort.fail = backend => backend === 'webgpu';
    const { ask } = worker();
    await ask(auto);
    expect(await ask(preview)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(ort.work).toEqual(['auto:webgpu', 'auto:wasm', 'preview:wasm']);
  });
  it('a request that also fails on WASM reports that failure, and the next request runs on WASM again in the same worker', async () => {
    ort.fail = () => true;
    const { ask } = worker();
    expect(await ask(preview)).toMatchObject({ kind: 'failed', code: MASK_CODES.failed, message: 'device lost' });
    ort.fail = () => false;
    expect(await ask(preview)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(ort.work).toEqual(['preview:webgpu', 'preview:wasm', 'preview:wasm']);
    expect(by(ort.tried, 2).length - ort.released.filter(b => b === 'wasm').length).toBe(SAM); // one set of WASM sessions open, not two
  });
});

describe('M6: a card that refuses its device, or loses it, costs the user nothing but time', () => {
  /** The answer comes from a second worker that knows only WASM, and so does the next one. */
  async function answeredOnWasm(name: string, request: unknown, graphs: number, first: { tried: string[]; ran: string[] }) {
    const { ask } = worker();
    expect(await ask(request)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(made[1].sent).toEqual([{ init: { ...made[0].sent[0].init, wasmOnly: true } }, { id: 1, request }]);
    expect(await ask(request)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(by(ort.tried, 1)).toEqual(first.tried);
    expect(by(ort.ran, 1)).toEqual(first.ran);
    expect(by(ort.tried, 2)).toEqual(times('wasm', graphs));
    expect(by(ort.ran, 2)).toEqual([`${name}:wasm`, `${name}:wasm`]);
    expect(ort.adapters).toBe(1);
  }
  it.each([['auto', auto, ALL], ['preview', preview, SAM], ['track', track, SAM]])('the card refuses its device: the %s request is still answered, by a new worker on WASM, and so is the next', async (name, request, graphs) => {
    ort.cardRefuses = true;
    await answeredOnWasm(name, request, graphs, { tried: ['webgpu'], ran: [] });
  });
  it.each([['auto', auto, ALL], ['preview', preview, SAM], ['track', track, SAM]])('the device is lost in the middle of a run: the %s request is answered by a new worker on WASM, and so is the next', async (name, request, graphs) => {
    ort.fail = backend => backend === 'webgpu';
    await answeredOnWasm(name, request, graphs, { tried: times('webgpu', graphs), ran: [`${name}:webgpu`] });
  });

  const FAULTS: [string, boolean][] = [['a refused card', true], ['a lost device', false]];
  it.each(FAULTS)('%s, and the new worker fails too: the user reads the WASM failure, there is no third worker, and the next request is done', async (_fault, card) => {
    ort.cardRefuses = card; ort.fail = backend => backend === 'webgpu' ? 'device lost' : 'out of memory';
    const { ask } = worker();
    expect(await ask(preview)).toEqual({ kind: 'failed', code: MASK_CODES.failed, message: 'out of memory' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    ort.fail = () => false;
    expect(await ask(preview)).toMatchObject({ kind: 'done' });
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(by(ort.ran, 2)).toEqual(['preview:wasm', 'preview:wasm']);
  });
  /** The second request is still fetching its model when the card refuses: a create of its own after the refusal would block the worker. */
  const secondFetches = (no: number, id: number | undefined, url: string) => no === 1 && id === 2 && url.includes('/onnx/') ? forever() : undefined;
  it.each(FAULTS)('%s with two requests open: the new worker gets both, in order and once, and the user gets both answers', async (_fault, card) => {
    if (card) { ort.cardRefuses = true; ort.hold = secondFetches; } else ort.fail = backend => backend === 'webgpu';
    const { ask } = worker();
    expect(await Promise.all([ask(auto), ask(preview)])).toMatchObject([{ kind: 'done', value: { segments: 0 } }, { kind: 'done', value: { width: 2, height: 2 } }]);
    await turns();
    expect(events).toEqual(['made 1', 'ended 1', 'made 2']);
    expect(made[1].sent.slice(1)).toEqual([{ id: 1, request: auto }, { id: 2, request: preview }]);
    expect(made[0].said.map(m => m.code).filter(code => code !== 'MASK_WEBGPU_FAILED')).toEqual([]);
    expect(made[1].said.map(m => m.id).sort()).toEqual([1, 2]);
  });
  it('a refused card, and the user cancels while the new worker loads: both requests end as cancelled, no worker is left and none is made', async () => {
    ort.cardRefuses = true; ort.hold = secondFetches;
    const create = gate(), loading = new Promise<string>(r => { ort.slow = no => { if (no !== 2) return undefined; r('loading'); return create.shut; }; });
    const { client, ask } = worker(), both = Promise.all([ask(auto), ask(preview)]);
    expect(await Promise.race([loading, still])).toBe('loading');
    client.close();
    expect(await both).toMatchObject([{ kind: 'failed', code: MASK_CODES.cancelled }, { kind: 'failed', code: MASK_CODES.cancelled }]);
    create.open();
    await turns();
    expect(events).toEqual(['made 1', 'ended 1', 'made 2', 'ended 2']);
    expect(made[1].said).toEqual([]);
    expect(ort.work).toEqual([]);
  });

  // The worker alone, which nobody ends: whatever it still did could block its thread or answer over the new worker, and the user would wait again.
  // The request that was loading may fail with the same code: the page no longer listens.
  it.each(FAULTS)('%s: the worker says so, then opens and runs nothing and finishes nothing, not for a request that is loading and not for a later one', async (_fault, card) => {
    ort.cardRefuses = card; ort.fail = backend => backend === 'webgpu';
    const file = gate(), w = new BrowserWorker(), failed = { id: 1, kind: 'failed', code: 'MASK_WEBGPU_FAILED', message: card ? '33484552' : 'device lost' };
    ort.hold = (_no, id, url) => id === 2 && url.includes('/onnx/') ? file.shut : undefined;
    const first = new Promise<unknown>(r => { w.onmessage = e => r(e.data); w.onerror = r; });
    w.postMessage({ init: { root: '/models/', wasm: {} } });
    w.postMessage({ id: 1, request: auto });
    w.postMessage({ id: 2, request: preview });
    expect(await Promise.race([first, still])).toEqual(failed);
    file.open();
    w.postMessage({ id: 3, request: track });
    await turns();
    expect(w.said.filter(m => m.id !== 2)).toEqual([failed]);
    expect(w.said.filter(m => m.kind !== 'failed')).toEqual([]);
    expect(by(ort.tried, 1)).toEqual(times('webgpu', card ? 1 : ALL));
    expect(by(ort.ran, 1)).toEqual(card ? [] : ['auto:webgpu']);
  });
});

describe('M6: what is not WebGPU\'s fault is not retried', () => {
  it('models not installed: the request\'s own MaskError goes straight back, nothing opens on WASM', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    const { ask } = worker();
    expect(await ask(auto)).toMatchObject({ kind: 'failed', code: MASK_CODES.unavailable });
    expect(ort.created).toEqual([]);
    expect(events).toEqual(['made 1']);
  });
  it('no adapter: WASM from the start, and a failure there runs once', async () => {
    ort.fail = () => true;
    const { ask } = worker(false);
    expect(await ask(preview)).toMatchObject({ kind: 'failed', message: 'device lost' });
    expect(ort.work).toEqual(['preview:wasm']);
    expect(events).toEqual(['made 1']);
  });
  it('a clip that cannot be decoded: the user reads the decoder\'s own error, and the next request still runs on WebGPU in the same worker', async () => {
    ort.undecodable = true;
    const { ask } = worker();
    expect(await ask(preview)).toEqual({ kind: 'failed', code: 'DECODE_ERROR', message: 'This clip cannot be decoded.' });
    ort.undecodable = false;
    expect(await ask(preview)).toMatchObject({ kind: 'done' });
    expect(ort.work).toEqual(['preview:webgpu']);
    expect(events).toEqual(['made 1']);
  });
});

describe('M6: a load that fails half way leaves no session open on WASM, and waits for none on WebGPU', () => {
  const opening = (failAt: number) => {
    const released: number[] = []; let n = 0;
    return { released, ort: { InferenceSession: { create: async () => { const k = n++; if (k === failAt) throw new Error('unsupported graph'); return { release: async () => { released.push(k); } }; } } } };
  };
  const files: Sam2Files = { constants: {} as Sam2Constants, fetch: async () => new Uint8Array() };
  it('Sam2.load: the graphs before the failing one are released and the load rejects', async () => {
    const o = opening(2);
    await expect(Sam2.load(o.ort as never, files, 'wasm')).rejects.toThrow('unsupported graph');
    expect(o.released.sort()).toEqual([0, 1]);
  });
  it('Foreground.load: the person model is released when the salient model will not open', async () => {
    const o = opening(1);
    await expect(Foreground.load(o.ort as never, async () => new Uint8Array(), 'wasm')).rejects.toThrow('unsupported graph');
    expect(o.released).toEqual([0]);
  });
  // A missing model file is not the card's fault: the worker stays, so what is open must be released.
  const missing = () => Object.assign(new Error('This model is not installed.'), { code: MASK_CODES.unavailable });
  it('Sam2.load on WebGPU: the file of the third graph is missing, the load rejects with that error and the graphs before it are released', async () => {
    const o = opening(-1); let n = 0;
    const load = Sam2.load(o.ort as never, { ...files, fetch: async () => { if (n++ === 2) throw missing(); return new Uint8Array(); } }, 'webgpu');
    await expect(load).rejects.toMatchObject({ code: MASK_CODES.unavailable, message: 'This model is not installed.' });
    expect(o.released.sort()).toEqual([0, 1]);
  });
  it('Foreground.load on WebGPU: the file of the salient model is missing, the load rejects with that error and the person model is released', async () => {
    const o = opening(-1);
    const load = Foreground.load(o.ort as never, async id => { if (id === 'salient') throw missing(); return new Uint8Array(); }, 'webgpu');
    await expect(load).rejects.toMatchObject({ code: MASK_CODES.unavailable, message: 'This model is not installed.' });
    expect(o.released).toEqual([0]);
  });
  /** After the card is lost a release may never end: a load that waits for one leaves the user waiting for ever. */
  const lost = (failAt: number) => {
    const released: number[] = []; let n = 0, call: (what: string) => void;
    const waits = new Promise<string>(r => { call = r; });
    return { released, waits, ort: { InferenceSession: { create: async () => { const k = n++; if (k === failAt) throw new Error('device lost'); return { release: () => { released.push(k); call('waits for a release'); return forever(); } }; } } } };
  };
  it.each([['second', 1], ['third', 2]])('Sam2.load on WebGPU: the %s graph fails, and the load rejects at once and releases nothing', async (_graph, failAt) => {
    const o = lost(failAt);
    expect(await Promise.race([Sam2.load(o.ort as never, files, 'webgpu').then(() => 'loaded', (e: Error) => e.message), o.waits])).toBe('device lost');
    await turns();
    expect(o.released).toEqual([]);
  });
  it('Foreground.load on WebGPU: the salient model fails, and the load rejects at once and does not release the person model', async () => {
    const o = lost(1);
    expect(await Promise.race([Foreground.load(o.ort as never, async () => new Uint8Array(), 'webgpu').then(() => 'loaded', (e: Error) => e.message), o.waits])).toBe('device lost');
    await turns();
    expect(o.released).toEqual([]);
  });
});
