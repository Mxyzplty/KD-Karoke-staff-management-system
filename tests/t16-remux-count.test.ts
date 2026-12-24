// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10b: the remux run (apps/web/src/export/pipeline.ts remux) on a real MP4 built here with Mediabunny (H.264 / AAC packets with
// stand-in payloads; nothing is decoded). Review r1 F1: when the AAC track ends after the last video frame, the probed duration (the
// largest end over all tracks, media/probe.ts) gives plan.count = video packets + 1; the result and the integrity check must use the
// packets the remux copied. Review r1 F2: an abort that lands while the file is finished still ends the run, and the finished OPFS
// file is removed. Oracles:
//   "formula oracle"       = ceil(duration × fps) for the plan's count (integrity.ts expectedFrames), the packet counts built here.
//   "lane C ruling (W10b)" = remux reports and checks the count it copied; the item length stays the asset duration (T14's model).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_FORMATS, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedVideoPacketSource, Input, Mp4OutputFormat, Output } from 'mediabunny';
import { remux } from '../apps/web/src/export/pipeline';
import { remuxInputs, remuxTracks } from '../apps/web/src/export/remux';
import { expectedFrames, verifyOutput } from '../apps/web/src/export/integrity';
import { ExportError } from '../apps/web/src/export/errors';

const FPS = 30, AAC_FRAME = 1024 / 48000;
const AVCC = new Uint8Array([1, 0x4d, 0x40, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x4d, 0x40, 0x1f, 1, 0, 2, 0x68, 0xee]);
const videoConfig = { codec: 'avc1.4d401f', codedWidth: 64, codedHeight: 36, description: AVCC } as VideoDecoderConfig;
const audioConfig = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, description: new Uint8Array([0x11, 0x90]) } as AudioDecoderConfig;
/** One stand-in H.264 access unit (a length-prefixed NAL) and one AAC frame's bytes. */
const nal = () => { const d = new Uint8Array(200); new DataView(d.buffer).setUint32(0, 196); return d; };

/** An MP4 with `frames` video packets at 30 fps (a key every 15) from `videoFromS` and AAC frames from 0 until at least `audioS`. */
async function clip(frames: number, audioS: number, videoFromS = 0) {
  const target = new BufferTarget(), output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target });
  const video = new EncodedVideoPacketSource('avc'), audio = new EncodedAudioPacketSource('aac');
  output.addVideoTrack(video, { frameRate: FPS }); output.addAudioTrack(audio);
  await output.start();
  const aac = Math.ceil(audioS / AAC_FRAME - 1e-9);
  for (let v = 0, a = 0; v < frames || a < aac;) {
    if (v < frames && (a >= aac || videoFromS + v / FPS <= a * AAC_FRAME)) { await video.add(new EncodedPacket(nal(), v % 15 === 0 ? 'key' : 'delta', videoFromS + v / FPS, 1 / FPS), v === 0 ? { decoderConfig: videoConfig } : undefined); v++; }
    else { await audio.add(new EncodedPacket(new Uint8Array(24).fill(a % 251), 'key', a * AAC_FRAME, AAC_FRAME), a === 0 ? { decoderConfig: audioConfig } : undefined); a++; }
  }
  video.close(); audio.close();
  await output.finalize();
  return new Blob([target.buffer!], { type: 'video/mp4' });
}
/** What the timeline gets from the probe (media/probe.ts: input.computeDuration(), the largest end over all tracks). */
async function probedSeconds(blob: Blob) { const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }); try { return await input.computeDuration(); } finally { input.dispose(); } }

/** The remux of `blob` as the pipeline calls it, with plan.count from the probed duration. */
async function remuxOf(blob: Blob, o: Record<string, unknown> = {}) {
  const durationS = await probedSeconds(blob), frames = expectedFrames(durationS, FPS), tracks = await remuxTracks(blob, FPS);
  expect(tracks, 'the clip qualifies for the remux (tracks start together, lengths within 1 frame)').not.toBeNull();
  const run = remux({ store: {}, doc: {}, handle: null, ...o } as never, {
    blob, tracks: tracks!, size: { width: 64, height: 36 }, fps: FPS, filename: 'clip.mp4', messages: [], repaired: [],
    stats: { path: 'encode', remuxSkipped: null } as never, t0: performance.now(), frames, bitrate: 1e6, durationS,
    asset: { media: { video: { codecString: 'avc1.4d401f' } } } as never,
  });
  return { run, frames, durationS };
}
const countDecode = async (_c: VideoDecoderConfig, packets: unknown[]) => packets.length;

