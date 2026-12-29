// SPDX-License-Identifier: AGPL-3.0-only
// The export run (findings §7, §44.8, §53.8): prep → prechecks → remux fast path or the frame loop → MP4 (WebM: webm.ts). The frame loop
// draws T15's frame plan (framePlan, composite) for frame n at planTime(n) on an opaque black canvas of the output size,
// reads it back as I420 BT.709 limited range, and encodes it with its own VideoEncoder (queue ≤ 2) into Mediabunny's
// EncodedVideoPacketSource at exact CFR timestamps (n − first) / fps. Audio: the audio stage (T13's limited mix, audio.ts)
// in one chunk, or 120 s chunks above 5 min, encoded to AAC-LC 48 kHz stereo 192 kb/s (Opus 48 kHz stereo with a message
// when this browser has no AAC-LC encoder, Q-F provisional), kept about 1 s ahead of the video.
// Any failure stops the run, closes everything it opened and is thrown for the caller to classify (errors.ts).
// T16 W10: an encoder the browser reclaimed fails as CODEC_RECLAIMED, not ENCODE_ERROR; a frame drawn on WebGPU is held one
// task and drawn once more when a device loss was reported meanwhile (T16a n. O10, capture.ts's rule), never written blank.
import { AudioSample, AudioSampleSource, EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from 'mediabunny';
import type { ProjectStore } from '../store/database';
import type { Asset, ProjectDocument, RecordData } from '../store/model';
import { resolveSource } from '../media/resolver';
import { composite } from '../render/compositor';
import type { Source } from '../render/compositor';
import { encodedTime, framePlan, isStackedAlpha, planTime } from '../render/model';
import { readyMasks } from '../masks/render';
import { effectsBackend, effectsDeviceLosses } from '../render/effects';
import type { Draw, Pending, Size } from '../render/model';
import { picture } from '../render/sources';
import { graphicPicture } from '../mg/frames';
import { graphicBitmap, graphicCacheCounter, oneAtATime, withGraphicRetry } from './graphic';
import { loadTextFonts } from '../text/fonts';
import { loadCaptionFonts } from '../captions/fonts';
import { sourceTime } from '../timeline/properties';
import { withCellItems } from '../timeline/layouts';
import { CHUNK_S, CHUNKED_ABOVE_S, exportMix, hasAudioStream, SAMPLE_RATE } from './audio';
import type { AudioStage, Pcm } from './audio';
import { ExportDecoders, exportFaults, isReclaimed, PREFETCH_S } from './decoders';
import type { DecoderStats } from './decoders';
import { ExportError } from './errors';
import { BT709, rgbaToI420 } from './i420';
import { exportedItems, outputSize, precheck, prepare } from './prep';
import { primedEncoder } from './prime';
import type { Range, Resolution } from './prep';
import { opusEnd } from './opus-end';
import { AUDIO, audioSupported, DEFAULT_BITRATE } from './probe';
import { remuxCandidate, remuxTracks } from './remux';
import { AAC_FLUSH_SAMPLES, AAC_FRAME, encodeShortAac, isShortAac } from './short-aac';
import { estimateBytes, openSink, removeExportFile } from './sinks';
import type { Sink, SinkKind, SinkOptions, SinkResult, WritableHandle } from './sinks';
import { skipGuardFor } from './skip-guard';
import { negotiateContainerAudio, negotiateOutput, outputFormat, typedBlob } from './webm';
import type { Container } from './webm';

export const MAX_ENCODE_QUEUE = 2, KEYFRAME_S = 5, PROGRESS_EVERY = 5, MAX_MUX_PENDING = 4;
export type Progress = { phase: 'render' | 'remux' | 'finalize'; frame: number; frames: number; percent: number; elapsedMs: number; etaMs: number | null; fps: number };
export type ExportOptions = {
  store: ProjectStore; doc: ProjectDocument; title?: string; filename?: string; resolution?: Resolution; bitrate?: number; range?: Range;
  /** The container (default mp4); webm takes the WebM path (webm.ts). */
  format?: Container;
  handle?: WritableHandle | null; signal?: AbortSignal; onProgress?: (p: Progress) => void;
  /** The audio stage; default T13's limited mix (exportMix). close() is called when the run ends. */
  audio?: AudioStage & { release?(keep: Set<string>): void; close?(): void };
  storage?: SinkOptions['storage']; forceWasm?: boolean; maxDecoders?: number;
  /** false skips the remux fast path (default: taken when eligible). */
  remux?: boolean;
  /** Test only (T16 R28): called synchronously just before and just after each composite() of the frame loop, and right after
   *  a WebGPU frame's one-task wait (O10). No product caller passes it. */
  onDrawCheckpoint?: (c: DrawCheckpoint) => void;
};
/** One frame-loop checkpoint: the stage, the zero-based frame index, whether this draw is the O10 redraw, the device losses
 *  counted so far, and the backend of the last effect frame. */
export type DrawCheckpoint = { stage: 'composite-start' | 'composite-end' | 'post-yield'; frame: number; redraw: boolean; losses: number; backend: ReturnType<typeof effectsBackend> };
export type ExportStats = {
  path: 'encode' | 'remux'; remuxSkipped: string | null; maxEncodeQueue: number; encodeWaits: number; heapPeakBytes: number | null;
  decoders: DecoderStats | null; audioChunks: number; renderMs: number;
  /** Frames drawn again at reduced concurrency after a graphic failed (graphic.ts withGraphicRetry); the MG frame cache's
   *  peak bytes during the export (≤ 64 MB, §1b), null when no graphic rendered. */
  graphicRetries: number; mgCachePeakBytes: number | null;
  /** Frame-loop time per stage, summed over the frames (ms): where an export's time goes. */
  timing: { audioMs: number; sourcesMs: number; compositeMs: number; readbackMs: number; convertMs: number; encodeWaitMs: number };
};
export type ExportResult = {
  blob: Blob; filename: string; sink: SinkKind; sinkName?: string; frames: number; size: Size; fps: number; codec: string; profile: string;
  /** The audio track's codec; null when the timeline has no video or audio item (no audio track). */
  audioCodec: 'aac' | 'opus' | null; messages: string[]; repaired: string[]; notRendered: (Pending & { firstMs: number })[]; stats: ExportStats;
};

/** The download name: the given name or the project title (findings §7), never empty, with the container's extension
 *  (.mp4, or .webm for WebM); a trailing .mp4 or .webm on the typed name is dropped first, so the name carries only the container
 *  actually written (review r1 F8, D26 default). */
export function exportFilename(name: string | undefined, title: string | undefined, container: Container = 'mp4') {
  const base = (name?.trim() || title || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').trim().replace(/\.(?:mp4|webm)$/i, '') || 'Untitled';
  return `${base}.${container}`;
}
const waitFor = (target: EventTarget, type: string, ms: number) => new Promise<void>(r => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); target.removeEventListener(type, done); r(); }
  target.addEventListener(type, done, { once: true });
});
/** One task later (a message, not a clamped timer): a device loss settled meanwhile has been counted. */
const nextTask = () => new Promise<void>(r => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(null); });
export const encoderError = (e: { name?: string; message: string }, at = '') => new ExportError(isReclaimed(e) ? 'CODEC_RECLAIMED' : 'ENCODE_ERROR', `VideoEncoder error${at}: ${e.message}`);
const heap = () => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? null;
export const audioFailure = (e: unknown) => {
  const code = (e as { code?: unknown })?.code;
  if ((e as { name?: string })?.name === 'AbortError' || code === 'USER_CANCELLED' || code === 'SUPERSEDED' || code === 'WORKSPACE_FILE_MISSING') return e;
  const message = (e as Error)?.message ?? String(e);
  // The audio stage runs ahead of the video, so it opens a source first: a video item's bytes no demuxer reads come back
  // as UNSUPPORTED_INPUT (export/audio.ts), as on the video path, not an audio failure.
  if (code === 'UNSUPPORTED_INPUT') return new ExportError('UNSUPPORTED_INPUT', message);
  return new ExportError('AUDIO_FAILED', `Audio mix failed: ${message}`);
};
/** The range of the audio-stage call that starts at pcmStart (feedAudio). A range export passes `after`, the export frames
 *  after this call, in every call; a whole-timeline export passes none. */
