// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-06 (lane A, 19 Nov 12:31): the real makeWaveform (media/work.ts → decodeAudio in media/decode.ts) with mediabunny mocked, so packet
// counts, timestamps and values are exact and no browser is needed. M1: S1's packet count (600,000) at 400 Hz still gives its 150,000 buckets.
// M2: the parity guard; every peak equals a frozen copy of today's assembly and peaks (decode.ts l.100-101, work.ts l.87-98 at 1be4219) on the
// edge cases. M3: the streaming seam; no Float32Array of half the track's frames or more is allocated. Oracle: the F-06 plan, point 2.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeWaveform } from '../apps/web/src/media/work';

type Packet = { timestamp: number; numberOfChannels: number; numberOfFrames: number; copyTo: (dest: Float32Array, o: { planeIndex: number }) => void; close: () => void };
const h = vi.hoisted(() => ({ track: { sampleRate: 400, numberOfChannels: 1, canDecode: async () => true }, packets: (): Iterable<Packet> => [] }));
vi.mock('@mediabunny/ac3', () => ({ registerAc3Decoder: () => undefined }));
vi.mock('mediabunny', () => {
  const stub = class {};
  return {
    ALL_FORMATS: [], BlobSource: stub,
    Input: class { getPrimaryAudioTrack = async () => h.track; dispose() {} },
    AudioSampleSink: class { constructor(_track: unknown) {} async *samples() { yield* h.packets(); } },
    VideoSampleSink: stub, AudioSample: stub, AudioSampleSource: stub, BufferTarget: stub, CanvasSink: stub, Conversion: stub, Mp4OutputFormat: stub,
    Output: stub, VideoSample: stub, VideoSampleSource: stub, WebMOutputFormat: stub, canEncodeAudio: async () => false, canEncodeVideo: async () => false,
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
const run = () => makeWaveform(new Blob([])).then(r => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, name: e?.name, message: e?.message }));
const lcg = (seed: number) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32 * 2 - 1; }; };

// Frozen oracle: decode.ts l.100-101 (placement: priming dropped, gaps zero, the later chunk wins) and work.ts l.87-98 (peaksFromPcm,
// PEAKS_PER_SECOND 100) at 1be4219, copied with their arithmetic and order. The spread is harmless on these small inputs.
function oracle(chunks: { at: number; planes: Float32Array[] }[], rate: number, channels: number) {
  const total = Math.max(0, ...chunks.map(c => c.at + c.planes[0].length)), data = Array.from({ length: channels }, () => new Float32Array(total));
  for (const c of chunks) c.planes.forEach((p, k) => { const skip = Math.max(0, -c.at); if (skip < p.length) data[k].set(p.subarray(skip), Math.max(0, c.at)); });
  const n = data[0]?.length ?? 0, per = rate / 100, buckets = Math.ceil(n / per), peaks = new Float32Array(buckets * 2);
  for (let b = 0; b < buckets; b++) {
    let lo = Infinity, hi = -Infinity;
    for (let i = Math.floor(b * per), end = Math.min(n, Math.floor((b + 1) * per)); i < end; i++) {
      let s = 0; for (const ch of data) s += ch[i]; s /= channels;
      if (s < lo) lo = s; if (s > hi) hi = s;
    }
    peaks[2 * b] = Number.isFinite(lo) ? lo : 0; peaks[2 * b + 1] = Number.isFinite(hi) ? hi : 0;
  }
  return { version: 1, bucketsPerSecond: 100, durationMs: n / rate * 1000, sampleRate: rate, channels, peaks };
}
const oracleOf = (packets: Packet[], rate: number, channels: number) => oracle(packets.map(p => ({ at: Math.round(p.timestamp * rate),
  planes: Array.from({ length: p.numberOfChannels }, (_, k) => { const a = new Float32Array(p.numberOfFrames); p.copyTo(a, { planeIndex: k }); return a; }) })), rate, channels);