let files: Map<string, number>;
/** A fake OPFS (as tests/t16-sinks.test.ts) whose export files take writes and can be removed. */
function fakeOpfs() {
  const dir = {
    async *entries() { for (const [name, lm] of [...files]) yield [name, { kind: 'file', getFile: async () => ({ lastModified: lm }) }]; },
    removeEntry: async (name: string) => { files.delete(name); },
    getFileHandle: async (name: string) => { files.set(name, Date.now()); return { createWritable: async () => new WritableStream(), getFile: async () => new File([new Uint8Array(1)], name) }; },
  };
  const app = { getDirectoryHandle: async () => dir };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => app }) } });
}
beforeEach(() => { files = new Map(); vi.stubGlobal('navigator', {}); }); // no OPFS: the memory sink, unless a row installs the fake
afterEach(() => { vi.unstubAllGlobals(); });

describe('remux frame count with AAC past the last frame (review r1 F1)', () => {
  it('2 s of video (60 packets), AAC to 2.0267 s: the probe says 2.0267 s, so plan.count is 61; the remux reports 60 and passes the check', async () => {
    const blob = await clip(60, 2.02);
    const { run, frames, durationS } = await remuxOf(blob);
    expect(durationS).toBeGreaterThan(2 + 1e-3); expect(frames).toBe(61); // the premise: the asset duration counts the audio tail
    const r = await run;
    expect(r.stats.path).toBe('remux'); expect(r.frames).toBe(60);
    await expect(verifyOutput(r.blob, { frames: r.frames, fps: r.fps, decode: countDecode })).resolves.toBeUndefined();
  });
  it('the check still refuses the plan count on that file (the failure F1 was): 60 held, 61 expected', async () => {
    const { run, frames } = await remuxOf(await clip(60, 2.02)), r = await run;
    await expect(verifyOutput(r.blob, { frames, fps: FPS, decode: countDecode })).rejects.toMatchObject({ code: 'ENCODE_ERROR', message: expect.stringContaining('it holds 60 video frames, expected 61') });
  });
  it('AAC that ends before the last frame (93 AAC frames, 1.984 s; within 1 frame): 60 = plan.count = copied', async () => {
    const { run, frames } = await remuxOf(await clip(60, 1.98)), r = await run;
    expect(frames).toBe(60); expect(r.frames).toBe(60);
    await expect(verifyOutput(r.blob, { frames: r.frames, fps: r.fps, decode: countDecode })).resolves.toBeUndefined();
  });
});

describe('remuxTracks: the first video timestamp (T16a audit F4)', () => {
  it('video from 0.5 s, audio from 0, both ending at 2 s: no remux, and the input is closed', async () => {
    const blob = await clip(45, 2, 0.5), input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    try { // the premise, read from the file: only the video's start breaks a condition
      const vt = (await input.getPrimaryVideoTrack())!, at = (await input.getPrimaryAudioTrack())!;
      expect(Math.abs(await vt.getFirstTimestamp() - 0.5)).toBeLessThanOrEqual(1e-3);
      expect(await at.getFirstTimestamp()).toBeCloseTo(0, 6);
      expect(Math.abs(await at.computeDuration() - await vt.computeDuration())).toBeLessThan(1 / FPS);
    } finally { input.dispose(); }
    const open = remuxInputs.open;
    expect(await remuxTracks(blob, FPS)).toBeNull();
    expect(remuxInputs.open).toBe(open);
  });
});

describe('remux: an abort while the file is finished (review r1 F2)', () => {
  for (const [code, text] of [['USER_CANCELLED', 'Export cancelled by user'], ['SUPERSEDED', 'Export superseded by a newer export x']] as const) {
    it(`${code} at the finalize step: the run fails with it and the finished OPFS file is removed`, async () => {
      fakeOpfs();
      const blob = await clip(30, 1), ctrl = new AbortController(), phases: string[] = [];
      const { run } = await remuxOf(blob, { signal: ctrl.signal, onProgress: (p: { phase: string }) => { phases.push(p.phase); if (p.phase === 'finalize') ctrl.abort(new ExportError(code, text)); } });
      await expect(run).rejects.toMatchObject({ code });
      expect(phases).toContain('finalize');
      expect([...files.keys()].filter(n => /^export-.*\.mp4$/.test(n))).toEqual([]);
    });
  }
  it('no abort: the OPFS file stays and the result names it', async () => {
    fakeOpfs();
    const { run } = await remuxOf(await clip(30, 1)), r = await run;
    expect(r.sink).toBe('opfs'); expect(files.has(r.sinkName!)).toBe(true);
  });
});