export function stageRange(baseMs: number, pcmStart: number, totalAudio: number, chunkFrames: number, ranged: boolean): { startMs: number; frames: number; after?: number } {
  const frames = Math.min(chunkFrames, totalAudio - pcmStart), startMs = baseMs + pcmStart / SAMPLE_RATE * 1000;
  return ranged ? { startMs, frames, after: totalAudio - pcmStart - frames } : { startMs, frames };
}
/** T44: in the T44 test browser (Chromium headless shell 156.0.8078.4) on Windows, the AAC encoder's flush fails while fewer
 *  than 2048 samples (two AAC packets) have entered it (Chromium media/gpu/windows/mf_audio_encoder.cc, kMinSamplesForFlush).
 *  Chromium commit c4bfcb0c, first landed in 157, adds the same silence inside the browser. An AAC export of 1025 to 2047
 *  samples gets silence after its last sample up to 2048: it has two packets either way, so its audio end (A14) does not change.
 *  The silence goes in the same AudioSample as the last samples (feedAudio), so the encoder gets one input of 2048: in that
 *  file at 156.0.8078.4, Flush counts only the inputs the encoder has taken, and a separate silence input can still be queued.
 *  T46: an AAC export of 1 to 1024 samples has its own encoder run (short-aac.ts), because two packets would break A14. */
