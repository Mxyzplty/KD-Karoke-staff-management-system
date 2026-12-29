// SPDX-License-Identifier: AGPL-3.0-only
// T16: the last Opus packet of an export ends with the sound (export/opus-end.ts). Node has no WebCodecs, so M1 and M2 run Mediabunny's own
// AudioSampleSource and MP4 writer on a fake AudioEncoder that writes 20 ms packets, as Chromium's does. Oracles:
//   "track end"  = the sound of N samples sits behind the encoder's lead-in (PreSkip), so the track ends at N + PreSkip (Opus in ISOBMFF
//                  0.6.8, 4.3.4: the last sample's duration counts its valid samples only)
//   "lane A"     = 28 Dec 2026: no packet is dropped and no duration is 0; a packet past the end keeps its 20 ms; AAC stays as it is
//   "wiring"     = the source text of runExport, because the export can't run in Node: the text exactly once
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AudioSample, AudioSampleSource, BlobSource, BufferTarget, EncodedPacket, EncodedPacketSink, Input, MP4, Mp4OutputFormat, Output } from 'mediabunny';
import { opusEnd } from '../apps/web/src/export/opus-end';

const RATE = 48000, PACKET = 960, PRE_SKIP = 312;
/** The 19-byte OpusHead of a 48 kHz stereo stream (RFC 7845, 5.1). */
const opusHead = (preSkip = PRE_SKIP) => {
  const b = new Uint8Array(19), v = new DataView(b.buffer);
  b.set(new TextEncoder().encode('OpusHead')); b[8] = 1; b[9] = 2; v.setUint16(10, preSkip, true); v.setUint32(12, RATE, true);
  return b;
};
const meta = (description?: AllowSharedBufferSource) => ({ decoderConfig: { codec: 'opus', sampleRate: RATE, numberOfChannels: 2, description } });
const packetsFor = (n: number) => Math.ceil((n + PRE_SKIP) / PACKET);
/** The packets' durations in samples after opusEnd(n) has seen `count` packets of 20 ms. */
const durations = (n: number, count = packetsFor(n), first: ReturnType<typeof meta> | undefined = meta(opusHead())) => {
  const end = opusEnd(n);
  return Array.from({ length: count }, (_, k) => {
    const p = new EncodedPacket(new Uint8Array([k + 1]), 'key', k * PACKET / RATE, PACKET / RATE);
    end(p, k === 0 ? first : undefined);
    return Math.round(p.duration * RATE);
  });
};

describe('T16 opusEnd (oracle: track end)', () => {
  it('O1 only the last packet gets shorter: one frame at 60 and at 50 fps, 7 and 187 frames at 60 fps', () => {
    expect(durations(800)).toEqual([960, 152]);
    expect(durations(960)).toEqual([960, 312]);
    expect(durations(5600)).toEqual([960, 960, 960, 960, 960, 960, 152]);
    expect(durations(149600)).toEqual([...Array(156).fill(960), 152]);
  });
  it('O2 N + 312 is a whole number of packets: the last one stays full', () => {
    expect(durations(648)).toEqual([960]);
    expect(durations(1608)).toEqual([960, 960]);
  });
  it('O3 N is a multiple of 960: the last packet keeps the 312 samples of the lead-in', () => {
    expect(durations(48000)).toEqual([...Array(50).fill(960), 312]);
  });
  it('O4 N = 1 to 3000: the track ends at N + 312, and every duration is 1 to 960', () => {
    for (let n = 1; n <= 3000; n++) {
      const d = durations(n);
      expect((d.length - 1) * PACKET + d[d.length - 1], `N = ${n}`).toBe(n + PRE_SKIP);
      expect(d.every(x => x >= 1 && x <= PACKET), `N = ${n}`).toBe(true);
    }
  });
  it('O5 one packet more than the sound needs: it keeps its 20 ms (oracle: lane A)', () => {
    expect(durations(800, 3)).toEqual([960, 152, 960]);
    expect(durations(648, 2)).toEqual([960, 960]);
  });
  it('O6 the lead-in is read from the stream: another PreSkip, a description as an ArrayBuffer and as a view; without one nothing changes', () => {
    expect(durations(800, 2, meta(opusHead(200)))).toEqual([960, 40]);
    expect(durations(800, 2, meta(opusHead().buffer))).toEqual([960, 152]);
    const wide = new Uint8Array(24); wide.set(opusHead(), 5);
    expect(durations(800, 2, meta(wide.subarray(5)))).toEqual([960, 152]);
    expect(durations(800, 2, meta())).toEqual([960, 960]);
  });
});

