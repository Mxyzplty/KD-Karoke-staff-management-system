// SPDX-License-Identifier: AGPL-3.0-only
// T46 short AAC exports (export/short-aac.ts), the parts that need no browser: Node has no WebCodecs, so a fake AudioEncoder and a
// stub AudioData stand in (as in t16-prime.test.ts). Oracles:
//   "T46 design"     = Author item 100 and lane E's brief of 23 Dec: 1 to 1024 AAC samples only; one input of 2048, the content first,
//                      then silence; the first packet by output order at 0 s for 1024 / 48000 s; an encoder error or no packet fails
//   "A14"            = 0 <= audio end - video end < 21.4 ms (Xapp reference compares l.3457)
//   "ISO 14496-3"    = AudioSpecificConfig: 5 bits object type, 4 bits sampling frequency index, 4 bits channel configuration, 3 zero bits
//   "Mediabunny"     = the description rule for its own encoder (media-source.js, AudioEncoderWrapper)
//   "pipeline.ts wiring" = the source text of runExport, because the export can't run in Node: each text exactly once
// Not red-first: the module is new; the red is the c1 spec. K2, F2 and W1-W2 fill the gaps of the T46 review (notes 2 to 4).
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AAC_FLUSH_SAMPLES, AAC_FRAME, aacDescription, encodeShortAac, isShortAac } from '../apps/web/src/export/short-aac';
import type { AudioEncoderClass } from '../apps/web/src/export/short-aac';
import { audioFailure } from '../apps/web/src/export/pipeline';

type DataInit = { data: Float32Array; format: string; numberOfChannels: number; numberOfFrames: number; sampleRate: number; timestamp: number };
class FakeAudioData {
  closed = false;
  constructor(public init: DataInit) {}
  close() { this.closed = true; }
}
type Init = { output: (c: unknown, m?: unknown) => void; error: (e: Error) => void };
type Behaviour = { packets: number; description?: Uint8Array | ArrayBuffer; flushError?: Error; encoderError?: Error; encodeThrows?: Error; lateError?: Error; timestamps?: number[] };

let behaviour: Behaviour;
const made: FakeEncoder[] = [];
class FakeEncoder {
  state = 'unconfigured'; closes = 0; configs: unknown[] = []; inputs: FakeAudioData[] = [];
  constructor(private init: Init) { made.push(this); }
  configure(c: unknown) { this.configs.push(c); this.state = 'configured'; }
  encode(d: FakeAudioData) { if (behaviour.encodeThrows) throw behaviour.encodeThrows; this.inputs.push(d); }
  async flush() {
    // An encoder error closes the encoder, calls the error callback and rejects the pending flush with an AbortError.
    if (behaviour.encoderError) { this.state = 'closed'; this.init.error(behaviour.encoderError); throw new DOMException('Aborted due to close()', 'AbortError'); }
    if (behaviour.flushError) throw behaviour.flushError;
    for (let i = 0; i < behaviour.packets; i++) {
      // Packet i holds the bytes [i + 1, i + 1, i + 1]; its timestamp is not 0, so a kept 0 is ours.
      const chunk = { type: 'key', timestamp: behaviour.timestamps?.[i] ?? 5000 + i * 21333, duration: 21333, byteLength: 3, copyTo: (b: Uint8Array) => b.fill(i + 1) };
      this.init.output(chunk, i === 0 ? { decoderConfig: { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, description: behaviour.description } } : undefined);
    }
    // An error event after the packets, with the flush resolving. The state stays as it is, so only encodeShortAac can close the encoder.
    if (behaviour.lateError) this.init.error(behaviour.lateError);
  }
  close() { if (this.state === 'closed') throw new DOMException('Cannot close a closed codec.', 'InvalidStateError'); this.state = 'closed'; this.closes++; }
}

/** The 2-byte AudioSpecificConfig for an object type, a sampling frequency index and a channel configuration (ISO 14496-3). */
const asc = (objectType: number, rateIndex: number, channels: number) => { const v = objectType << 11 | rateIndex << 7 | channels << 3; return [v >> 8, v & 0xff]; };
const LC_48K_STEREO = asc(2, 3, 2);
const content = (n: number) => [Float32Array.from({ length: n }, (_, i) => (i + 1) / 2048), Float32Array.from({ length: n }, (_, i) => -(i + 1) / 2048)];
const encode = (n = 800) => encodeShortAac(content(n), FakeEncoder as unknown as AudioEncoderClass);
const bytes = (d: unknown) => [...(ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : new Uint8Array(d as ArrayBuffer))];