export { AAC_FLUSH_SAMPLES, AAC_FRAME };
export const aacPadding = (total: number) => total > AAC_FRAME && total < AAC_FLUSH_SAMPLES ? AAC_FLUSH_SAMPLES - total : 0;

/** Runs one export to the first sink that takes it (handle → OPFS → memory) and returns the file. */
export async function runExport(o: ExportOptions): Promise<ExportResult> {
  const t0 = performance.now(), signal = o.signal;
  signal?.throwIfAborted();
  const { doc, plan, repaired } = prepare(o.doc, o.range);
  const assets = await precheck(o.store, doc);
  signal?.throwIfAborted();
  const format = o.format ?? 'mp4';
  const size = outputSize(doc, o.resolution), fps = plan.fps, durationS = plan.count / fps, bitrate = o.bitrate ?? DEFAULT_BITRATE;
  const filename = exportFilename(o.filename, o.title), messages: string[] = [];
  if (repaired.length) messages.push(`Trims of ${repaired.join(', ')} were clamped into their source before the export.`);
  if (!(plan.count > 0)) throw new ExportError('CLIENT_BUG', 'The export has no frames (empty composition).');
  // T05: every text's faces load before the first frame; a family that is not available or a face that cannot load fails
  // the export with its FONT_* code (never a silent fallback). An on-demand CJK font that cannot load is a message only.
  try { messages.push(...await loadTextFonts(doc, o.range), ...await loadCaptionFonts(doc, o.range)); } catch (e) {
    const code = (e as { code?: unknown })?.code;
    throw typeof code === 'string' && code.startsWith('FONT_') ? new ExportError(code, (e as Error).message) : e;
  }
  signal?.throwIfAborted();
  const stats: ExportStats = { path: 'encode', remuxSkipped: null, maxEncodeQueue: 0, encodeWaits: 0, heapPeakBytes: heap(), decoders: null, audioChunks: 0, renderMs: 0,
    graphicRetries: 0, mgCachePeakBytes: null, timing: { audioMs: 0, sourcesMs: 0, compositeMs: 0, readbackMs: 0, convertMs: 0, encodeWaitMs: 0 } };

  // ---- Remux fast path (MP4 only: it copies the source's H.264 and AAC).
  if (format !== 'mp4') stats.remuxSkipped = 'WebM output is always encoded';
  else if (o.remux !== false) {
    const c = remuxCandidate(doc, plan, size, id => assets.get(id), !!o.range);
    if ('item' in c) {
      const blob = (await resolveSource(o.store, c.item, 'export')).blob, tracks = await remuxTracks(blob, fps);
      if (tracks) return remux(o, { blob, tracks, size, fps, filename, messages, repaired, stats, t0, frames: plan.count, bitrate, durationS, asset: assets.get(String(c.item.metadata?.assetId))! });
      stats.remuxSkipped = 'the source tracks do not start together or differ in length';
    } else stats.remuxSkipped = c.reason;
  }

  // ---- Codecs, sink, output.
  let negotiated;
  try { negotiated = await negotiateOutput(format, { width: size.width, height: size.height, fps, bitrate }); }
  catch (e) { throw new ExportError('ENCODE_ERROR', (e as Error).message); }
  messages.push(...negotiated.messages);
  const withAudio = hasAudioStream(doc);
  const audio = withAudio ? await negotiateContainerAudio(negotiated.container, exportFaults.noAac ? async () => false : audioSupported) : null;
  if (withAudio && !audio) throw new ExportError('AUDIO_FAILED', `AudioEncoder: neither AAC-LC nor Opus ${AUDIO.sampleRate / 1000} kHz stereo is supported by this browser.`);
  if (audio?.message) messages.push(audio.message);
  const decoders = new ExportDecoders(o.forceWasm, o.maxDecoders, o.signal);
  stats.decoders = decoders.stats;
  const mix = o.audio ?? exportMix(o.store, assets, { forceWasm: o.forceWasm });

  let sink: Sink | null = null, output: Output | null = null;
  let encoder: VideoEncoder | null = null, encodeError: Error | null = null, muxError: unknown = null;
  let mux: Promise<void> = Promise.resolve(), muxPending = 0;
  try {
    // The sink and the output are opened inside the try, so a failure while setting them up still releases the file.
    sink = await openSink({ handle: o.handle, estimate: estimateBytes(bitrate, durationS), storage: o.storage });
    messages.push(sink.message);
    output = new Output({ format: outputFormat(negotiated.container, sink.fastStart, finalizeFault()), target: sink.target });
    const videoSource = new EncodedVideoPacketSource(negotiated.packet);
    output.addVideoTrack(videoSource, { frameRate: fps });
    const totalAudio = Math.round(durationS * SAMPLE_RATE);
    const shortSource = isShortAac(audio?.codec, totalAudio) ? new EncodedAudioPacketSource('aac') : null;
    const audioSource = audio && !shortSource ? new AudioSampleSource({ codec: audio.codec, bitrate: AUDIO.bitrate, onEncodedPacket: audio.codec === 'opus' ? opusEnd(totalAudio) : undefined }) : null;
    if (shortSource) output.addAudioTrack(shortSource);
    if (audioSource) output.addAudioTrack(audioSource);
    setupFault();
    await output.start(); startFault();
    // D47: one warm-up frame before frame 0 so software encodes hold the colour on frames 0–2 (prime.ts).
    encoder = primedEncoder({
      output: (chunk, meta) => {
        const data = new Uint8Array(chunk.byteLength); chunk.copyTo(data);
        const k = Math.round(chunk.timestamp * fps / 1e6), packet = new EncodedPacket(data, chunk.type, k / fps, 1 / fps);
        // The MP4 colour box is written from the decoder config: the frames are BT.709 limited range (i420.ts).
        const m = meta?.decoderConfig ? { ...meta, decoderConfig: { ...meta.decoderConfig, colorSpace: BT709 } } : meta;
        muxPending++;
        mux = mux.then(() => videoSource.add(packet, m)).catch(e => { muxError ??= e; }).finally(() => { muxPending--; });
      },
      error: e => { encodeError ??= encoderError(e); },
    });
    encoder.configure(negotiated.config);

    // ---- Audio, about 1 s ahead of the video. A range export's calls pass `after`, so the final flush feeds silence past the range end.
    const chunkFrames = durationS > CHUNKED_ABOVE_S ? CHUNK_S * SAMPLE_RATE : totalAudio;
    // T44: an AAC export of 1025 to 2047 samples gets silence up to AAC_FLUSH_SAMPLES in the piece that ends at totalAudio (aacPadding).
    const pad = audio?.codec === 'aac' ? aacPadding(totalAudio) : 0;
    const baseMs = planTime(plan, plan.first);
    let pcm: Pcm | null = null, pcmStart = 0, audioDone = 0;
    const feedAudio = async (until: number) => {
      if (!audioSource && !shortSource) return;
      while (audioDone < Math.min(until, totalAudio)) {
        if (!pcm || audioDone >= pcmStart + pcm.data[0].length) {
          pcmStart = audioDone;
          const range = stageRange(baseMs, pcmStart, totalAudio, chunkFrames, !!o.range), endMs = baseMs + (pcmStart + range.frames) / SAMPLE_RATE * 1000;
          try { pcm = await mix(doc, range); } catch (e) { throw audioFailure(e); }
          stats.audioChunks++;
          mix.release?.(new Set(withCellItems(doc.items).filter(i => i.display.to > endMs).map(i => String(i.metadata?.assetId))));
        }
        if (shortSource) {
          // T46: the whole audio (at most 1024 samples) is this one piece.
          try { const { packet, meta } = await encodeShortAac(pcm.data); await shortSource.add(packet, meta); } catch (e) { throw audioFailure(e); }
          audioDone = totalAudio;
          return;
        }
        const off = audioDone - pcmStart, n = Math.min(SAMPLE_RATE, pcm.data[0].length - off), len = n + (audioDone + n === totalAudio ? pad : 0), planar = new Float32Array(len * 2);
        planar.set(pcm.data[0].subarray(off, off + n)); planar.set(pcm.data[1].subarray(off, off + n), len);
        const sample = new AudioSample({ data: planar, format: 'f32-planar', numberOfChannels: 2, sampleRate: SAMPLE_RATE, timestamp: audioDone / SAMPLE_RATE });
        try { await audioSource!.add(sample); } catch (e) { throw audioFailure(e); } finally { sample.close(); }
        audioDone += n;
      }
    };

    // ---- Frame loop.
    await graphicCacheCounter.start();
    const canvas = new OffscreenCanvas(size.width, size.height), ctx = canvas.getContext('2d', { willReadFrequently: true })!;
    const i420 = new Uint8Array(size.width * size.height * 3 / 2), keyEvery = Math.max(1, Math.round(KEYFRAME_S * fps));
    const skipGuard = skipGuardFor(negotiated.packet, size.width, size.height);
    const notRendered = new Map<string, Pending & { firstMs: number }>();
    const refs = new Map<string, Promise<VideoRef>>();
    const videoItems = withCellItems(exportedItems(doc)).filter(i => i.type === 'video').map(item => ({ item, key: keyOf(item) }));
    const refOf = (item: RecordData, key = keyOf(item)) => {
      let r = refs.get(key);
      if (!r) { r = videoRef(o.store, item, assets.get(String(item.metadata?.assetId)), key); refs.set(key, r); r.catch(() => refs.delete(key)); }
      return r;
    };
    for (let n = plan.first; n < plan.first + plan.count; n++) {
      signal?.throwIfAborted();
      if (encodeError) throw encodeError;
      if (muxError) throw muxError;
      const k = n - plan.first, t = planTime(plan, n), ts = encodedTime(plan, n), time = stats.timing;
      let mark = performance.now();
      const lap = (key: keyof ExportStats['timing']) => { const now = performance.now(); time[key] += now - mark; mark = now; };
      await feedAudio(Math.ceil((ts + 1 + 1 / fps) * SAMPLE_RATE));
      lap('audioMs');
      const { draws, pending } = framePlan(doc, t, size);
      for (const p of pending) { const id = `${p.itemId}|${p.what}`; if (!notRendered.has(id)) notRendered.set(id, { ...p, firstMs: t }); }
      // Decoders: keep the sources due within the prefetch window, end the rest, open one upcoming source early.
      const current = new Set(videoDraws(draws).map(d => drawKey(d, draws))), needed = new Set(current);
      let upcoming: { item: RecordData; key: string } | undefined;
      for (const v of videoItems) {
        if (v.item.display.to <= t || v.item.display.from >= t + PREFETCH_S * 1000) continue;
        needed.add(v.key);
        if (!current.has(v.key) && v.item.display.from > t && !upcoming) upcoming = v;
      }
      decoders.retain(needed);
      if (upcoming && decoders.hasRoom && !decoders.isOpen(upcoming.key)) {
        const u = upcoming.item;
        void refOf(u).then(ref => decoders.frame(ref.ref, sourceTime(u, 0), current)).catch(() => undefined);
      }
      // The transition key is the draw's own item's; a layout's cells (T07) keep their own keys.
      const owned: ImageBitmap[] = [];
      try {
        const source = (d: Draw) => drawSource(o.store, d, item => refOf(item, item === d.item ? drawKey(d, draws) : undefined), decoders, current, assets.get(String(d.item.metadata?.assetId)), owned);
        const sources = await withGraphicRetry(single => single ? oneAtATime(draws, source) : settledSources(draws.map(source)), () => stats.graphicRetries++);
        lap('sourcesMs');
        // T12 (part 5 §54.10): the export waits for a smart mask's frame and fails rather than write the item unmasked.
        try { await readyMasks(draws); } catch (e) { throw new ExportError('WORKSPACE_FILE_MISSING', `Smart mask frame unavailable: ${(e as Error).message}`); }
        // An effect failure fails the export rather than writing a file without the item (§12). O10: a WebGPU frame waits one
        // task; a loss reported meanwhile draws it once more (WebGL2 by then), a second loss fails it (D26: never a blank frame).
        for (let again = false; ; again = true) {
          const losses = effectsDeviceLosses();
          o.onDrawCheckpoint?.({ stage: 'composite-start', frame: k, redraw: again, losses, backend: effectsBackend() });
          const failed = composite(ctx, draws, sources, size, 'black');
          o.onDrawCheckpoint?.({ stage: 'composite-end', frame: k, redraw: again, losses: effectsDeviceLosses(), backend: effectsBackend() });
          if (failed.length) throw new ExportError(failed[0].code ?? 'CLIENT_BUG', `${failed[0].message ?? failed[0].what} (item ${failed[0].itemId})`);
          if (effectsBackend() !== 'webgpu') break;
          await nextTask();
          o.onDrawCheckpoint?.({ stage: 'post-yield', frame: k, redraw: again, losses: effectsDeviceLosses(), backend: effectsBackend() });
          if (effectsDeviceLosses() === losses) break;
          if (again) throw new ExportError('WEBGL_UNSUPPORTED', `The GPU device was lost again while frame ${n} was redrawn.`);
        }
      } finally { for (const bitmap of owned) bitmap.close(); }
      decoders.sweep();
      lap('compositeMs');
      const image = ctx.getImageData(0, 0, size.width, size.height);
      lap('readbackMs');
      rgbaToI420(image.data, size.width, size.height, i420);
      // T43 (skip-guard.ts): H.264 only. The warm-up frame copies this frame 0, which is a key frame, so it is never nudged.
      skipGuard?.(i420, k % keyEvery === 0);
      const frame = new VideoFrame(i420, { format: 'I420', codedWidth: size.width, codedHeight: size.height, timestamp: Math.round(ts * 1e6), duration: Math.round(1e6 / fps), colorSpace: BT709 });
      lap('convertMs');
      while (!exportFaults.noBackpressure && encoder.encodeQueueSize >= MAX_ENCODE_QUEUE && !encodeError) { stats.encodeWaits++; await waitFor(encoder, 'dequeue', 250); }
      lap('encodeWaitMs');
      if (encodeError) { frame.close(); throw encodeError; }
      encoder.encode(frame, { keyFrame: k % keyEvery === 0 });
      frame.close();
      stats.maxEncodeQueue = Math.max(stats.maxEncodeQueue, encoder.encodeQueueSize);
      if (muxPending > MAX_MUX_PENDING) await mux;
      if (k % 30 === 0) { const h = heap(); if (h !== null) stats.heapPeakBytes = Math.max(stats.heapPeakBytes ?? 0, h); }
      if ((k + 1) % PROGRESS_EVERY === 0 || k + 1 === plan.count) progress(o, 'render', k + 1, plan.count, t0);
    }

    stats.mgCachePeakBytes = await graphicCacheCounter.peak();
    // ---- Finish: flush the encoder, close the sources, write the index, close the file. Review r1 F2: the abort is checked once
    // more after the last frame and after the file is closed, so a cancel or a supersede during the finish still ends the job.
    signal?.throwIfAborted();
    progress(o, 'finalize', plan.count, plan.count, t0);
    try { await encoder.flush(); } catch (e) { throw encodeError ?? encoderError(e as Error, ' during flush'); }
    await mux;
    if (encodeError) throw encodeError;
    if (muxError) throw muxError;
    await feedAudio(totalAudio);
    encoder.close(); encoder = null;
    videoSource.close(); audioSource?.close(); shortSource?.close();
    await output.finalize();
    const file = await sink.finish();
    await abortedAfterFinish(file, signal);
    stats.renderMs = performance.now() - t0;
    const h = heap(); if (h !== null) stats.heapPeakBytes = Math.max(stats.heapPeakBytes ?? 0, h);
    return {
      blob: typedBlob(file.blob, negotiated.container), filename: exportFilename(o.filename, o.title, negotiated.container), sink: file.kind, sinkName: file.name,
      frames: plan.count, size, fps, codec: negotiated.config.codec, profile: negotiated.profile,
      audioCodec: audio?.codec ?? null, messages, repaired, notRendered: [...notRendered.values()], stats,
    };
  } catch (e) {
    if (encoder && encoder.state !== 'closed') try { encoder.close(); } catch { /* already closed */ }
    await abandon(o, e, output, sink);
    throw e;
  } finally {
    decoders.closeAll();
    mix.close?.();
  }
}
/** Review r1 F2: a cancel or a supersede that landed while the file was finished still ends the job, and the finished OPFS file
 *  goes with it (a picked file is the user's; memory holds nothing). */
