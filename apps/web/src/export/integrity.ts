// SPDX-License-Identifier: AGPL-3.0-only
// Post-encode integrity check (tickets T16, stored G-03): one of two Xapp exports of the same project had a corrupt tail.
// After the file is finished it is read back: the video packet count must equal ceil(duration × fps) and the last group of
// pictures (from the last key frame to the end) must decode to as many frames as it has packets. A failure is thrown as
// ENCODE_ERROR ("The finished video could not be encoded with the chosen settings."), so the job fails and no download is
// offered. Runs in index.ts on the finished result; pipeline.ts is not involved.
import { ALL_FORMATS, BlobSource, EncodedPacketSink, Input } from 'mediabunny';
import type { EncodedPacket } from 'mediabunny';
import { ExportError } from './errors';

/** Decodes a group of pictures (first packet is a key frame) and returns how many frames came out. */
export type DecodeGop = (config: VideoDecoderConfig, packets: EncodedPacket[]) => Promise<number>;

/** The browser's decoder; the tail is decoded in one go (a GOP is at most 5 s, KEYFRAME_S). */
export const decodeGop: DecodeGop = async (config, packets) => {
  let frames = 0, error: unknown = null;
  const decoder = new VideoDecoder({ output: f => { frames++; f.close(); }, error: e => { error = e; } });
  try {
    decoder.configure(config);
    for (const p of packets) decoder.decode(new EncodedVideoChunk({ type: p.type, timestamp: Math.round(p.timestamp * 1e6), duration: Math.round(p.duration * 1e6), data: p.data }));
    await decoder.flush();
  } catch (e) { error ??= e; } finally { if (decoder.state !== 'closed') decoder.close(); }
  if (error) throw error;
  return frames;
};

export type IntegrityExpect = { frames: number; fps: number; durationS?: number; decode?: DecodeGop };

const fail = (detail: string, data?: Record<string, unknown>) => new ExportError('ENCODE_ERROR', `The exported file failed the integrity check: ${detail}`, data);

/** Expected video frames of a timeline: Xapp's no-range count, ceil(duration × fps), no slack (lane R, C l.11166 @15022). */
export const expectedFrames = (durationS: number, fps: number) => Math.ceil(durationS * fps);

/** Throws ENCODE_ERROR when the finished file has the wrong frame count or its last group of pictures does not decode. */
export async function verifyOutput(blob: Blob, expect: IntegrityExpect): Promise<void> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
  try {
    const want = expect.durationS === undefined ? expect.frames : expectedFrames(expect.durationS, expect.fps);
    let track, config: VideoDecoderConfig | null, sink: EncodedPacketSink, count = 0, lastKey: EncodedPacket | null = null;
    try {
      track = await input.getPrimaryVideoTrack();
      if (!track) throw fail('the file has no video track.', { want });
      config = await track.getDecoderConfig();
      // Frame count and last key frame from metadata only: packet data stays on disk, so a 30-minute file costs no memory.
      sink = new EncodedPacketSink(track);
      for await (const p of sink.packets(undefined, undefined, { metadataOnly: true })) { count++; if (p.type === 'key') lastKey = p; }
    } catch (e) {
      throw e instanceof ExportError ? e : fail(`the file could not be read back (${(e as Error).message}).`, { want });
    }
    if (count !== want) throw fail(`it holds ${count} video frames, expected ${want}.`, { got: count, want });
    if (!config || !lastKey) throw fail(!config ? 'the video decoder configuration is missing.' : 'the file has no key frame.', { want });
    // Only the last group of pictures (at most one key-frame interval) is loaded with its data.
    const tail: EncodedPacket[] = [];
    let decoded: number;
    try {
      const first = await sink.getKeyPacket(lastKey.timestamp);
      if (first) for await (const p of sink.packets(first)) tail.push(p);
      decoded = await (expect.decode ?? decodeGop)(config, tail);
    } catch (e) { throw fail(`the last group of pictures (${tail.length} frames) does not decode (${(e as Error).message}).`, { want, tail: tail.length }); }
    if (decoded !== tail.length) throw fail(`the last group of pictures decodes ${decoded} of ${tail.length} frames.`, { want, tail: tail.length, decoded });
  } finally { input.dispose(); }
}
