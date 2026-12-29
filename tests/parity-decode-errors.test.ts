// SPDX-License-Identifier: AGPL-3.0-only
// The parity tools that decode with ffmpeg (parity/g08-export.ts, oracle/frame.ts, reference.ts, s1-counter.ts, g09.ts) refuse a file
// that ffmpeg or ffprobe reads with an error. ffmpeg writes a damaged frame with the others and exits with 0, so a check of the exit
// code alone takes a damaged picture for a real one.
// The clip is FFV1 with a checksum in every slice: a changed byte in a slice is an error in every ffmpeg version, whatever wrote the clip.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeFrames } from '../parity/g08-export';
import { decodeMedia } from '../parity/g09';
import { fixtureSource } from '../parity/oracle/frame';
import { importReference } from '../parity/reference';
import { S1_FRAMES, counterCrops } from '../parity/s1-counter';

const W = 128, H = 128, FRAMES = [0, 1, 2];
const ffmpeg = (args: string[]) => spawnSync('ffmpeg', ['-v', 'error', ...args]);
let dir: string, whole: string, damaged: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'decode-errors-')); whole = path.join(dir, 'whole.mkv'); damaged = path.join(dir, 'damaged.mkv');
  const r = ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30`, '-frames:v', String(FRAMES.length), '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1', whole]);
  if (r.status !== 0) throw Error(`ffmpeg: ${r.stderr}`);
  const bytes = await readFile(whole);
  bytes[Math.floor(bytes.length * .45)] ^= 0xff; // inside the second of the three frames
  await writeFile(damaged, bytes);
});
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe('decodeFrames: an error that ffmpeg reports is a failure, also with exit code 0', () => {
  it('the case is real: ffmpeg names the damage, writes all three frames and exits with 0', () => {
    const r = ffmpeg(['-i', damaged, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
    expect(String(r.stderr)).toMatch(/slice CRC mismatch/);
    expect(r.stdout.length).toBe(FRAMES.length * W * H * 4);
    expect(r.status).toBe(0);
  });
  it('decodes the whole clip', () => {
    expect([...decodeFrames(whole, FRAMES, W, H).keys()]).toEqual(FRAMES);
  });
  it('refuses the damaged clip with ffmpeg\'s own message', () => {
    expect(() => decodeFrames(damaged, FRAMES, W, H)).toThrow(/slice CRC mismatch/);
  });
});

/** Makes `name` with ffmpeg, and a damaged copy of it: one changed byte at 45 % of the file, or what `damage` returns. */
async function pair(name: string, args: string[], damage = (b: Buffer) => { b[Math.floor(b.length * .45)] ^= 0xff; return b; }): Promise<[string, string]> {
  const good = path.join(dir, name), bad = path.join(dir, `damaged-${name}`), r = ffmpeg([...args, good]);
  if (r.status !== 0) throw Error(`ffmpeg: ${r.stderr}`);
  await writeFile(bad, damage(await readFile(good)));
  return [good, bad];
}

describe('fixtureSource (parity/oracle/frame.ts)', () => {
  const show = (source: ReturnType<typeof fixtureSource>, name: string, timeMs: number) =>
    source({ id: 'c', type: 'video', trackId: 'V1', display: { from: 0, to: 100 }, details: { src: `fixture://${name}` } }, timeMs)!;
  it('refuses a clip in which ffprobe reports damage, also when the frame asked for is a whole one', () => {
    expect(() => show(fixtureSource(dir), 'damaged.mkv', 0)).toThrow(/slice CRC mismatch/);
  });
  // ffprobe runs once per file, so a file damaged after the first frame is read by ffmpeg alone.
  it('refuses a frame that ffmpeg decodes with an error', async () => {
    const source = fixtureSource(dir), file = path.join(dir, 'changed.mkv');
    await copyFile(whole, file);
    expect(show(source, 'changed.mkv', 40)).toMatchObject({ width: W, height: H });
    await copyFile(damaged, file);
    expect(() => show(source, 'changed.mkv', 40)).toThrow(/slice CRC mismatch/);
  });
});