beforeEach(() => { made.length = 0; behaviour = { packets: 2, description: new Uint8Array(LC_48K_STEREO) }; vi.stubGlobal('AudioData', FakeAudioData); });
afterEach(() => vi.unstubAllGlobals());

describe('T46 which exports are short (oracle: T46 design)', () => {
  it('S1 AAC: 1, 800 and 1024 samples are; 0, 1025 and 2048 are not', () => {
    expect([0, 1, 800, 1024, 1025, 2048].map(n => isShortAac('aac', n))).toEqual([false, true, true, true, false, false]);
  });

  it('S2 Opus and an export without audio never are', () => {
    for (const n of [0, 1, 800, 1024, 1025, 2048]) expect([isShortAac('opus', n), isShortAac(undefined, n)], `${n}`).toEqual([false, false]);
  });
});

describe('T46 the encoder input (oracle: T46 design)', () => {
  for (const n of [1, 800, 1024]) {
    it(`I1 ${n} samples: one input of 2048, left then right, each with the content first and zeros after`, async () => {
      await encode(n);
      expect(made).toHaveLength(1);
      expect(made[0].inputs).toHaveLength(1);
      const { data, ...rest } = made[0].inputs[0].init, [left, right] = content(n);
      expect(rest).toEqual({ format: 'f32-planar', numberOfChannels: 2, numberOfFrames: 2048, sampleRate: 48000, timestamp: 0 });
      expect(data).toHaveLength(2 * 2048);
      expect(data.slice(0, n)).toEqual(left);
      expect(data.slice(n, 2048).every(v => v === 0)).toBe(true);
      expect(data.slice(2048, 2048 + n)).toEqual(right);
      expect(data.slice(2048 + n).every(v => v === 0)).toBe(true);
      expect(made[0].inputs[0].closed).toBe(true);
    });
  }

  it('I2 the encoder is configured once: AAC-LC, 48 kHz, stereo, 192 kb/s', async () => {
    await encode();
    expect(made[0].configs).toEqual([{ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 192_000 }]);
  });
});

describe('T46 the kept packet (oracle: T46 design)', () => {
  for (const packets of [1, 2, 3]) {
    it(`K1 ${packets} packet(s) come out: the first is kept, at 0 s for 1024 / 48000 s`, async () => {
      behaviour.packets = packets;
      const { packet, meta } = await encode();
      expect([...packet.data]).toEqual([1, 1, 1]);
      expect([packet.type, packet.timestamp, packet.duration]).toEqual(['key', 0, 1024 / 48000]);
      expect(meta?.decoderConfig).toMatchObject({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2 });
      expect(made[0].closes).toBe(1);
    });
  }

  it('K2 the first packet out is kept, at 0 s, when its timestamp is wrapped (very large) and the second one is small', async () => {
    behaviour.timestamps = [Number.MAX_SAFE_INTEGER, 21333];
    const { packet } = await encode();
    expect([...packet.data]).toEqual([1, 1, 1]);
    expect([packet.timestamp, packet.duration]).toEqual([0, 1024 / 48000]);
  });
});

describe('T46 the description (oracle: Mediabunny, ISO 14496-3)', () => {
  it('D1 AAC-LC (2), 48 kHz (index 3), stereo (2) is 0x11 0x90', () => {
    expect(LC_48K_STEREO).toEqual([0x11, 0x90]);
  });

  it('D2 a good description is passed on unchanged, as a view with an offset or as a buffer', () => {
    const good = [...LC_48K_STEREO, 0x56, 0xe5, 0x00], view = new Uint8Array([0, ...good]).subarray(1), buffer = new Uint8Array(good).buffer;
    expect(aacDescription(view)).toBe(view);
    expect(aacDescription(buffer)).toBe(buffer);
  });

  for (const [name, d] of [
    ['missing', undefined], ['empty', new Uint8Array(0)], ['1 byte', new Uint8Array([0x11])],
    ['an ES descriptor (0x03)', new Uint8Array([0x03, 0x80, 0x80, 0x22])], ['object type 0', new Uint8Array(asc(0, 3, 2))],
  ] as const) {
    it(`D3 ${name}: ours is used, in the packet's metadata too`, async () => {
      expect(bytes(aacDescription(d))).toEqual(LC_48K_STEREO);
      behaviour.description = d;
      expect(bytes((await encode()).meta?.decoderConfig?.description)).toEqual(LC_48K_STEREO);
    });
  }
});