describe('T14 audit F-06: the waveform of long and edge-case audio', () => {
  it('F-06 M1: 600,000 one-frame packets (S1\'s counts at 400 Hz) give 150,000 buckets', async () => {
    const N = 600_000, value = (k: number) => k % 4 === 0 ? -0.125 : k % 4 === 2 ? 0.125 : 0;
    setTrack(400, 1, function* () { for (let k = 0; k < N; k++) yield packet(k / 400, 1, () => value(k)); });
    const out = await run();
    expect(out.ok, out.ok ? '' : `${out.name}: ${out.message}`).toBe(true);
    if (!out.ok) return;
    const { r } = out, numbers = `bucketsPerSecond ${r.bucketsPerSecond}, buckets ${r.peaks.length / 2}, durationMs ${r.durationMs}, sampleRate ${r.sampleRate}, channels ${r.channels}`;
    expect(r.bucketsPerSecond, numbers).toBe(100);
    expect(r.peaks.length / 2, numbers).toBe(150_000);
    expect(r.durationMs, numbers).toBe(1_500_000);
    expect([r.sampleRate, r.channels], numbers).toEqual([400, 1]);
    let nonFinite = 0, wrong = 0, first = -1;
    for (let b = 0; b < r.peaks.length / 2; b++) {
      const lo = r.peaks[2 * b], hi = r.peaks[2 * b + 1];
      if (!Number.isFinite(lo) || !Number.isFinite(hi)) nonFinite++;
      if (lo !== -0.125 || hi !== 0.125) { wrong++; if (first < 0) first = b; }
    }
    expect(nonFinite, `${nonFinite} non-finite peaks`).toBe(0);
    expect(wrong, `${wrong} buckets not [-0.125, 0.125], first at ${first}: [${r.peaks[2 * first]}, ${r.peaks[2 * first + 1]}]`).toBe(0);
  });

  it('F-06 M2: the waveform equals a frozen copy of today\'s assembly and peaks (1be4219) on the edge cases', async () => {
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
    ];
    for (const c of cases) {
      setTrack(c.rate, c.channels, () => c.packets);
      const out = await run();
      expect(out.ok, `${c.name}: ${out.ok ? '' : `${out.name}: ${out.message}`}`).toBe(true);
      if (!out.ok) continue;
      const want = oracleOf(c.packets, c.rate, c.channels), got = out.r;
      expect([got.bucketsPerSecond, got.durationMs, got.sampleRate, got.channels], c.name).toEqual([want.bucketsPerSecond, want.durationMs, want.sampleRate, want.channels]);
      expect(Array.from(got.peaks), c.name).toEqual(Array.from(want.peaks));
      if (c.name === 'no packets') expect([got.peaks.length, got.durationMs], c.name).toEqual([0, 0]);
    }
  });

  it('F-06 M3: no Float32Array of half the track\'s frames or more is allocated while the waveform is made', async () => {
    for (const count of [500, 1000]) {
      const frames = count * 200, lengths: number[] = [];
      let recording = false;
      const Tracked = class extends Float32Array { constructor(...a: unknown[]) { super(...(a as [ArrayBuffer])); if (recording) lengths.push(this.length); } };
      setTrack(4000, 1, function* () { for (let k = 0; k < count; k++) yield packet(k * 200 / 4000, 200, (_, i) => ((k + i) % 11 - 5) / 10); });
      const out = await (async () => {
        try { vi.stubGlobal('Float32Array', Tracked); recording = true; return await run(); }
        finally { recording = false; vi.unstubAllGlobals(); }
      })();
      expect(out.ok, `${count} packets: ${out.ok ? '' : `${out.name}: ${out.message}`}`).toBe(true);
      const big = lengths.filter(n => n >= frames / 2);
      expect(big, `${count} packets (${frames} frames): Float32Array lengths ≥ ${frames / 2}: [${big.join(', ')}]`).toEqual([]);
    }
  });
});
