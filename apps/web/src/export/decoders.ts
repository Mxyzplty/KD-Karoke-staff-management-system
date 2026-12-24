// SPDX-License-Identifier: AGPL-3.0-only
// Export decoders (findings §7 frame loop, master plan §1b budgets): T15's decoder worker file (render/decoder.worker.ts,
// export-colour request flag) with the export's own instances, one worker per open source and at most 4 alive. A source opens lazily when
// one of its frames is due within the 2 s prefetch window and its worker ends once no item needs it in that window.
// Prefetch per source = the one frame the worker pulls ahead (≤ 2 s). WebCodecs first, WASM second: T14's videoFrames
// picks by canDecode, and a source whose WebCodecs stream fails is reopened once with forceWasm. A request that times out,
// or a worker that fails (an `error` event, e.g. a worker that could not start under load), restarts the worker once, as
// T15's pool does; a second failure fails the export. If the worker's files did not load, a frame that is due now waits 5 s
// before that restart (LOAD_RETRY_WAIT_MS). A request whose worker is ended under it (the WASM reopen of its
// source) is sent again to the source's new worker. At the cap, a source not needed for the current frame gives up its
// worker (a budget slows the export, it never fails it). After closeAll no worker starts again.
// T16 W12 (T07 request, R18 / O1): items that read one source share its worker, but each time track gets its own stream
// in it (the worker keeps one stream per request key: `${key}`, `${key}#1`, …), so two layout cells of one asset at
// different source times (two trims, two Speeds) each decode forward instead of seeking back and forth on every frame.
// A request takes the stream it continues (the nearest one at or behind its time, within 2 s, not already moved this
// frame to another time), else a stream no caller used this frame, else a new stream, else the least recently used one
// (a seek, as before). Streams count toward the cap of 4 decoders, and a new one leaves room for the frame's other
// sources. The frame a time gets does not depend on the stream (the worker's pick is the export pick at that time).
// T16 W10: a decoder the browser reclaimed (a background tab) fails the export as CODEC_RECLAIMED, with no WASM retry (§12).
import { mediaError } from '../media/codes';
import { ExportError } from './errors';
import { mergeStackedAlpha } from '../render/merge-pool';
import type { DecodeReply, DecodeRequest } from '../render/decoder.worker';
import type { SourceRef } from '../render/decoder-pool';

export const MAX_DECODERS = 4, PREFETCH_S = 2, REQUEST_TIMEOUT_MS = 30_000, LOAD_RETRY_WAIT_MS = 5_000;
/** Test hooks (as T15's decoderFaults): the next `timeouts` requests are not sent and time out at once (the real path);
 *  `noBackpressure` skips the encoder queue wait, for the sensitivity check of the queue ≤ 2 test only; `noAac` treats
 *  AAC-LC as not encodable, so the Opus fallback (probe.ts negotiateAudio) runs where AAC exists; `failSetup` fails the
 *  export once its sink and output are set up, before the output starts (encode and remux), for the clean-up tests;
 *  `failStart` fails the encode export once output.start() has returned (audit F10);
 *  `failFinalize` fails the encode export inside output.finalize(), before mediabunny closes the targets (audit F1, R2). */
export const exportFaults = { timeouts: 0, noBackpressure: false, noAac: false, failSetup: false, failStart: false, failFinalize: false };
/** A codec the browser took back: Chromium rejects it with a QuotaExceededError "Codec reclaimed due to inactivity."
 *  (blink webcodecs/reclaimable_codec.cc). A worker's reply keeps only the message. */
export const isReclaimed = (e: { name?: unknown; message?: unknown } | null | undefined) =>
  e?.name === 'QuotaExceededError' || /codec reclaimed/i.test(typeof e?.message === 'string' ? e.message : '');
export type ExportFrame = { bitmap: ImageBitmap; width: number; height: number; ts: number; from: number; to: number };
type Waiter = { resolve: (r: DecodeReply & { ok: true }) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> };
/** One stream in a source's worker: `at` = the last time asked of it (ms), `frame` = the output frame it was last used in. */
type Lane = { key: string; at?: number; frame: number; used: number; last?: ExportFrame };
type Slot = { key: string; worker: Worker; waiting: Map<number, Waiter>; wasm: boolean; used: number; lanes: Lane[]; busy: number };
/** A request whose worker was ended under it (`closed`), or a request after closeAll. */
const closedError = () => Object.assign(new Error('export decoder closed'), { closed: true });
export type DecoderStats = { opened: number; open: number; maxOpen: number; requests: number; reused: number; wasmRetries: number; timeouts: number; maxPrefetchS: number; evictions: number; streams: number; maxStreams: number };

export class ExportDecoders {
  readonly stats: DecoderStats = { opened: 0, open: 0, maxOpen: 0, requests: 0, reused: 0, wasmRetries: 0, timeouts: 0, maxPrefetchS: 0, evictions: 0, streams: 0, maxStreams: 0 };
  private slots = new Map<string, Slot>();
  private ids = 0; private clock = 0; private freed: (() => void)[] = []; private closed = false;
  /** Output frames composited so far (sweep() counts them): a stream used in the current one is not taken by another time. */
  private frames = 0;
  /** Bitmaps no longer cached; closed by sweep() once the frame that may still draw them is composited. */
  private retired: ImageBitmap[] = [];
  /** The `end` of each running load-retry wait, for closeAll. */
  private waits = new Set<() => void>();
  /** `signal`: the export's abort signal; it only ends the wait before a load retry. */
  constructor(private forceWasm = false, private max = MAX_DECODERS, private signal?: AbortSignal) {}