describe('T46 failures (oracle: T46 design): each rejects, maps to AUDIO_FAILED and leaves the encoder closed', () => {
  for (const [name, b, message] of [
    ['a flush error', { packets: 0, flushError: new DOMException('Flushing error.', 'EncodingError') }, 'Flushing error.'],
    ['an encoder error, the flush rejecting with an AbortError', { packets: 0, encoderError: new DOMException('Encoding error.', 'EncodingError') }, 'Encoding error.'],
    ['a flush that rejects with an AbortError only', { packets: 0, flushError: new DOMException('Aborted due to close()', 'AbortError') }, 'Aborted due to close()'],
    ['an encode that throws', { packets: 2, encodeThrows: new Error('encode threw') }, 'encode threw'],
    ['no packet', { packets: 0 }, 'no packet came out.'],
  ] as [string, Behaviour, string][]) {
    it(`F1 ${name}`, async () => {
      behaviour = b;
      const e = await encode().then(() => null, (x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect((e as Error).message).toBe(`AAC encoder: ${message}`);
      expect(audioFailure(e)).toMatchObject({ code: 'AUDIO_FAILED' });
      expect(made).toHaveLength(1);
      expect(made[0].state).toBe('closed');
    });
  }

  it('F2 an error event while the flush resolves and a packet came out', async () => {
    behaviour = { packets: 1, lateError: new DOMException('Encoding error.', 'EncodingError') };
    const e = await encode().then(() => null, (x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect((e as Error).message).toBe('AAC encoder: Encoding error.');
    expect(audioFailure(e)).toMatchObject({ code: 'AUDIO_FAILED' });
    expect([made[0].state, made[0].closes]).toEqual(['closed', 1]);
  });
});

describe('T46 the wiring in runExport (oracle: pipeline.ts wiring)', () => {
  const text = readFileSync(new URL('../apps/web/src/export/pipeline.ts', import.meta.url), 'utf8');
  const expectOnce = (parts: string[]) => { for (const s of parts) expect(text.split(s).length - 1, s).toBe(1); };

  it('W1 a short AAC export has its own packet source, and it is the only audio source', () => {
    expectOnce([
      "const shortSource = isShortAac(audio?.codec, totalAudio) ? new EncodedAudioPacketSource('aac') : null;",
      'const audioSource = audio && !shortSource ? new AudioSampleSource(',
      'if (shortSource) output.addAudioTrack(shortSource);',
      'if (audioSource) output.addAudioTrack(audioSource);',
    ]);
  });

  it('W2 the mixed audio goes through encodeShortAac into that source, then the audio is done; the source is closed', () => {
    const add = 'const { packet, meta } = await encodeShortAac(pcm.data); await shortSource.add(packet, meta);', done = 'audioDone = totalAudio;';
    expectOnce(['if (!audioSource && !shortSource) return;', add, done, 'shortSource?.close()']);
    expect(text.indexOf(done)).toBeGreaterThan(text.indexOf(add));
  });
});

describe('T46 A14 for one frame (oracle: A14)', () => {
  it('G1 one packet at 47, 48, 50, 60 and 120 fps: a short export, gap 0.057, 0.5, 1.333, 4.667 and 13 ms, inside A14', () => {
    for (const [fps, samples, gapMs] of [[47, 1021, 0.0567], [48, 1000, 0.5], [50, 960, 1.3333], [60, 800, 4.6667], [120, 400, 13]] as const) {
      expect(Math.round(1 / fps * 48000), `samples at ${fps} fps`).toBe(samples);
      expect(isShortAac('aac', samples), `${fps} fps`).toBe(true);
      const gap = (AAC_FRAME / 48000 - 1 / fps) * 1000;
      expect(gap, `gap at ${fps} fps`).toBeCloseTo(gapMs, 3);
      expect(gap >= 0 && gap < 21.4, `${fps} fps inside A14`).toBe(true);
    }
  });

  it('G2 two packets at 60 fps would break it: 26 ms', () => {
    const gap = (AAC_FLUSH_SAMPLES / 48000 - 1 / 60) * 1000;
    expect(gap).toBeCloseTo(26, 6);
    expect(gap < 21.4).toBe(false);
  });
});
