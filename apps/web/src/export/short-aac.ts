// SPDX-License-Identifier: AGPL-3.0-only
// T46: the audio of an AAC export of 1 to 1024 samples (one frame at 47 fps or more). The browser's AAC encoder needs 2048 samples
// before its flush (pipeline.ts aacPadding, T44), but the two packets that come out last 42.7 ms, past A14's 21.4 ms. So these
// exports run their own AudioEncoder instead of Mediabunny's AudioSampleSource: one input of 2048 samples, the content first and
// then silence, and only the first packet goes into the file (audio end 21.333 ms; Author item 100). Measured on 23 Dec 2026
// with the Windows encoder (ffmpeg's aac_mf), 800 and 960 samples: no start delay, and the dropped packet holds only silence.
// Other encoders are not measured (macOS, for example); one with a start delay would lose sound here.
import { EncodedPacket } from 'mediabunny';
import { AUDIO } from './probe';

/** One AAC packet, and the samples the encoder needs before a flush (T44). */
export const AAC_FRAME = 1024, AAC_FLUSH_SAMPLES = 2 * AAC_FRAME;
export type AudioEncoderClass = new (init: AudioEncoderInit) => AudioEncoder;
export type ShortAac = { packet: EncodedPacket; meta: EncodedAudioChunkMetadata | undefined };
type Description = NonNullable<AudioDecoderConfig['description']>;

/** True when an export's audio takes this path: AAC with 1 to 1024 samples. */
export const isShortAac = (codec: 'aac' | 'opus' | undefined, samples: number) => codec === 'aac' && samples >= 1 && samples <= AAC_FRAME;

/** The AudioSpecificConfig: the encoder's own, or AAC-LC 48 kHz stereo (0x11 0x90) when it is missing, shorter than 2 bytes, or has
 *  object type 0 (its top 5 bits), which includes an ES descriptor (first byte 0x03). Close to Mediabunny's rule for its own encoder:
 *  from an ES descriptor Mediabunny first takes the config out, and builds its own only if that fails. For AAC-LC 48 kHz stereo the
 *  result is the same. */
export function aacDescription(d: Description | undefined): Description {
  if (d && d.byteLength >= 2) {
    const first = ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, 1)[0] : new Uint8Array(d, 0, 1)[0];
    if (first >> 3 !== 0) return d;
  }
  return new Uint8Array([0x11, 0x90]);
}

/** Encodes the content (two channels, at most 1024 samples each) and returns the first packet at 0 s with its metadata. The packet is
 *  kept by output order, not by timestamp (prime.ts, review r1). Rejects on an encoder error or when no packet comes out. */
export async function encodeShortAac(data: readonly Float32Array[], Encoder: AudioEncoderClass = AudioEncoder): Promise<ShortAac> {
  const planar = new Float32Array(AAC_FLUSH_SAMPLES * 2), kept: ShortAac[] = [], errors: Error[] = [];
  planar.set(data[0]); planar.set(data[1], AAC_FLUSH_SAMPLES);
  const encoder = new Encoder({
    output: (chunk, meta) => {
      if (kept.length) return;
      const bytes = new Uint8Array(chunk.byteLength); chunk.copyTo(bytes);
      const config = meta?.decoderConfig;
      kept.push({
        packet: new EncodedPacket(bytes, chunk.type, 0, AAC_FRAME / AUDIO.sampleRate),
        meta: config ? { ...meta, decoderConfig: { ...config, description: aacDescription(config.description) } } : meta,
      });
    },
    error: e => { errors.push(e); },
  });
  try {
    encoder.configure(AUDIO);
    const input = new AudioData({ data: planar, format: 'f32-planar', numberOfChannels: AUDIO.numberOfChannels, numberOfFrames: AAC_FLUSH_SAMPLES, sampleRate: AUDIO.sampleRate, timestamp: 0 });
    try { encoder.encode(input); } finally { input.close(); }
    await encoder.flush();
    if (errors.length) throw errors[0];
    if (!kept.length) throw new Error('no packet came out.');
    return kept[0];
  } catch (e) {
    // A plain Error: a flush can reject with an AbortError, which audioFailure would pass on as a cancel.
    throw new Error(`AAC encoder: ${(errors[0] ?? (e as Error)).message}`);
  } finally {
    if (encoder.state !== 'closed') encoder.close();
  }
}
