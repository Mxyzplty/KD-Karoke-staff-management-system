// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-06 (lane A, 19 Nov 13:01): the real makeProxy and makeWaveform (media/work.ts → decodeAudio in media/decode.ts) with mediabunny
// mocked, so the AudioSamples handed to the proxy encoder are exact and no browser is needed (the video track yields no frames). M4: the parity
// guard; the samples equal a frozen copy of today's placement and 1 s slicing (decode.ts l.100-102, work.ts l.170-176 at 23a2bd3) on the edge
// cases. M5: Q-A (a); an overlap past the 1 s look-back logs exactly one "rebuilt from the whole track" warn per call, nothing else does.
// M6: the streaming seam; makeProxy allocates no Float32Array of half the track's frames or more. Oracle: the F-06 plan, point 2.
// F-15: a gap of more than 1 hour in the audio timestamps fails the proxy with ENCODE_FAILED, the code with which prepare.ts keeps the original.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeProxy, makeWaveform } from '../apps/web/src/media/work';
import type { MediaInfo } from '../apps/web/src/media/probe';

type Packet = { timestamp: number; numberOfChannels: number; numberOfFrames: number; copyTo: (dest: Float32Array, o: { planeIndex: number }) => void; close: () => void };
type Sample = { data: Float32Array; format: string; numberOfChannels: number; sampleRate: number; timestamp: number };
const h = vi.hoisted(() => ({ track: { sampleRate: 400, numberOfChannels: 1, canDecode: async () => true }, packets: (): Iterable<Packet> => [], samples: [] as Sample[] }));
vi.mock('@mediabunny/ac3', () => ({ registerAc3Decoder: () => undefined }));
vi.mock('mediabunny', () => {
  const stub = class {};
  // The video track decodes through WebCodecs (no WASM import) and its sink yields nothing, so makeProxy's VFR loop runs over zero frames.
  const video = { canDecode: async () => true, getColorSpace: async () => ({}) };
  return {
    ALL_FORMATS: [], BlobSource: stub,
    Input: class { getPrimaryAudioTrack = async () => h.track; getPrimaryVideoTrack = async () => video; dispose() {} },
    AudioSampleSink: class { constructor(_track: unknown) {} async *samples() { yield* h.packets(); } },
    VideoSampleSink: class { constructor(_track: unknown) {} async *samples(_start?: number): AsyncGenerator<never> {} },
    AudioSample: class { init: Sample; constructor(init: Sample) { this.init = init; } close() {} },
    AudioSampleSource: class { constructor(_o: unknown) {} async add(sample: { init: Sample }) { h.samples.push(sample.init); } },
    VideoSampleSource: class { constructor(_o: unknown) {} async add() {} },
    Output: class { constructor(_o: unknown) {} async addVideoTrack() {} async addAudioTrack() {} async start() {} async finalize() {} async cancel() {} },
    BufferTarget: class { buffer = new ArrayBuffer(0); },
    CanvasSink: stub, Conversion: stub, Mp4OutputFormat: stub, VideoSample: stub, WebMOutputFormat: stub, canEncodeAudio: async () => true, canEncodeVideo: async () => true,
  };
});
afterEach(() => { vi.unstubAllGlobals(); });

/** A decoded audio packet; `value(channel, i)` gives its samples, written only when copyTo is called. */
const packet = (timestamp: number, frames: number, value: (ch: number, i: number) => number, channels = 1): Packet => ({
  timestamp, numberOfChannels: channels, numberOfFrames: frames,
  copyTo: (dest, { planeIndex }) => { for (let i = 0; i < frames; i++) dest[i] = value(planeIndex, i); }, close: () => undefined,
});
const fromPlanes = (timestamp: number, planes: number[][]) => packet(timestamp, planes[0].length, (ch, i) => planes[ch][i], planes.length);
const setTrack = (sampleRate: number, numberOfChannels: number, packets: () => Iterable<Packet>) => { h.track = { sampleRate, numberOfChannels, canDecode: async () => true }; h.packets = packets; };
const lcg = (seed: number) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32 * 2 - 1; }; };
/** A VFR video with no frames plus the track's audio, so makeProxy's only real work is the audio. */
const infoFor = (channels: number): MediaInfo => ({
  container: 'mp4', mimeType: 'video/mp4', durationMs: 100,
  video: { codec: 'avc', codecString: null, codedWidth: 64, codedHeight: 36, sampleAspectRatio: { num: 1, den: 1 }, displayWidth: 64, displayHeight: 36, rotation: 0,
    fps: 25, vfr: true, frameCount: 0, colour: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false }, hdr: null, bitDepth: 8 },
  audio: { codec: 'aac', sampleRate: h.track.sampleRate, channels }, image: null, capturedAt: null, latitude: null, longitude: null, decoder: 'webcodecs',
});
const settle = <T>(p: Promise<T>) => p.then(r => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, name: e?.name, message: e?.message }));
const proxy = (channels: number) => { h.samples = []; return settle(makeProxy(new Blob([]), infoFor(channels))).then(out => ({ ...out, samples: h.samples })); };
const waveform = () => settle(makeWaveform(new Blob([])));