async function abortedAfterFinish(file: SinkResult, signal?: AbortSignal) {
  if (!signal?.aborted) return;
  if (file.kind === 'opfs' && file.name) await removeExportFile(file.name).catch(() => undefined);
  signal.throwIfAborted();
}
/** Test hook exportFaults.failSetup: a failure after the sink and the output are set up, before the output starts. */
function setupFault() { if (exportFaults.failSetup) throw new ExportError('CLIENT_BUG', 'Test fault: export setup failed (exportFaults.failSetup).'); }
/** Test hook exportFaults.failStart: a failure once output.start() has taken the writer lock (audit F10). */
function startFault() { if (exportFaults.failStart) throw new ExportError('CLIENT_BUG', 'Test fault: export start failed (exportFaults.failStart).'); }
/** Test hook exportFaults.failFinalize: a failure inside output.finalize(), from the muxer's onMoov once the moov box is written,
 *  before mediabunny's finally closes the targets (audit F1, R2). onMoov is passed only while the hook is on. */
function finalizeFault(): { onMoov?: () => never } {
  return exportFaults.failFinalize ? { onMoov: () => { throw new ExportError('CLIENT_BUG', 'Test fault: export finalize failed (exportFaults.failFinalize).'); } } : {};
}
/** Audit F1/F10: releases the sink after a failure or a stop, for both paths. The writable is aborted on every path, so a partial
 *  file is never committed. The output is cancelled after the abort (its close, a no-op, commits nothing), and only once start()
 *  was entered: mediabunny leaves 'pending' synchronously in start(), before it takes the writer lock. Stopped (cancel, supersede):
 *  the OPFS entry is removed too; on a failure its 0-byte entry stays for the sweep. A picked file handle is never removed. */
