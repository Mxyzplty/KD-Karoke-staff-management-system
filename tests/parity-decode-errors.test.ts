// SPDX-License-Identifier: AGPL-3.0-only
// decodeFrames (parity/g08-export.ts) refuses a video that ffmpeg decodes with an error. ffmpeg writes a damaged frame with the
// others and exits with 0, so a check of the exit code alone takes a damaged picture for a real one.
// The clip is FFV1 with a checksum in every slice: a changed byte in a slice is an error in every ffmpeg version, whatever wrote the clip.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { decodeFrames } from '../parity/g08-export';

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
