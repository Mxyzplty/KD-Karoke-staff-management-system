// SPDX-License-Identifier: AGPL-3.0-only
// The media worker: thumbnails, waveforms, proxies and the WASM probe run off the main thread; T19 adds the analysis
// inputs (display frames, 16 kHz PCM, native-rate mono PCM for beats) and clip ranges; T34 the TIFF/HEIC still decode.
import { MEDIA_CODES } from './codes';
import { analysisAudio, analysisFrames, analysisPcm, cutRange, makeProxy, makeThumbnails, makeWaveform, softwareImage } from './work';
import type { MediaInfo } from './probe';

export type WorkerRequest = { op: 'thumbnails' | 'waveform' | 'proxy' | 'frames' | 'pcm' | 'audio' | 'clip' | 'image'; blob: Blob; info: MediaInfo; forceWasm?: boolean; times?: number[]; box?: number; range?: [number, number]; orientation?: number };
self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const { op, blob, info, forceWasm, times, box, range, orientation } = event.data;
  try {
    const result = op === 'image' ? await createImageBitmap(await softwareImage(blob, orientation ?? 1)) : op === 'thumbnails' ? await makeThumbnails(blob, info, { forceWasm }) : op === 'waveform' ? await makeWaveform(blob, { forceWasm })
      : op === 'frames' ? await analysisFrames(blob, info, times ?? [], box ?? 768, { forceWasm }) : op === 'pcm' ? await analysisPcm(blob, { forceWasm })
      : op === 'audio' ? await analysisAudio(blob, { forceWasm }) : op === 'clip' ? await cutRange(blob, range![0], range![1]) : await makeProxy(blob, info, { forceWasm });
    const transfer = op === 'waveform' ? [(result as { peaks: Float32Array }).peaks.buffer] : op === 'frames' ? (result as { data: Uint8ClampedArray }[]).map(f => f.data.buffer)
      : op === 'pcm' ? [(result as Float32Array).buffer] : op === 'audio' ? [(result as { data: Float32Array[] }).data[0].buffer] : op === 'image' ? [result as ImageBitmap] : [];
    (self as unknown as Worker).postMessage({ ok: true, result }, transfer as Transferable[]);
  } catch (e) {
    const error = e as { code?: string; message?: string; category?: string; recovery?: string };
    // An image decode posts only a media code: runWorker makes a MediaError of any code and throws on another (a DOMException's
    // number, an errno name); without one the main thread names it DECODE_ERROR, as the main-thread decode did (render/sources.ts failure()).
    const code = op === 'image' && !(typeof error?.code === 'string' && Object.hasOwn(MEDIA_CODES, error.code)) ? undefined : error?.code;
    (self as unknown as Worker).postMessage({ ok: false, error: { code, message: error?.message ?? String(e), category: error?.category, recovery: error?.recovery } });
  }
};
