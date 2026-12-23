// SPDX-License-Identifier: AGPL-3.0-only
// The tsx child of tests/ui/t27-export.spec.ts (T27 slice 3, step 4). Playwright's loader cannot import parity/g03-synthetic or
// parity/g04-synthetic (they reach parity/runner.ts → normalise.ts's JSON import; tests/ui/t16-expp.spec.ts l.37-40), so this child
// writes the synthetic stored folder and the media and prints what the spec needs as JSON.
//   tsx tests/ui/t27-export-setup.ts G-03|G-04 <dir>
// The media are made by ffmpeg lavfi (black, 1080 × 1920, 30 fps, no audio): S4 3 s, S1 10 s. No fixture store, no Xapp file.
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { G03_EXPORT, G03_FIELDS, G03_FRAME_NAME, writeSyntheticG03 } from '../../parity/g03-synthetic';
import { G04_EXPORT, G04_FRAME_NAME, writeSyntheticG04 } from '../../parity/g04-synthetic';

const [golden, dir] = process.argv.slice(2);
if ((golden !== 'G-03' && golden !== 'G-04') || !dir) throw Error('usage: tsx tests/ui/t27-export-setup.ts G-03|G-04 <dir>');
const black = (file: string, seconds: number) => {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=black:s=1080x1920:r=30:d=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file], { encoding: 'utf8' });
  if (r.status !== 0) throw Error(`ffmpeg ${path.basename(file)}: ${r.stderr}`);
  return file;
};
const ref = path.join(dir, 'ref');
await mkdir(dir, { recursive: true });
if (golden === 'G-03') {
  await writeSyntheticG03(ref, { exportFrames: true });
  console.log(JSON.stringify({ ref, calls: path.join(ref, 'calls.json'), assets: path.join(ref, 'assets.json'), ...G03_FIELDS, frameName: G03_FRAME_NAME,
    stored: G03_EXPORT, media: { S4: black(path.join(dir, 'S4.mp4'), 3) } }));
} else {
  const w = await writeSyntheticG04(ref, { exportFrames: true });
  console.log(JSON.stringify({ ref, calls: path.join(ref, 'calls.json'), assets: path.join(ref, 'assets.json'), toolField: w.toolField, inputField: w.inputField,
    frameName: G04_FRAME_NAME, stored: G04_EXPORT.frames, media: { S1: black(path.join(dir, 'S1.mp4'), 10), S4: black(path.join(dir, 'S4.mp4'), 3) } }));
}