// Frozen oracle: decode.ts l.100-102 (placement: priming dropped, gaps zero, the later chunk wins) and work.ts l.170-176 (the proxy's 1 s
// slicing: the first two planes, one planar AudioSample per sampleRate frames, the last one shorter) at 23a2bd3, copied with their arithmetic and order.
function oracle(chunks: { at: number; planes: Float32Array[] }[], rate: number, trackChannels: number): Sample[] {
  let total = 0; for (const c of chunks) total = Math.max(total, c.at + c.planes[0].length);
  const pcm = Array.from({ length: trackChannels }, () => new Float32Array(total));
  for (const c of chunks) c.planes.forEach((p, k) => { const skip = Math.max(0, -c.at); if (skip < p.length) pcm[k].set(p.subarray(skip), Math.max(0, c.at)); });
  const channels = Math.min(2, trackChannels), step = rate, out: Sample[] = [];
  for (let at = 0; at < (pcm[0]?.length ?? 0); at += step) {
    const n = Math.min(step, pcm[0].length - at), data = new Float32Array(n * channels);
    for (let k = 0; k < channels; k++) data.set(pcm[k].subarray(at, at + n), k * n);
    out.push({ data, format: 'f32-planar', numberOfChannels: channels, sampleRate: rate, timestamp: at / rate });
  }
  return out;
}
const oracleOf = (packets: Packet[], rate: number, channels: number) => oracle(packets.map(p => ({ at: Math.round(p.timestamp * rate),
  planes: Array.from({ length: p.numberOfChannels }, (_, k) => { const a = new Float32Array(p.numberOfFrames); p.copyTo(a, { planeIndex: k }); return a; }) })), rate, channels);

// M2's nine inputs (tests/t14-f06-waveform.test.ts at 5ec4d5b) plus a 3-channel track whose third plane never reaches the encoder.
const seq = (rate: number, frames: number, count: number, value: (k: number, ch: number, i: number) => number, channels = 1, startAt = 0) =>
  Array.from({ length: count }, (_, k) => packet((startAt + k * frames) / rate, frames, (ch, i) => value(k, ch, i), channels));
const seeded = (seed: number, rate: number, frames: number, count: number, channels = 1) => {
  const next = lcg(seed); return Array.from({ length: count }, (_, k) => fromPlanes(k * frames / rate, Array.from({ length: channels }, () => Array.from({ length: frames }, next))));
};
const ramp = (k: number, _ch: number, i: number) => ((k * 7 + i) % 9 - 4) / 8;
const cases: { name: string; rate: number; channels: number; packets: Packet[] }[] = [
  { name: 'priming', rate: 400, channels: 1, packets: [packet(-0.01, 10, (_, i) => (i - 5) / 10), ...seq(400, 40, 5, ramp, 1, 6)] },
  { name: 'gap', rate: 400, channels: 1, packets: [packet(0, 40, () => 0.5), packet(46 / 400, 40, () => 0.5)] },
  { name: 'overlap', rate: 400, channels: 1, packets: [packet(0, 40, () => 0.25), packet(37 / 400, 40, () => -0.5), packet(77 / 400, 40, () => 0.75)] },
  { name: 'fewer planes', rate: 400, channels: 2, packets: [packet(0, 40, (ch, i) => ch ? -i / 40 : i / 40, 2), packet(40 / 400, 40, (_, i) => 0.3 - i / 100, 1), packet(80 / 400, 40, (ch) => ch ? 0.9 : -0.9, 2)] },
  { name: 'no packets', rate: 400, channels: 1, packets: [] },
  { name: '22.05 kHz', rate: 22_050, channels: 1, packets: seeded(1, 22_050, 1024, 50) },
  { name: '44.1 kHz', rate: 44_100, channels: 1, packets: seeded(2, 44_100, 1024, 100) },
  { name: '48 kHz stereo', rate: 48_000, channels: 2, packets: seeded(3, 48_000, 960, 75, 2) },
  { name: 'overlap past 1 s', rate: 400, channels: 1, packets: [...seq(400, 40, 30, ramp), packet(1.4, 40, (_, i) => -0.6 + i / 100)] },
  { name: 'three channels', rate: 400, channels: 3, packets: seq(400, 40, 25, (k, ch, i) => (ch - 1) * 0.5 + ((k * 3 + i) % 7 - 3) / 16, 3) },
];

