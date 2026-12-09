// SPDX-License-Identifier: AGPL-3.0-only
// T16 post-encode integrity check (apps/web/src/export/integrity.ts), the parts that need no browser: a fake MP4 of opaque
// length-prefixed packets is read back with a stub decoder (Node has no VideoDecoder). Oracle:
//   "ticket oracle" = T16 / stored G-03: the packet count must equal ceil(duration × fps) and the last GOP must decode in full,
//                     else ENCODE_ERROR
import { describe, expect, it, vi } from 'vitest';
import { BufferTarget, EncodedPacket, EncodedPacketSink, EncodedVideoPacketSource, Mp4OutputFormat, Output } from 'mediabunny';
import { expectedFrames, verifyOutput } from '../apps/web/src/export/integrity';
import type { DecodeGop } from '../apps/web/src/export/integrity';

// A minimal avcC (profile 4d, level 1f, one SPS and one PPS); the packets are opaque bytes in avc (length-prefixed) form.
const AVCC = new Uint8Array([1, 0x4d, 0x40, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x4d, 0x40, 0x1f, 1, 0, 2, 0x68, 0xee]);
const decoderConfig = { codec: 'avc1.4d401f', codedWidth: 64, codedHeight: 36, description: AVCC } as VideoDecoderConfig;
const packet = (bytes: number, t: number, type: 'key' | 'delta') => {
  const data = new Uint8Array(bytes); new DataView(data.buffer).setUint32(0, bytes - 4);
  return new EncodedPacket(data, type, t, 1 / 30);
};
/** An MP4 (moov at the end) of `frames` packets at 30 fps with key frames at the given indices. */
async function fakeMp4(frames: number, keys: number[] = [0, 15]): Promise<Blob> {
  const target = new BufferTarget(), output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target }), video = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(video, { frameRate: 30 });
  await output.start();
  for (let i = 0; i < frames; i++) await video.add(packet(400, i / 30, keys.includes(i) ? 'key' : 'delta'), i === 0 ? { decoderConfig } : undefined);
  video.close();
  await output.finalize();
  return new Blob([target.buffer!], { type: 'video/mp4' });
}
const okDecode = () => {
  const calls: EncodedPacket[][] = [];
  const decode: DecodeGop = async (_c, packets) => { calls.push(packets); return packets.length; };
  return { decode, calls };
};

describe('T16 post-encode integrity check (ticket oracle: T16 / G-03)', () => {
  it('a good 30-frame file with key frames at 0 and 15 passes, and the decoder gets the 15 packets of the last GOP', async () => {
    const blob = await fakeMp4(30), { decode, calls } = okDecode();
    await expect(verifyOutput(blob, { frames: 30, fps: 30, decode })).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(15);
    expect(calls[0][0].type).toBe('key');
    expect(calls[0][0].timestamp).toBeCloseTo(15 / 30, 6);
    expect(calls[0].slice(1).every(p => p.type === 'delta')).toBe(true);
  });

  it('a file with a single key frame at 0 decodes all its packets as the last GOP', async () => {
    const blob = await fakeMp4(30, [0]), { decode, calls } = okDecode();
    await verifyOutput(blob, { frames: 30, fps: 30, decode });
    expect(calls[0]).toHaveLength(30);
  });

  it('a file cut to 60 % of its bytes is ENCODE_ERROR', async () => {
    const blob = await fakeMp4(30), { decode } = okDecode();
    await expect(verifyOutput(blob.slice(0, Math.floor(blob.size * 0.6)), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR' });
  });

  it('a file whose moov is cut off (the last 100 bytes gone) is ENCODE_ERROR', async () => {
    const blob = await fakeMp4(30), { decode } = okDecode();
    await expect(verifyOutput(blob.slice(0, blob.size - 100), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR' });
  });

  it('29 frames while 30 are expected is ENCODE_ERROR naming "expected 30"', async () => {
    const blob = await fakeMp4(29), { decode, calls } = okDecode();
    await expect(verifyOutput(blob, { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR', message: expect.stringContaining('expected 30') });
    expect(calls).toHaveLength(0); // the count check comes before the decode
  });

  it('with durationS the expected count is ceil(duration × fps)', async () => {
    expect(expectedFrames(1.001, 30)).toBe(31);
    expect(expectedFrames(1, 30)).toBe(30);
    expect(expectedFrames(8.3, 30)).toBe(250); // 8.3 × 30 = 249.00000000000003: no slack, as Xapp (lane R RC 12.2; review r4 R4-3)
    const { decode } = okDecode();
    await expect(verifyOutput(await fakeMp4(30), { frames: 99, fps: 30, durationS: 1, decode })).resolves.toBeUndefined();
    await expect(verifyOutput(await fakeMp4(30), { frames: 99, fps: 30, durationS: 1.001, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR', message: expect.stringContaining('expected 31') });
  });

  it('a last GOP that decodes fewer frames than it has packets is ENCODE_ERROR', async () => {
    const decode: DecodeGop = async (_c, packets) => packets.length - 1;
    await expect(verifyOutput(await fakeMp4(30), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR', message: expect.stringContaining('14 of 15') });
  });

  it('a decoder that throws is ENCODE_ERROR', async () => {
    const decode: DecodeGop = async () => { throw new Error('corrupt NAL'); };
    await expect(verifyOutput(await fakeMp4(30), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR', message: expect.stringContaining('corrupt NAL') });
  });

  it('garbage bytes are ENCODE_ERROR', async () => {
    const { decode } = okDecode();
    await expect(verifyOutput(new Blob([new Uint8Array(2048).fill(7)]), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR' });
    await expect(verifyOutput(new Blob([]), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR' });
  });

  it('an MP4 with no video track is ENCODE_ERROR', async () => {
    const target = new BufferTarget(), output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target });
    await output.start();
    await output.finalize().catch(() => undefined);
    const { decode } = okDecode();
    await expect(verifyOutput(new Blob([target.buffer ?? new Uint8Array(0)]), { frames: 30, fps: 30, decode })).rejects.toMatchObject({ code: 'ENCODE_ERROR' });
  });

  it('memory: the count reads metadata only, and packet data is loaded for the last GOP only', async () => {
    const blob = await fakeMp4(30), { decode, calls } = okDecode(), orig = EncodedPacketSink.prototype.packets, yielded: { metadataOnly: boolean }[] = [];
    const spy = vi.spyOn(EncodedPacketSink.prototype, 'packets').mockImplementation(function (this: EncodedPacketSink, ...args: Parameters<typeof orig>) {
      const metadataOnly = args[2]?.metadataOnly === true, gen = orig.apply(this, args);
      return (async function* () { for await (const p of gen) { yielded.push({ metadataOnly }); yield p; } })();
    });
    try { await verifyOutput(blob, { frames: 30, fps: 30, decode }); } finally { spy.mockRestore(); }
    expect(yielded.filter(y => y.metadataOnly)).toHaveLength(30); // every packet counted without its data
    expect(yielded.filter(y => !y.metadataOnly)).toHaveLength(15); // data read only for the last GOP (key at 15)
    expect(calls[0]).toHaveLength(15);
    expect(calls[0].every(p => p.data.byteLength === 400)).toBe(true);
  });
});