  private spawn(key: string, wasm: boolean): Slot {
    const slot: Slot = { key, worker: new Worker(new URL('../render/decoder.worker.ts', import.meta.url), { type: 'module' }), waiting: new Map(), wasm, used: ++this.clock, lanes: [{ key, frame: this.frames, used: this.clock }], busy: 0 };
    slot.worker.onmessage = (e: MessageEvent<DecodeReply>) => {
      const w = slot.waiting.get(e.data.id); if (!w) return;
      slot.waiting.delete(e.data.id); clearTimeout(w.timer);
      if (e.data.ok) w.resolve(e.data);
      else w.reject(isReclaimed(e.data) ? new ExportError('CODEC_RECLAIMED', e.data.message) : mediaError(e.data.code ?? 'DECODE_ERROR', e.data.message));
    };
    // An empty message = the worker's files did not load: the code marks it for the wait in frame() and picks the dialog text.
    slot.worker.onerror = event => { event.preventDefault(); this.fail(slot, Object.assign(new Error(event.message || 'The decoder worker failed.'), { transient: true }, event.message ? {} : { code: 'DECODER_LOAD_FAILED' })); };
    this.slots.set(key, slot); this.stats.opened++; this.stats.open = this.slots.size; this.stats.maxOpen = Math.max(this.stats.maxOpen, this.slots.size);
    this.counted();
    return slot;
  }
  /** Streams open across all workers (each worker has at least one). */
  private get streams() { let n = 0; for (const s of this.slots.values()) n += s.lanes.length; return n; }
  private counted() { this.stats.streams = this.streams; this.stats.maxStreams = Math.max(this.stats.maxStreams, this.stats.streams); }
  /** The stream of `slot` that asks for `ms` (see the header, T16 W12). `current`: the sources the frame being drawn needs. */
  private laneFor(slot: Slot, ms: number, current: Set<string>): Lane {
    const now = this.frames, lanes = slot.lanes, free = (l: Lane) => l.at === undefined || l.frame < now || l.at === ms;
    const ahead = lanes.filter(l => free(l) && (l.at === undefined || l.at <= ms && ms - l.at <= PREFETCH_S * 1000));
    const lru = (ls: Lane[]) => ls.reduce((a, b) => b.used < a.used ? b : a);
    let lane = ahead.length ? ahead.reduce((a, b) => (b.at ?? -Infinity) > (a.at ?? -Infinity) ? b : a) : undefined;
    const stale = lanes.filter(l => l.frame < now);
    if (!lane && stale.length) lane = lru(stale);
    const others = [...current].filter(k => k !== slot.key && !this.slots.has(k)).length;
    if (!lane && this.streams + others < this.max) { lane = { key: `${slot.key}#${lanes.length}`, frame: now, used: 0 }; lanes.push(lane); this.counted(); }
    lane ??= lru(lanes);
    lane.at = ms; lane.frame = now; lane.used = ++this.clock;
    return lane;
  }
  private fail(slot: Slot, error: Error) { for (const w of slot.waiting.values()) { clearTimeout(w.timer); w.reject(error); } slot.waiting.clear(); this.close(slot.key); }
  /** Ends one source's worker (its stream, decoder and frames go with it). */
  close(key: string) {
    const slot = this.slots.get(key); if (!slot) return;
    this.slots.delete(key); slot.worker.terminate(); for (const l of slot.lanes) if (l.last) this.retired.push(l.last.bitmap);
    for (const w of slot.waiting.values()) { clearTimeout(w.timer); w.reject(closedError()); }
    this.stats.open = this.slots.size; this.stats.streams = this.streams;
    this.freed.splice(0).forEach(f => f());
  }
  /** Keeps the sources in `needed` (due within the prefetch window) and ends the others. */
  retain(needed: Set<string>) { for (const key of [...this.slots.keys()]) if (!needed.has(key) && !this.slots.get(key)!.busy) this.close(key); }
  /** Closes the bitmaps retired since the last call (after each composited frame). */
  sweep() { for (const b of this.retired.splice(0)) b.close(); this.frames++; }
  closeAll() { this.closed = true; for (const end of [...this.waits]) end(); for (const key of [...this.slots.keys()]) this.close(key); this.sweep(); this.freed.splice(0).forEach(f => f()); }
  /** Whether another source can open now without taking a worker from one in use. */
  get hasRoom() { return this.streams < this.max; }
  isOpen(key: string) { return this.slots.has(key); }