describe('T14 audit F-06: the proxy\'s audio of edge-case and long tracks', () => {
  it('F-06 M4: the proxy\'s audio samples equal a frozen copy of today\'s 1 s slicing (23a2bd3) on the edge cases', async () => {
    for (const c of cases) {
      setTrack(c.rate, c.channels, () => c.packets);
      const out = await proxy(c.channels);
      expect(out.ok, `${c.name}: ${out.ok ? '' : `${out.name}: ${out.message}`}`).toBe(true);
      if (!out.ok) continue;
      const want = oracleOf(c.packets, c.rate, c.channels), got = out.samples;
      expect(got.length, `${c.name}: sample count`).toBe(want.length);
      got.forEach((s, j) => {
        expect([s.format, s.numberOfChannels, s.sampleRate, s.timestamp], `${c.name}, sample ${j}`).toEqual([want[j].format, want[j].numberOfChannels, want[j].sampleRate, want[j].timestamp]);
        expect(Array.from(s.data), `${c.name}, sample ${j}: data`).toEqual(Array.from(want[j].data));
      });
      if (c.name === 'no packets') expect(got.length, c.name).toBe(0);
    }
  });

  it('F-06 M5: an overlap past the 1 s look-back logs one whole-track rebuild, from the waveform and from the proxy', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rebuilds = () => warn.mock.calls.filter(a => /rebuilt from the whole track/.test(String(a[0]))).length;
    try {
      const got: string[] = [], want: string[] = [];
      for (const c of cases) {
        setTrack(c.rate, c.channels, () => c.packets);
        const expected = c.name === 'overlap past 1 s' ? 1 : 0;
        for (const [call, run] of [['waveform', waveform], ['proxy', () => proxy(c.channels)]] as const) {
          warn.mockClear();
          const out = await run();
          expect(out.ok, `${c.name}, ${call}: ${out.ok ? '' : `${out.name}: ${out.message}`}`).toBe(true);
          got.push(`${c.name}, ${call}: ${rebuilds()} rebuild warns`); want.push(`${c.name}, ${call}: ${expected} rebuild warns`);
        }
      }
      expect(got).toEqual(want);
    } finally { warn.mockRestore(); }
  });

  it('F-06 M6: makeProxy allocates no Float32Array of half the track\'s frames or more for its audio', async () => {
    for (const count of [500, 1000]) {
      const frames = count * 200, lengths: number[] = [];
      let recording = false;
      const Tracked = class extends Float32Array { constructor(...a: unknown[]) { super(...(a as [ArrayBuffer])); if (recording) lengths.push(this.length); } };
      setTrack(4000, 1, function* () { for (let k = 0; k < count; k++) yield packet(k * 200 / 4000, 200, (_, i) => ((k + i) % 11 - 5) / 10); });
      const info = infoFor(1);
      const out = await (async () => {
        try { vi.stubGlobal('Float32Array', Tracked); recording = true; return await settle(makeProxy(new Blob([]), info)); }
        finally { recording = false; vi.unstubAllGlobals(); }
      })();
      expect(out.ok, `${count} packets: ${out.ok ? '' : `${out.name}: ${out.message}`}`).toBe(true);
      const big = lengths.filter(n => n >= frames / 2);
      expect(big, `${count} packets (${frames} frames): Float32Array lengths ≥ ${frames / 2}: [${big.join(', ')}]`).toEqual([]);
    }
  });

  it('T14 F-15: a chunk 2 hours in fails the proxy with ENCODE_FAILED', async () => {
    setTrack(100, 1, () => [packet(0, 100, () => 0.5), packet(7200, 100, () => 0.5)]);
    const out = await makeProxy(new Blob([]), infoFor(1)).then(() => 'resolved', (e: Error & { code?: string }) => `${e.code}: ${e.message}`);
    expect(out).toMatch(/^ENCODE_FAILED: .*The audio timestamps jump ahead by more than 60 minutes\./);
  });
});
