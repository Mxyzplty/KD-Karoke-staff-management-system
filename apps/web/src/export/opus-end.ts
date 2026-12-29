// SPDX-License-Identifier: AGPL-3.0-only
// T16: the end of an export's Opus sound. An Opus packet is 20 ms, and the encoder fills the last one with silence, so the track could
// end up to 26 ms after the picture: more than the one frame that is allowed (Q-F) at 60 fps. Here the last packet gets the duration
// that is left up to the end of the sound, as Opus in ISOBMFF 0.6.8, 4.3.4 says. Its data stays whole and no packet is dropped.
// The sound sits behind the encoder's lead-in (PreSkip, 312 samples in Chromium), so it ends at samples + PreSkip in the track, 6.5 ms
// after the picture. The start of the track is unchanged.
import type { EncodedPacket } from 'mediabunny';
import { AUDIO } from './probe';

type Description = NonNullable<AudioDecoderConfig['description']>;
/** PreSkip of an OpusHead (RFC 7845, 5.1: 16 bits, little-endian, at byte 10), in samples at 48 kHz. */
const preSkip = (d: Description) => (ArrayBuffer.isView(d) ? new DataView(d.buffer, d.byteOffset, d.byteLength) : new DataView(d)).getUint16(10, true);

/** An onEncodedPacket for Mediabunny's AudioSampleSource (Opus, 48 kHz) that is fed `samples` samples from time 0. It shortens the packet
 *  in which the sound ends. A packet after that one keeps its 20 ms (never 0), and without an OpusHead nothing changes.
 *  It writes EncodedPacket's readonly duration: Mediabunny 1.62.1 hands this same object to the muxer right after the callback
 *  (media-source.ts, AudioEncoderWrapper) and has no option for it. tests/t16-opus-end.test.ts M1 turns red if an upgrade changes that. */
export function opusEnd(samples: number) {
  let end: number | null = null;
  return (packet: EncodedPacket, meta: EncodedAudioChunkMetadata | undefined) => {
    const head = meta?.decoderConfig?.description;
    if (head) end = samples + preSkip(head);
    if (end === null) return;
    const left = end - Math.round(packet.timestamp * AUDIO.sampleRate);
    if (left > 0 && left < Math.round(packet.duration * AUDIO.sampleRate)) (packet as { duration: number }).duration = left / AUDIO.sampleRate;
  };
}
