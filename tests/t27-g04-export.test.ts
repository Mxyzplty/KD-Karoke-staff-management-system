// SPDX-License-Identifier: AGPL-3.0-only
// T27 slice 3, Build 3: `parity --golden G-04 --export` (parity/g04-export.ts compareExport, the `export` option of parity/g04.ts
// runG04) on a SYNTHETIC stored folder (parity/g04-synthetic.ts, opt-in `exportFrames`). NOT Xapp parity: no stored reference is
// read and no browser runs. Lane A's rulings of 13 Dec 05:51 (Q2): the checks and the seeded fault run here, through the same runner
// entry cli.ts dispatches to (runG04 with compareExport), with an injected exporter in place of the browser export (the W13 pattern
// of tests/t16-golden-export.test.ts). The Chromium spec checks the wiring only.
// Oracle: tickets T27 Build 3 and 4, "What is stored for G-04" (1080 × 1920, 30 fps, frames named ex-<group>-<name>-t<s>s-f<f>.png,
// paired by f; the exported project is the calls up to x001), Build 5 and the acceptance ("passes on a clean synthetic frame set and
// fails on one frame below SSIM 0.98"; a missing part leaves the run uncompared, never passed).
// - The stored PNGs and the fake export's frames are both drawn by the synthetic's oracle drawer (drawG04Frame: the oracle's shape
//   and mask coverage, parity/oracle/masks.ts, on black), never from a run; the fake encodes losslessly (libx264rgb, qp 0).
// - "Passes" is read as the export passing (lane A 13 Dec 06:12, ruling 2): the mask steps stay uncompared (T12 compares them), so
//   the whole report stays `uncompared` (exit 2) on a clean set, as without --export (tests/t06-g04.test.ts 1.a, 5b), and `failed`
//   (exit 1) on the fault; cli.ts maps the status to the exit code.
// --export needs --frame-name, --frame-time-unit and --assets (ruling 4: the stored S1 and S4 asset ids → fixture names; without
// --export, --assets stays refused, t06-g04 5c), and --media takes S1=<file> or S4=<file> (own provisional choice).
// A stored frame that is missing leaves the export `uncompared`, never passed (acceptance l.552; main session, item 132): the stored set is 70
// frames (Build 3), so the synthetic folder passes only on its own frames, given by compareExport's `expected` option.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runG04 } from '../parity/g04';
import { compareExport, type G04Exporter } from '../parity/g04-export';
import { MIN_SSIM, type RangeRun } from '../parity/g08-export';
import { drawG04Frame, G04_EXPORT, G04_EXPORT_FAULT, G04_FRAME_NAME, G04_REFUSED_EXPORT, writeSyntheticG04 } from '../parity/g04-synthetic';
import type { ProjectDocument } from '../apps/web/src/store/model';