  /** A worker for `key`, reserved for the caller (busy + 1, so a parallel call cannot evict it): an open one, a new one
   *  under the cap, or the least recently used idle one's place (outside `current` first). `wasm`: a new one is a WASM worker. */
  private async slotFor(ref: SourceRef, current: Set<string>, wasm: boolean): Promise<Slot> {
    for (;;) {
      if (this.closed) throw closedError();
      const open = this.slots.get(ref.key); if (open) { open.busy++; return open; }
      if (this.streams < this.max) { const s = this.spawn(ref.key, this.forceWasm || wasm); s.busy++; return s; }
      const idle = [...this.slots.values()].filter(s => !s.busy).sort((a, b) => Number(current.has(a.key)) - Number(current.has(b.key)) || a.used - b.used)[0];
      if (idle) { this.close(idle.key); this.stats.evictions++; continue; }
      await new Promise<void>(r => this.freed.push(r));
    }
  }
  private request(slot: Slot, ref: SourceRef, stream: string, timeS: number): Promise<DecodeReply & { ok: true }> {
    const id = ++this.ids, hang = exportFaults.timeouts > 0; this.stats.requests++;
    if (hang) exportFaults.timeouts--;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.stats.timeouts++; this.fail(slot, Object.assign(new Error(`Frame decoding timed out after ${REQUEST_TIMEOUT_MS / 1000} s.`), { transient: true })); }, hang ? 0 : REQUEST_TIMEOUT_MS);
      slot.waiting.set(id, { resolve, reject, timer });
      const message: DecodeRequest = { id, key: stream, blob: ref.blob, timeS, rotation: ref.rotation, forceWasm: slot.wasm, raw: !!ref.stackedAlpha, exportColour: true };
      if (!hang) slot.worker.postMessage(message);
    });
  }
  /** The wait before a load retry: over after LOAD_RETRY_WAIT_MS, or at once on an abort or closeAll. It never rejects; the caller checks why it ended. */
  private loadRetryWait(): Promise<void> {
    if (this.closed || this.signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const end = () => { clearTimeout(timer); this.signal?.removeEventListener('abort', end); this.waits.delete(end); resolve(); };
      const timer = setTimeout(end, LOAD_RETRY_WAIT_MS);
      this.signal?.addEventListener('abort', end); this.waits.add(end);
    });
  }
  /** The source frame shown at source time `ms` (the export pick, §53.3.1). `current`: the sources the frame being drawn needs. */
  async frame(ref: SourceRef, ms: number, current: Set<string> = new Set([ref.key])): Promise<ExportFrame> {
    let retried = false, wasm = false, restartWasm = false;
    for (;;) {
      const slot = await this.slotFor(ref, current, restartWasm);
      slot.used = ++this.clock;
      try {
        // A frame any stream of this source holds is the frame for `ms` (cells at one time share it).
        const held = slot.lanes.find(l => l.last && l.last.from <= ms && ms < l.last.to);
        if (held) { held.frame = this.frames; held.used = ++this.clock; this.stats.reused++; return held.last!; }
        const lane = this.laneFor(slot, ms, current);
        const r = await this.request(slot, ref, lane.key, ms / 1000);
        let { bitmap, width, height } = r;
        if (ref.stackedAlpha) ({ bitmap, width, height } = await mergeStackedAlpha(r.data!, width, height, 'bitmap', REQUEST_TIMEOUT_MS));
        this.stats.maxPrefetchS = Math.max(this.stats.maxPrefetchS, Math.max(0, (r.nextTs ?? r.ts) - ms / 1000));
        const f: ExportFrame = { bitmap: bitmap!, width, height, ts: r.ts, from: r.first ? -Infinity : r.ts * 1000 - 0.1, to: r.nextTs === null ? Infinity : r.nextTs * 1000 - 0.1 };
        if (lane.last) this.retired.push(lane.last.bitmap);
        lane.last = f;
        return f;
      } catch (e) {
        // The worker was ended under this request by another caller (the WASM reopen below): ask the source's new worker.
        if ((e as { closed?: boolean }).closed && !this.closed) continue;
        const transient = (e as { transient?: boolean }).transient === true;
        if (transient && !retried) {
          // The restart opens the kind of worker that failed: after a WASM reopen, WebCodecs would only give its DECODE_ERROR again.
          retried = true; restartWasm = slot.wasm;
          // Only a frame that is due now waits. An early start (pipeline.ts) passes a `current` without its key: the pipeline does not
          // wait for it and asks again each frame, so waiting calls would pile up. The failed slot is closed already, so it holds no place.
          if ((e as { code?: string }).code === 'DECODER_LOAD_FAILED' && current.has(ref.key)) { await this.loadRetryWait(); this.signal?.throwIfAborted(); }
          continue;
        }
        if (transient) throw e;
        // WebCodecs first, WASM second: one retry of this source through the WASM decoder (once per source: a parallel
        // request that failed on the same WebCodecs worker uses the WASM worker already opened).
        if (!slot.wasm && !wasm && (e as { code?: string }).code === 'DECODE_ERROR') {
          wasm = true;
          if (!this.slots.get(ref.key)?.wasm) { this.stats.wasmRetries++; this.close(ref.key); this.spawn(ref.key, true); }
          continue;
        }
        throw e;
      } finally { slot.busy--; if (!slot.busy) this.freed.splice(0).forEach(f => f()); }
    }
  }
}