describe('importReference (parity/reference.ts)', () => {
  const LOST = /overread|error y=/; // the picture data ends too early
  let good: string, bad: string;
  beforeAll(async () => {
    [good, bad] = await pair('frame.jpg', ['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}`, '-frames:v', '1'], b => Buffer.concat([b.subarray(0, b.length >> 1), b.subarray(-2)]));
  });
  const run = async (name: string, frame: string) => {
    const capture = path.join(dir, name); await mkdir(path.join(capture, 'frames'), { recursive: true });
    await copyFile(frame, path.join(capture, 'frames/E-0.jpg'));
    return importReference(capture, path.join(dir, `${name}-out`), { frames: 'frames', timeFrom: 'name-ms' });
  };
  it('the case is real: half of a JPEG still gives a picture of the full size and exit code 0', () => {
    const r = ffmpeg(['-i', bad, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-']);
    expect(String(r.stderr)).toMatch(LOST);
    expect(r.stdout.length).toBe(W * H * 4);
    expect(r.status).toBe(0);
  });
  it('imports the whole frame', async () => { expect((await run('capture', good)).written).toEqual(['frames.json']); });
  it('refuses the damaged frame with ffmpeg\'s own message', async () => { await expect(run('damaged-capture', bad)).rejects.toThrow(LOST); });
});

describe('counterCrops (parity/s1-counter.ts)', () => {
  let good: string, bad: string;
  beforeAll(async () => { // S1's length, and large enough for the counter region
    [good, bad] = await pair('counter.mkv', ['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=30,pad=840:800`, '-frames:v', String(S1_FRAMES), '-c:v', 'ffv1', '-level', '3', '-g', '1', '-slicecrc', '1']);
  }, 60_000);
  it('the case is real: ffmpeg names the damage, writes every frame and exits with 0', () => {
    const r = ffmpeg(['-i', bad, '-vf', 'crop=2:2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']);
    expect(String(r.stderr)).toMatch(/slice CRC mismatch/);
    expect(r.stdout.length).toBe(S1_FRAMES * 2 * 2 * 3);
    expect(r.status).toBe(0);
  });
  it('reads the whole clip', () => { expect(counterCrops(good).length).toBe(S1_FRAMES); });
  it('refuses the damaged clip with ffmpeg\'s own message', () => { expect(() => counterCrops(bad)).toThrow(/slice CRC mismatch/); });
});

// Sound has no fixed size here: ffmpeg leaves the damaged part out, and what follows moves forward.
describe('decodeMedia (parity/g09.ts)', () => {
  const RATE = 48_000, SECONDS = 2;
  let good: string, bad: string;
  beforeAll(async () => { [good, bad] = await pair('sound.oga', ['-f', 'lavfi', '-i', `sine=sample_rate=${RATE}:duration=${SECONDS}`, '-c:a', 'flac']); });
  it('the case is real: ffmpeg names the damaged page, writes the rest and exits with 0', () => {
    const r = ffmpeg(['-i', bad, '-f', 'f32le', '-ac', '2', '-ar', String(RATE), '-']);
    expect(String(r.stderr)).toMatch(/CRC mismatch/);
    expect(r.stdout.length).toBeGreaterThan(0);
    expect(r.stdout.length).toBeLessThan(RATE * SECONDS * 2 * 4);
    expect(r.status).toBe(0);
  });
  it('decodes the whole sound', async () => { expect((await decodeMedia(good)).map(c => c.length)).toEqual([RATE * SECONDS, RATE * SECONDS]); });
  it('refuses the damaged sound with ffmpeg\'s own message', async () => { await expect(decodeMedia(bad)).rejects.toThrow(/CRC mismatch/); });
});