async function abandon(o: ExportOptions, e: unknown, output: Output | null, sink: Sink | null) {
  const code = (e as { code?: unknown })?.code, stopped = !!o.signal?.aborted || code === 'USER_CANCELLED' || code === 'SUPERSEDED';
  await sink?.abort(stopped);
  if (output && output.state !== 'pending') await output.cancel().catch(() => undefined);
}

type VideoRef = { ref: { key: string; blob: Blob; rotation: 0 | 90 | 180 | 270; stackedAlpha: boolean }; fit: Size | null };
/** The video draws of a frame, a layout's video cells included (T07). */
const videoDraws = (draws: Draw[]): Draw[] => draws.flatMap(d => d.kind === 'video' ? [d] : (d.layout?.cells ?? []).flatMap(c => c.media?.draw.kind === 'video' ? [c.media.draw] : []));
/** The export's decoder key for an item: the asset's original, merged when stacked alpha (T15's mediaKey with 'original'). */
const keyOf = (item: RecordData) => `${item.metadata?.assetId}:original${isStackedAlpha(item) ? ':stacked' : ''}`;
/** T11 (performance fix): the incoming side of a transition pair whose outgoing side reads the same source gets its own
 *  decoder (key + ':to'), so one worker does not seek back and forth between the two source times on every frame. */