describe('T16 opusEnd in Mediabunny (oracle: track end, read back from the MP4)', () => {
  let count: number;
  class Chunk { type = 'key'; duration = 20000; byteLength = 1; constructor(private k: number) {} get timestamp() { return this.k * 20000; } copyTo(b: Uint8Array) { b[0] = this.k + 1; } }
  class Encoder {
    static isConfigSupported = async () => ({ supported: true });
    state = 'configured'; encodeQueueSize = 0;
    constructor(private init: { output: (c: Chunk, m?: unknown) => void }) {}
    configure() { /* */ } encode() { /* */ } close() { this.state = 'closed'; }
    async flush() { for (let k = 0; k < count; k++) this.init.output(new Chunk(k), k === 0 ? meta(opusHead()) : undefined); }
  }
  beforeEach(() => {
    vi.stubGlobal('AudioEncoder', Encoder); vi.stubGlobal('EncodedAudioChunk', Chunk); vi.stubGlobal('EncodedVideoChunk', class { /* */ });
    vi.stubGlobal('AudioData', class { close() { /* */ } });
  });
  afterEach(() => vi.unstubAllGlobals());

  /** Writes N samples through AudioSampleSource with opusEnd and returns the file's packets: first byte and duration in samples. */
  const written = async (n: number) => {
    const target = new BufferTarget(), output = new Output({ format: new Mp4OutputFormat(), target });
    const source = new AudioSampleSource({ codec: 'opus', bitrate: 192_000, onEncodedPacket: opusEnd(n) });
    output.addAudioTrack(source); await output.start();
    const sample = new AudioSample({ data: new Float32Array(n * 2), format: 'f32-planar', numberOfChannels: 2, sampleRate: RATE, timestamp: 0 });
    await source.add(sample); sample.close();
    source.close(); await output.finalize();
    const track = (await new Input({ source: new BlobSource(new Blob([target.buffer!])), formats: [MP4] }).getPrimaryAudioTrack())!, out: number[][] = [];
    for await (const p of new EncodedPacketSink(track).packets()) out.push([p.data[0], Math.round(p.duration * RATE)]);
    return { out, end: Math.round(await track.computeDuration() * RATE) };
  };

  it('M1 the shorter duration reaches the file: 7 frames at 60 fps, 7 packets, the track ends at 5600 + 312', async () => {
    count = 7;
    expect(await written(5600)).toEqual({ out: [[1, 960], [2, 960], [3, 960], [4, 960], [5, 960], [6, 960], [7, 152]], end: 5912 });
  });
  it('M2 one packet more than the sound needs: all 3 are in the file at 20 ms each (oracle: lane A)', async () => {
    count = 3;
    expect(await written(800)).toEqual({ out: [[1, 960], [2, 960], [3, 960]], end: 2880 });
  });
});

it('T16 W1 runExport gives opusEnd to the Opus source only, with the number of samples it feeds (oracles: wiring, lane A)', () => {
  const text = readFileSync(new URL('../apps/web/src/export/pipeline.ts', import.meta.url), 'utf8');
  expect(text.split("bitrate: AUDIO.bitrate, onEncodedPacket: audio.codec === 'opus' ? opusEnd(totalAudio) : undefined })").length - 1).toBe(1);
  expect(text.split('opusEnd(').length - 1).toBe(1);
});