const T = 300_000, W = 1080, H = 1920;
const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
let root: string, cache: string;
const encoded = new Map<string, string>();
beforeAll(async () => { root = await mkdtemp(path.join(tmpdir(), 'g04-export-')); cache = path.join(root, 'fake-export'); await mkdir(cache, { recursive: true }); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

/** Frames a…b drawn by the synthetic's oracle drawer, encoded losslessly; one file per range, kept for the whole file. */
async function encode(a: number, b: number): Promise<string> {
  const key = `${a}-${b}`, hit = encoded.get(key);
  if (hit) return hit;
  const file = path.join(cache, `frames-${key}.mp4`);
  const p = spawn('ffmpeg', ['-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', `${W}x${H}`, '-r', '30', '-i', '-', '-c:v', 'libx264rgb', '-qp', '0', '-preset', 'ultrafast', file]);
  let err = '';
  p.stderr.on('data', d => { err += d; });
  const done = once(p, 'close');
  for (let f = a; f <= b; f++) if (!p.stdin.write(drawG04Frame(f))) await once(p.stdin, 'drain');
  p.stdin.end();
  const [code] = await done;
  if (code !== 0) throw Error(`ffmpeg: ${err}`);
  encoded.set(key, file);
  return file;
}
type Seen = { doc: ProjectDocument; media: Record<string, string>; ranges: [number, number][] };
const fake = (seen: Seen[]): G04Exporter => async (doc, media, ranges) => {
  seen.push({ doc: structuredClone(doc), media, ranges });
  const runs: RangeRun[] = [];
  for (const [a, b] of ranges) runs.push({ range: [a, b], file: await encode(a, b), frames: b - a + 1, size: { width: W, height: H }, codec: 'avc1' });
  return runs;
};

const folder = async (name: string, o: { exportFault?: boolean; refusedExport?: boolean; x001Refused?: boolean } = {}) => {
  const dir = path.join(root, name), written = await writeSyntheticG04(dir, { exportFrames: true, ...o });
  const s1 = path.join(root, `${name}-s1.mp4`), s4 = path.join(root, `${name}-s4.mp4`);
  await writeFile(s1, 'S1 stand-in: recorded by --media, never decoded by the fake exporter');
  await writeFile(s4, 'S4 stand-in: recorded by --media, never decoded by the fake exporter');
  return { dir, ...written, assets: path.join(dir, 'assets.json'), out: path.join(root, `${name}-out`), s1, s4 };
};
type Folder = Awaited<ReturnType<typeof folder>>;
/** The synthetic folder's own frames are given as `expected`; `ticketCount` leaves the option out, so compareExport's own 70 apply. */
const run = async (f: Folder, seen: Seen[] = [], ticketCount = false) => runG04(f.dir, { calls: f.calls, toolField: f.toolField, inputField: f.inputField, blockBase: f.blockBase, output: f.out,
  assets: JSON.parse(await readFile(f.assets, 'utf8')),
  export: compareExport(f.dir, { frameName: G04_FRAME_NAME, frameTimeUnit: 'frame', media: { S1: f.s1, S4: f.s4 }, exporter: fake(seen), ...(ticketCount ? {} : { expected: G04_EXPORT.frames.map(frameOf) }) }) });
type Report = Awaited<ReturnType<typeof runG04>>;
const steps = (r: Report) => r.parts.flatMap(p => p.steps);
/** Frame f from a stored name (tickets: pair by f). */
const frameOf = (name: string) => Number(new RegExp(G04_FRAME_NAME).exec(name)![4]);

describe('G-04 --export (T27 slice 3; synthetic stored folder and an injected exporter, not Xapp parity)', () => {
  it('passes the clean frame set at SSIM >= 0.98 and exports the project built by the calls up to x001, masks and media included', async () => {
    const f = await folder('clean'), seen: Seen[] = [], report = await run(f, seen);
    expect(report.export).toMatchObject({ status: 'passed', diffs: [], frames: G04_EXPORT.frames.length });
    expect(report.export!.minSsim).toBeGreaterThanOrEqual(MIN_SSIM);
    expect(report.failed).toBe(0);
    // The mask steps are applied for the export but compared by T12: uncompared, so the report is never `passed`.
    const masks = steps(report).filter(s => /mask/i.test(s.tool ?? ''));
    expect(masks.length).toBeGreaterThan(0);
    for (const s of masks) { expect(s.status, s.id).toBe('uncompared'); expect(s.note, s.id).toMatch(/T12/); }
    expect(report.status).toBe('uncompared');
    // Nothing else hides in `uncompared` (lane A 06:12, ruling 2): every non-passed row is a T12 mask step, C00's captureFrame, or the
    // x001 exportProject row, whose state is compared in report.export (the landed g02 / g07 / g08 / g18 pattern).
    const open = steps(report).filter(s => s.status !== 'passed');
    for (const s of open) { expect(s.status, s.id).toBe('uncompared'); expect(/mask/i.test(s.tool ?? '') || s.tool === 'captureFrame' || s.tool === 'exportProject', s.id).toBe(true); }
    expect(open.filter(s => s.tool === 'exportProject')).toHaveLength(1);
    expect(open.find(s => s.tool === 'exportProject')!.note).toMatch(/report\.export/);
    // One export session; every stored frame lies in one of its ranges.
    expect(seen).toHaveLength(1);
    for (const n of G04_EXPORT.frames) expect(seen[0].ranges.some(([a, b]) => frameOf(n) >= a && frameOf(n) <= b), n).toBe(true);
    // The exported state: the shapes up to x001 (not the one after it), the masked items, S1 and S4 as '@' placeholders.
    const items = seen[0].doc.items;
    expect(items.filter(i => i.type === 'shape')).toHaveLength(G04_EXPORT.shapes);
    expect(items.filter(i => (i.masks?.length ?? 0) > 0)).toHaveLength(G04_EXPORT.masked);
    expect(items.some(i => i.metadata?.assetId === '@S4')).toBe(true);
    expect(items.some(i => i.metadata?.assetId === '@S1')).toBe(true);
    expect(Object.keys(seen[0].media).sort()).toEqual(['S1', 'S4']);
  }, T);

  it('fails one stored frame below SSIM 0.98 and names its file and frame', async () => {
    const f = await folder('below', { exportFault: true }), report = await run(f);
    expect(report.status).toBe('failed');
    expect(report.export?.status).toBe('failed');
    expect(report.export!.diffs).toEqual([expect.objectContaining({ part: 'frame', path: `frames/export/${G04_EXPORT_FAULT.file}.ssim`, frame: G04_EXPORT_FAULT.frame })]);
    expect(report.export!.diffs[0].actual as number).toBeLessThan(MIN_SSIM);
  }, T);

  it('leaves the export uncompared, never passed, when frames/export/ is missing', async () => {
    const f = await folder('no-frames');
    await rm(path.join(f.dir, 'frames', 'export'), { recursive: true, force: true });
    const report = await run(f);
    expect(report.status).toBe('uncompared');
    expect(report.export?.status).toBe('uncompared');
    expect(JSON.stringify(report.export)).toMatch(/frames\/export/);
  }, T);

  it('exports the state at x001, the last successful exportProject, not at a refused one after A07 (fix 2, F7(e))', async () => {
    const f = await folder('refused-export', { refusedExport: true }), seen: Seen[] = [], report = await run(f, seen);
    expect(report.export!.at).toBe('step x001 (exportProject)');
    expect(seen[0].doc.items.filter(i => i.type === 'shape')).toHaveLength(G04_EXPORT.shapes);
    expect(steps(report).find(s => s.id === G04_REFUSED_EXPORT)).toMatchObject({ status: 'uncompared', note: expect.stringMatching(/did not succeed/) });
  }, T);

  it('leaves the export uncompared, never passed, when the stored x001 was refused (fix 2, F7(e) rule ii)', async () => {
    const f = await folder('x001-refused', { x001Refused: true }), seen: Seen[] = [], report = await run(f, seen);
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], at: 'no successful exportProject step (x001 did not succeed)' });
    expect(report.export!.uncompared).toMatch(/did not succeed/);
    expect(seen).toHaveLength(0);
    expect(report.status).toBe('uncompared');
  }, T);

  it('refuses --export without its required flags, a --media other than S1 or S4 and a --frame-name that pairs the wrong time, before anything runs', async () => {
    const f = await folder('cli');
    const base = ['--golden', 'G-04', '--xapp-ref', f.dir, '--calls', path.join(f.dir, 'calls.json'), '--tool-field', f.toolField, '--input-field', f.inputField, '--output', f.out];
    const full = ['--export', '--frame-name', G04_FRAME_NAME, '--frame-time-unit', 'frame', '--assets', f.assets];
    const cases: [string[], RegExp[]][] = [
      [['--export'], [/--frame-name/, /--frame-time-unit/, /--assets/]],
      [[...full, '--media', `S2c=${f.s1}`], [/--media takes S1=<file> or S4=<file>/]],
      // Group 3 stops at the decimal point, so t0.5s gives 0 and not frame 15 (tickets T27 Build 4; review Minor 7).
      [['--export', '--frame-name', String.raw`^ex-(s|m|mm|m2)-(.+)-t(\d+)(?:\.\d+)?s-f(\d+)\.png$`, '--frame-time-unit', 'frame', '--assets', f.assets], [/--frame-name does not map/, /want 15/]],
    ];
    for (const [extra, messages] of cases) {
      const r = spawnSync(process.execPath, [TSX, 'parity/cli.ts', ...base, ...extra], { encoding: 'utf8', timeout: 120_000 });
      for (const m of messages) expect(r.stderr, extra.join(' ')).toMatch(m);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
    }
  }, T);

  it('leaves the export uncompared, never passed, when a stored frame is missing, and names the count (fix 4)', async () => {
    const f = await folder('missing-frame');
    await rm(path.join(f.dir, 'frames', 'export', 'ex-s-ellipse-t10.5s-f315.png'));
    const report = await run(f);
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], frames: 5, uncompared: expect.stringMatching(/5 of 6/) });
    expect(report.status).toBe('uncompared');
  }, T);

  it('still fails a difference in the frames that are there, and names the missing count beside it (fix 4)', async () => {
    const f = await folder('missing-fault', { exportFault: true });
    await rm(path.join(f.dir, 'frames', 'export', 'ex-s-ellipse-t10.5s-f315.png'));
    const report = await run(f);
    expect(report.export).toMatchObject({ status: 'failed', uncompared: expect.stringMatching(/5 of 6/) });
    expect(report.export!.diffs).toEqual([expect.objectContaining({ part: 'frame', path: `frames/export/${G04_EXPORT_FAULT.file}.ssim`, frame: G04_EXPORT_FAULT.frame })]);
    expect(report.status).toBe('failed');
  }, T);

  it('expects the ticket\'s 70 frames: a smaller folder passes only on a count given by the option, and the report prints it (fix 4)', async () => {
    const f = await folder('ticket-count'), report = await run(f, [], true);
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], expected: { frames: 70, from: 'tickets T27' }, uncompared: expect.stringMatching(/6 of 70/) });
    expect(report.status).toBe('uncompared');
    expect((await run(f)).export).toMatchObject({ status: 'passed', expected: { frames: G04_EXPORT.frames.length, from: 'the expected option' } });
  }, T);

  it('leaves the export uncompared when a stored frame is missing and another one is too many, although the count is full (fix 5)', async () => {
    const f = await folder('missing-extra'), at = (name: string) => path.join(f.dir, 'frames', 'export', name);
    await rename(at('ex-s-ellipse-t10.5s-f315.png'), at('ex-s-ellipse-t10.6s-f318.png'));
    const report = await run(f);
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], frames: 6, uncompared: expect.stringContaining('there: 5 of 6; missing: f315)') });
    expect(report.status).toBe('uncompared');
  }, T);

  it('expects the ticket\'s frames f = 15 + 30 × i for i = 0 to 69, and names every one that is missing (fix 5)', async () => {
    const f = await folder('ticket-frames'), report = await run(f, [], true), own = G04_EXPORT.frames.map(frameOf);
    const missing = Array.from({ length: 70 }, (_, i) => 15 + 30 * i).filter(n => !own.includes(n)).map(n => `f${n}`);
    expect(missing).toHaveLength(64);
    expect(report.export).toMatchObject({ status: 'uncompared', uncompared: expect.stringContaining(`there: 6 of 70; missing: ${missing.join(', ')})`) });
  }, T);

  it('leaves the export uncompared, with 0 frames there, when frames/export/ holds no stored frame (fix 5)', async () => {
    const f = await folder('empty'), seen: Seen[] = [];
    for (const n of G04_EXPORT.frames) await rm(path.join(f.dir, 'frames', 'export', n));
    const report = await run(f, seen);
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], frames: 0, uncompared: expect.stringContaining('there: 0 of 6; missing: f15, f135, f165, f315, f465, f615)') });
    expect(report.status).toBe('uncompared');
    expect(seen).toEqual([]);
  }, T);
});