export const drawKey = (d: Draw, draws: Draw[]) => {
  const key = keyOf(d.item), tag = d.transition;
  return tag?.role === 'to' && draws.some(o => o.transition?.id === tag.id && o.transition.role === 'from' && keyOf(o.item) === key) ? `${key}:to` : key;
};
async function videoRef(store: ProjectStore, item: RecordData, asset: Asset | undefined, key: string): Promise<VideoRef> {
  const s = await resolveSource(store, item, 'export'), v = asset?.media?.video, stacked = isStackedAlpha(item);
  const w = v?.displayWidth ?? s.width, h = v?.displayHeight ?? s.height;
  return { ref: { key, blob: s.blob, rotation: (v?.rotation ?? 0) as 0 | 90 | 180 | 270, stackedAlpha: stacked }, fit: w && h ? { width: stacked ? w >> 1 : w, height: h } : null };
}
/** The draw kinds whose picture is T15's capture picture (render/sources.ts picture): images (the original bitmap, grey
 *  when it cannot be read), T08's motion graphics (capture's retry rule), T06's shapes and T05's texts (no source: the
 *  compositor draws them; a text's fonts are loaded before the frame loop); T07's layouts take each cell's picture by these
 *  rules (video cells from the export decoders). A kind added to Draw fails the typecheck here until it is listed. List a
 *  kind only once
 *  render/sources.ts picture() has a branch for it: otherwise picture() treats it as a video (T15's preview resolver,
 *  grey on failure). */
const PICTURE_KINDS: Record<Exclude<Draw['kind'], 'video'>, true> = { image: true, motionGraphic: true, shape: true, text: true, layout: true, caption: true };
/** One draw's picture. Video: the export decoders; a decode failure fails the export (§12 DECODE_ERROR and the rest), it
 *  is never drawn grey. A motion graphic that still fails throws MG_RENDER_FAILED with T08's text naming it; the frame loop
 *  then draws the frame once more at reduced concurrency before it fails the export (graphic.ts withGraphicRetry).
 *  owned receives fresh graphic bitmaps, including layout cells: the frame closes them after composition or failure.
 *  A kind the export does not know fails it as CLIENT_BUG, never as a video decode. */
export async function drawSource(store: ProjectStore, d: Draw, refOf: (i: RecordData) => Promise<VideoRef>, decoders: ExportDecoders, current: Set<string>, asset: Asset | undefined, owned: ImageBitmap[] = []): Promise<Source> {
  if (d.kind === 'video') {
    const r = await refOf(d.item), f = await decoders.frame(r.ref, d.sourceMs, current);
    return { image: f.bitmap, width: r.fit?.width ?? f.width, height: r.fit?.height ?? f.height };
  }
  if (PICTURE_KINDS[d.kind] !== true) throw new ExportError('CLIENT_BUG', `The export cannot draw item ${d.item.id}: draw kind '${d.kind}' is not supported by the export.`);
  if (d.kind === 'layout') return { cells: await settledSources((d.layout?.cells ?? []).map(c => c.media ? drawSource(store, c.media.draw, refOf, decoders, current, undefined, owned) : Promise.resolve(null))) };
  const s = d.kind === 'motionGraphic' ? await graphicPicture(store, d, 'capture', graphicBitmap) : await picture(store, d, asset, 'capture');
  if (s !== null && s !== 'failed' && 'error' in s) throw new ExportError('MG_RENDER_FAILED', s.error);
  if (d.kind === 'motionGraphic' && s && s !== 'failed' && 'image' in s) owned.push(s.image as ImageBitmap);
  return s;
}
/** Await siblings before throwing: a late graphic must be owned before the frame's finally closes its bitmaps. */
async function settledSources(sources: Promise<Source>[]): Promise<Source[]> {
  const results = await Promise.allSettled(sources), failure = results.find(r => r.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
  return results.map(r => (r as PromiseFulfilledResult<Source>).value);
}
function progress(o: ExportOptions, phase: Progress['phase'], frame: number, frames: number, t0: number) {
  if (!o.onProgress) return;
  const elapsedMs = performance.now() - t0, done = frame / frames;
  o.onProgress({ phase, frame, frames, percent: Math.round(done * 1000) / 10, elapsedMs, etaMs: done > 0 ? elapsedMs / done * (1 - done) : null, fps: frame / (elapsedMs / 1000) });
}

type RemuxInput = {
  blob: Blob; tracks: NonNullable<Awaited<ReturnType<typeof remuxTracks>>>; size: Size; fps: number; filename: string; messages: string[]; repaired: string[];
  stats: ExportStats; t0: number; frames: number; bitrate: number; durationS: number; asset: Asset;
};
/** The remux run. Exported for the tests: it reports and the integrity check expects the video packets it copied, not plan.count,
 *  which counts audio that runs past the last frame (T16 W10b, review r1 F1). */
export async function remux(o: ExportOptions, r: RemuxInput): Promise<ExportResult> {
  r.stats.path = 'remux';
  let sink: Sink | null = null, output: Output | null = null;
  try {
    sink = await openSink({ handle: o.handle, estimate: r.blob.size * 1.1, storage: o.storage });
    r.messages.push(sink.message, 'The timeline is one unedited clip: its video and audio were copied without re-encoding.');
    output = new Output({ format: new Mp4OutputFormat({ fastStart: sink.fastStart }), target: sink.target });
    output.addVideoTrack(r.tracks.video, { frameRate: r.fps });
    output.addAudioTrack(r.tracks.audio);
    setupFault();
    await output.start();
    const copied = await r.tracks.copy(n => { if (n % PROGRESS_EVERY === 0) progress(o, 'remux', Math.min(n, r.frames), r.frames, r.t0); }, o.signal);
    o.signal?.throwIfAborted();
    progress(o, 'finalize', r.frames, r.frames, r.t0);
    await output.finalize();
    const file = await sink.finish();
    await abortedAfterFinish(file, o.signal);
    r.stats.renderMs = performance.now() - r.t0;
    return {
      blob: file.blob, filename: r.filename, sink: file.kind, sinkName: file.name, frames: copied, size: r.size, fps: r.fps,
      codec: r.asset.media?.video?.codecString ?? 'avc', profile: 'source', audioCodec: 'aac', messages: r.messages, repaired: r.repaired, notRendered: [], stats: r.stats,
    };
  } catch (e) {
    await abandon(o, e, output, sink);
    throw e;
  } finally {
    r.tracks.dispose();
  }
}
