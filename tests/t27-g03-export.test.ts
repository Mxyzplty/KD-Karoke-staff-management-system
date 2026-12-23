// SPDX-License-Identifier: AGPL-3.0-only
// T27 slice 3, Build 2: `parity --golden G-03 … --export` (parity/g03-export.ts compareExport, the `export` option of parity/g03.ts
// runG03) on a SYNTHETIC stored folder (parity/g03-synthetic.ts, opt-in `exportFrames`). NOT Xapp parity: no stored reference is
// read and no browser runs. Lane A's rulings of 13 Dec 05:51: every comparator check and every seeded fault of Build 5 runs here,
// through the same runner entry cli.ts dispatches to (runG03 with compareExport), with an injected exporter in place of the browser
// export, as tests/t16-golden-export.test.ts does for G-02 / G-07 (T16 W13); the Chromium spec checks the wiring only (Q2). The page's
// weightFace 'keep' comes from a context route on parity-switches.ts with proof counters: served at least once and exactly one
// replacement per served body, else uncompared, never passed (Q1). The exporter reports those counters with its runs.
// Oracle: tickets T27 Build 2, 4 and 5, the settled alpha threshold (8/255) and the acceptance.
// - The stored PNGs and the frames the fake exporter returns are both drawn by the synthetic's oracle drawer (drawG03Frame: each
//   grapheme a filled box with the formula oracle's timing, alpha and offset, parity/oracle/text.ts, on black), never from a run.
//   The fake encodes each export range losslessly (libx264rgb, qp 0), so a clean frame decodes to the stored pixels and only the
//   seeded faults (written into the stored PNGs) can differ.
// - Latin frames: per-grapheme position ±1 px, size ±1 %, mean alpha ±0.01, then SSIM >= 0.98 (A15). Emoji and CJK frames: timing and
//   motion only, and never in A15's count (named as excluded, G-03 decision 2).
// - CJK frames are compared only when a Noto Sans SC file sits in <store>/fonts (the acceptance's CJK line; found as
//   tests/ui/t05-text.spec.ts l.303 finds it): a dummy file here, since no browser draws with it. Without it they skip with T05's notice.
// Lane A's rulings of 13 Dec 06:12: a skipped CJK set leaves the export `uncompared`, never passed (runbook l.43), and a Latin fault
// still fails it (ruling 3); --export needs --assets (the stored S4 asset id → fixture name, as G-18's --assets; ruling 4). Own
// provisional choices: a missing frames/export/ leaves the export `uncompared`; --media takes S4=<file> only. The report's status
// maps to cli.ts's exit code (0 passed, 1 failed, 2 uncompared). A stored frame that is missing leaves the export `uncompared`, never
// passed (acceptance l.552; main session, item 132): the stored set is 420 Latin, 400 emoji and 400 CJK frames (l.549), so the synthetic folder
// passes only on its own counts, given by compareExport's `expected` option.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runG03 } from '../parity/g03';
import { compareExport, type G03Exporter } from '../parity/g03-export';
import { MIN_SSIM, type RangeRun } from '../parity/g08-export';
import { drawG03Frame, G03_EXPORT, G03_EXPORT_FAULTS, G03_EXPORT_STEPS, G03_FIELDS, G03_FRAME_NAME, G03_IDS, png8, writeSyntheticG03, type G03ExportFault, type G03Fault } from '../parity/g03-synthetic';
import { PARITY } from '../apps/web/src/text/parity-switches';
import { resolveFont } from '../apps/web/src/text/font-registry';
import type { ProjectDocument } from '../apps/web/src/store/model';
// decodeFrames, wrapped and passed through (fix 2, F6): each call's file and frame count are logged; no decoded frame is kept.
const decoded = vi.hoisted(() => [] as [string, number][]);
vi.mock('../parity/g08-export', async importOriginal => {
  const real = await importOriginal<typeof import('../parity/g08-export')>();
  return { ...real, decodeFrames: (file: string, frames: number[], width: number, height: number) => { decoded.push([file, frames.length]); return real.decodeFrames(file, frames, width, height); } };
});

const T = 300_000, W = 1080, H = 1920;
const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
let root: string, cache: string;
const encoded = new Map<string, string>();
beforeAll(async () => { root = await mkdtemp(path.join(tmpdir(), 'g03-export-')); cache = path.join(root, 'fake-export'); await mkdir(cache, { recursive: true }); });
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
  for (let f = a; f <= b; f++) if (!p.stdin.write(drawG03Frame(f))) await once(p.stdin, 'drain');
  p.stdin.end();
  const [code] = await done;
  if (code !== 0) throw Error(`ffmpeg: ${err}`);
  encoded.set(key, file);
  return file;
}
type Seen = { doc: ProjectDocument; media: Record<string, string>; ranges: [number, number][] };
type Switches = { served: number; replaced: number[] };
/** The injected exporter: what exportRanges returns for each range, with the oracle-drawn frames in place of the browser's, and the
 *  parity-switches route's counters (one serve, one replacement, unless a case says otherwise). */
const fake = (seen: Seen[], switches: Switches = { served: 1, replaced: [1] }, fonts: { cjk: number } = { cjk: 1 }): G03Exporter => async (doc, media, ranges) => {
  seen.push({ doc: structuredClone(doc), media, ranges });
  const runs: RangeRun[] = [];
  for (const [a, b] of ranges) runs.push({ range: [a, b], file: await encode(a, b), frames: b - a + 1, size: { width: W, height: H }, codec: 'avc1' });
  return { runs, switches, fonts };
};

type Folder = { ref: string; calls: string; assets: string; out: string; s4: string };
const folder = async (name: string, o: { exportFault?: G03ExportFault; fault?: G03Fault; exportSteps?: 'ok-then-refused' | 'refused' } = {}): Promise<Folder> => {
  const ref = path.join(root, name), s4 = path.join(root, `${name}-s4.mp4`);
  await writeSyntheticG03(ref, { exportFrames: true, ...o });
  await writeFile(s4, 'S4 stand-in: recorded by --media, never decoded by the fake exporter');
  return { ref, calls: path.join(ref, 'calls.json'), assets: path.join(ref, 'assets.json'), out: path.join(root, `${name}-out`), s4 };
};
/** A fixture store with (or without) a Noto Sans SC file in fonts/. */
const store = async (name: string, cjk: boolean) => {
  const dir = path.join(root, name);
  await mkdir(path.join(dir, 'fonts'), { recursive: true });
  if (cjk) await writeFile(path.join(dir, 'fonts', 'NotoSansSC-synthetic.otf'), 'not a font: the fake exporter draws no glyphs');
  return dir;
};
/** The synthetic folder's own frame counts, per script and per slot. `ticketCounts` leaves the option out, so compareExport's own counts
 *  (420 / 400 / 400, and 20 in each of 61 slots) apply. */
const OWN = { latin: G03_EXPORT.latin.length, emoji: G03_EXPORT.emoji.length, cjk: G03_EXPORT.cjk.length, slots: { 4: 6, 5: 6, 6: 6, 61: 6 } };
const run = async (f: Folder, o: { store: string; seen?: Seen[]; switches?: Switches; fonts?: { cjk: number }; maxDecodeFrames?: number; exporter?: G03Exporter; ticketCounts?: boolean }) => runG03(f.ref, {
  calls: JSON.parse(await readFile(f.calls, 'utf8')), ...G03_FIELDS, frameName: G03_FRAME_NAME, frameTimeUnit: 'frame', output: f.out,
  assets: JSON.parse(await readFile(f.assets, 'utf8')),
  export: compareExport(f.ref, { frameName: G03_FRAME_NAME, media: { S4: f.s4 }, store: o.store, maxDecodeFrames: o.maxDecodeFrames, exporter: o.exporter ?? fake(o.seen ?? [], o.switches, o.fonts), ...(o.ticketCounts ? {} : { expected: OWN }) }) });
/** N = 60 × (slot − 1) + k, slot 61 = 3600 + k (tickets T27 Build 4). */
const frameOf = (name: string) => { const m = new RegExp(G03_FRAME_NAME).exec(name)!; return 60 * (Number(m[1]) - 1) + Number(m[5]); };
type FrameDiff = { part: string; path: string; slot: number; frame: number; grapheme?: number; check: string; expected: unknown; actual: unknown };

describe('G-03 --export (T27 slice 3; synthetic stored folder and an injected exporter, not Xapp parity)', () => {
  it('passes the clean set: T05\'s check on every frame, A15\'s SSIM on the Latin frames only, emoji and CJK named as excluded', async () => {
    const f = await folder('clean'), seen: Seen[] = [];
    const report = await run(f, { store: await store('store-cjk', true), seen });
    expect(report.status).toBe('passed');
    expect(report.export).toMatchObject({ status: 'passed', diffs: [], alphaThreshold: 8 / 255,
      parity: { weightFace: 'keep', fontChain: 'bundled', served: 1, replaced: [1] },
      frames: { latin: G03_EXPORT.latin.length, emoji: G03_EXPORT.emoji.length, cjk: G03_EXPORT.cjk.length },
      a15: { frames: G03_EXPORT.latin.length, excluded: G03_EXPORT.emoji.length + G03_EXPORT.cjk.length } });
    expect(report.export!.a15.minSsim).toBeGreaterThanOrEqual(MIN_SSIM);
    expect(report.export!.a15.reason).toMatch(/G-03 decision 2/);
    // Slot 61 is compared on both sides of the 121.5 s cut (the continued opacity curve and the pop replay).
    expect(G03_EXPORT.latin.some(n => n.startsWith('slot61-') && frameOf(n) < 3645)).toBe(true);
    expect(G03_EXPORT.latin.some(n => n.startsWith('slot61-') && frameOf(n) >= 3645)).toBe(true);
    // One export session; every stored frame lies in one of its ranges.
    expect(seen).toHaveLength(1);
    for (const n of [...G03_EXPORT.latin, ...G03_EXPORT.emoji, ...G03_EXPORT.cjk]) expect(seen[0].ranges.some(([a, b]) => frameOf(n) >= a && frameOf(n) <= b), n).toBe(true);
    // The exported state: S4 under everything from 0 s, as the '@S4' placeholder the export uploads; s04 kept on the Regular face.
    expect(Object.keys(seen[0].media)).toEqual(['S4']);
    expect(seen[0].doc.items.find(i => i.metadata?.assetId === '@S4')?.display.from).toBe(0);
    const regular = resolveFont('Roboto', 'normal', 'normal')!.variant.face, bold = resolveFont('Roboto', '700', 'normal')!.variant.face;
    expect(regular).not.toBe(bold);
    expect(seen[0].doc.items.find(i => i.id === report.ids[G03_IDS.s04])?.details.fontFamily).toBe(regular);
    expect(PARITY.weightFace).toBe('switch');
  }, T);

  for (const fault of ['box-2px', 'size-2pct', 'alpha-0.02', 'late-1-frame', 'below-ssim'] as G03ExportFault[]) {
    it(`fails the seeded frame fault ${fault} (Build 5) and names its slot, frame index and (for a per-grapheme check) its grapheme`, async () => {
      const f = await folder(`fault-${fault}`, { exportFault: fault }), report = await run(f, { store: await store(`store-${fault}`, true) }), want = G03_EXPORT_FAULTS[fault];
      expect(report.status).toBe('failed');
      expect(report.failed).toBe(0);
      expect(report.export?.status).toBe('failed');
      const diffs = report.export!.diffs as FrameDiff[];
      expect(diffs.length).toBeGreaterThan(0);
      expect(diffs.every(d => d.slot === want.slot && Number.isInteger(d.frame) && d.path.startsWith(`frames/export/slot${String(want.slot).padStart(2, '0')}-`))).toBe(true);
      expect(diffs).toContainEqual(expect.objectContaining({ part: 'frame', check: want.check, frame: want.frame,
        ...want.grapheme === undefined ? {} : { grapheme: want.grapheme } }));
      if (want.check === 'ssim') expect(diffs.find(d => d.check === 'ssim')!.actual as number).toBeLessThan(MIN_SSIM);
    }, T);
  }

  it('fails a seeded failed call (Build 5) and still compares the export', async () => {
    const f = await folder('fault-call', { fault: 'mismatch' }), report = await run(f, { store: await store('store-call', true) });
    expect(report.status).toBe('failed');
    expect(report.failed).toBe(1);
    expect(report.calls.find(s => s.status === 'failed')).toMatchObject({ id: 's61-transformItem-center', tool: 'transformItem' });
    expect(report.export).toMatchObject({ status: 'passed', diffs: [] });
  }, T);

  for (const [name, switches] of [['no serve', { served: 0, replaced: [] }], ['two replacements in one body', { served: 1, replaced: [2] }]] as [string, Switches][]) {
    it(`leaves the export uncompared, never passed, when the parity-switches route proof fails (${name})`, async () => {
      const f = await folder(`switches-${switches.served}-${switches.replaced.join('')}`);
      const report = await run(f, { store: await store(`store-switches-${switches.served}`, true), switches });
      expect(report.status).toBe('uncompared');
      expect(report.export?.status).toBe('uncompared');
      expect(JSON.stringify(report.export)).toMatch(/parity-switches/);
    }, T);
  }

  it('skips the CJK frames with T05\'s notice when the store has no Noto Sans SC file: uncompared, never passed', async () => {
    const f = await folder('no-cjk'), report = await run(f, { store: await store('store-plain', false) });
    expect(report.status).toBe('uncompared');
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], skipped: { cjk: { frames: G03_EXPORT.cjk.length } },
      a15: { frames: G03_EXPORT.latin.length } });
    expect(report.export!.skipped!.cjk.notice).toMatch(/Noto Sans SC/);
    expect(report.export!.skipped!.cjk.notice).toMatch(/\$CUTFRAME_FIXTURES\/fonts/);
  }, T);

  it('still fails a Latin fault when the CJK frames are skipped: a skip never hides a fail', async () => {
    const f = await folder('no-cjk-fault', { exportFault: 'below-ssim' }), report = await run(f, { store: await store('store-plain-fault', false) });
    expect(report.status).toBe('failed');
    expect(report.export).toMatchObject({ status: 'failed', skipped: { cjk: { frames: G03_EXPORT.cjk.length } } });
    expect(report.export!.diffs).toContainEqual(expect.objectContaining({ part: 'frame', check: 'ssim', slot: G03_EXPORT_FAULTS['below-ssim'].slot }));
  }, T);

  it('leaves the export uncompared, never passed, when frames/export/ is missing', async () => {
    const f = await folder('no-frames');
    await rm(path.join(f.ref, 'frames', 'export'), { recursive: true, force: true });
    const report = await run(f, { store: await store('store-none', true) });
    expect(report.status).toBe('uncompared');
    expect(report.export?.status).toBe('uncompared');
    expect(JSON.stringify(report.export)).toMatch(/frames\/export/);
  }, T);

  it('leaves the CJK frames uncompared, never passed, when the store has Noto Sans SC but the export page never fetched it (fix 2, F1)', async () => {
    const f = await folder('cjk-unserved'), report = await run(f, { store: await store('store-cjk-unserved', true), fonts: { cjk: 0 } });
    expect(report.status).toBe('uncompared');
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], fontsServed: { cjk: 0 }, skipped: { cjk: { frames: G03_EXPORT.cjk.length } },
      a15: { frames: G03_EXPORT.latin.length, excluded: G03_EXPORT.emoji.length + G03_EXPORT.cjk.length } });
    expect(report.export!.skipped!.cjk.notice).toMatch(/Noto Sans SC/);
    expect((report.export!.rows as { script: string }[]).some(r => r.script === 'cjk')).toBe(false);
  }, T);

  it('decodes the exported frames in calls of at most maxDecodeFrames frames (fix 2, F6)', async () => {
    const from = decoded.length, f = await folder('decode-chunks');
    const report = await run(f, { store: await store('store-decode', true), maxDecodeFrames: 2 });
    const sizes = decoded.slice(from).filter(([file]) => file.endsWith('.mp4')).map(([, n]) => n);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(2);
    expect(sizes).toHaveLength(15);
    expect(sizes.reduce((x, y) => x + y, 0)).toBe(G03_EXPORT.latin.length + G03_EXPORT.emoji.length + G03_EXPORT.cjk.length);
    expect(report.export).toMatchObject({ status: 'passed', diffs: [] });
  }, T);

  it('exports the state at the last successful stored exportProject, not at a refused one after it (fix 2, F7(e))', async () => {
    const f = await folder('export-steps', { exportSteps: 'ok-then-refused' }), report = await run(f, { store: await store('store-export-steps', true) });
    expect(report.export!.at).toBe(`step ${G03_EXPORT_STEPS.ok} (exportProject)`);
    expect(report.export).toMatchObject({ status: 'passed', diffs: [] });
    expect(report.calls.find(s => s.id === G03_EXPORT_STEPS.refused)).toMatchObject({ status: 'uncompared', note: expect.stringMatching(/did not succeed/) });
  }, T);

  it('leaves the export uncompared, never passed, when every stored exportProject was refused (fix 2, F7(e) rule ii)', async () => {
    const f = await folder('export-refused', { exportSteps: 'refused' }), seen: Seen[] = [], report = await run(f, { store: await store('store-export-refused', true), seen });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], at: `no successful exportProject step (${G03_EXPORT_STEPS.refused} did not succeed)` });
    expect(report.export!.uncompared).toMatch(/did not succeed/);
    expect(seen).toHaveLength(0);
    expect(report.status).toBe('uncompared');
    expect(report.calls.find(s => s.id === G03_EXPORT_STEPS.refused)).toMatchObject({ status: 'uncompared', note: expect.stringMatching(/did not succeed/) });
  }, T);

  it('refuses --export without --assets, a --media other than S4 and --media without --export, before anything runs', async () => {
    const f = await folder('cli');
    const base = ['--golden', 'G-03', '--xapp-ref', f.ref, '--calls', f.calls, '--tool-field', G03_FIELDS.toolField, '--input-field', G03_FIELDS.inputField,
      '--frame-name', G03_FRAME_NAME, '--frame-time-unit', 'frame', '--output', f.out];
    const cases: [string[], RegExp][] = [
      [['--export'], /--export needs --assets/],
      [['--export', '--assets', f.assets, '--media', `S1=${f.s4}`], /--media takes S4=<file>/],
      [['--media', `S4=${f.s4}`], /--media is only used with --export/],
    ];
    for (const [extra, message] of cases) {
      const r = spawnSync(process.execPath, [TSX, 'parity/cli.ts', ...base, ...extra], { encoding: 'utf8', timeout: 120_000 });
      expect(r.stderr, extra.join(' ')).toMatch(message);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
    }
  }, T);

  it('still fails a failed export of a CJK-only range when the font is in the store but unserved: a skip never hides a fail (fix 3, R1)', async () => {
    // Frame 330 (slot 6, k30, CJK) is an export range of its own: frames 310 and 359 lie more than CLUSTER_GAP (15) frames away.
    const seen: Seen[] = [], inner = fake(seen, undefined, { cjk: 0 }), failing = 'synthetic: the export of frames 330-330 failed';
    const exporter: G03Exporter = async (doc, media, ranges, out) => { const r = await inner(doc, media, ranges, out); return { ...r, runs: r.runs.map(x => x.range[0] === 330 && x.range[1] === 330 ? { range: x.range, error: failing } : x) }; };
    const f = await folder('cjk-unserved-error'), report = await run(f, { store: await store('store-cjk-unserved-error', true), exporter });
    expect(seen[0].ranges).toContainEqual([330, 330]);
    expect(report.export?.status).toBe('failed');
    expect(report.export).toMatchObject({ fontsServed: { cjk: 0 }, skipped: { cjk: { frames: G03_EXPORT.cjk.length } } });
    expect(report.export!.diffs).toEqual([expect.objectContaining({ part: 'frame', check: 'export', slot: 6, frame: 330, actual: failing })]);
    expect(report.status).toBe('failed');
  }, T);

  // Fix 4: k30 is never a slot's last stored frame, so taking it away leaves every other frame of the slot comparable.
  const stored = (f: Folder, name: string) => path.join(f.ref, 'frames', 'export', name);

  it('leaves the export uncompared, never passed, when stored frames are missing, and names each script that is short (fix 4)', async () => {
    const f = await folder('missing-frames');
    for (const n of ['slot04-pop-x1-latin-k30.png', 'slot05-pop-x1-emoji-k30.png', ...G03_EXPORT.cjk]) await rm(stored(f, n));
    const report = await run(f, { store: await store('store-missing-frames', true) });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], uncompared: expect.stringMatching(/latin 11 of 12, emoji 5 of 6, cjk 0 of 6/) });
    expect(report.status).toBe('uncompared');
  }, T);

  it('does not count a frame that is stored under two names for a missing one (fix 4)', async () => {
    const f = await folder('missing-doubled');
    await copyFile(stored(f, 'slot04-pop-x1-latin-k59.png'), stored(f, 'slot04-pop-x2-latin-k59.png'));
    await rm(stored(f, 'slot04-pop-x1-latin-k30.png'));
    const report = await run(f, { store: await store('store-missing-doubled', true) });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], uncompared: expect.stringMatching(/latin 11 of 12/) });
    expect(report.status).toBe('uncompared');
  }, T);

  it('still fails a difference in the frames that are there, and names the missing ones beside it (fix 4)', async () => {
    const f = await folder('missing-fault', { exportFault: 'below-ssim' });
    await rm(stored(f, 'slot04-pop-x1-latin-k30.png'));
    const report = await run(f, { store: await store('store-missing-fault', true) });
    expect(report.export).toMatchObject({ status: 'failed', uncompared: expect.stringMatching(/latin 11 of 12/) });
    expect(report.export!.diffs).toContainEqual(expect.objectContaining({ part: 'frame', check: 'ssim', slot: G03_EXPORT_FAULTS['below-ssim'].slot, frame: G03_EXPORT_FAULTS['below-ssim'].frame }));
    expect(report.status).toBe('failed');
  }, T);

  it('expects the ticket\'s 420 / 400 / 400 frames: a smaller folder passes only on counts given by the option, and the report prints them (fix 4)', async () => {
    const f = await folder('ticket-counts'), dir = await store('store-ticket-counts', true), report = await run(f, { store: dir, ticketCounts: true });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], expected: { latin: 420, emoji: 400, cjk: 400, from: 'tickets T27' },
      uncompared: expect.stringMatching(/latin 12 of 420, emoji 6 of 400, cjk 6 of 400/) });
    expect(report.status).toBe('uncompared');
    expect((await run(f, { store: dir })).export).toMatchObject({ status: 'passed', expected: { ...OWN, from: 'the expected option' } });
  }, T);

  it('leaves the export uncompared when a slot lacks a frame and another slot has one too many, although the script\'s count is full (fix 5)', async () => {
    const f = await folder('missing-extra'), extra = 'slot61-pop-x1-latin-k30.png';
    await rm(stored(f, 'slot04-pop-x1-latin-k30.png'));
    await writeFile(stored(f, extra), png8(W, H, drawG03Frame(frameOf(extra))));
    const report = await run(f, { store: await store('store-missing-extra', true) });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], frames: { latin: 12, emoji: 6, cjk: 6 }, uncompared: expect.stringContaining('there: slot 4 (latin) 5 of 6)') });
    expect(report.status).toBe('uncompared');
  }, T);

  it('expects 20 frames in each of the ticket\'s 61 slots, and names every slot that is short (fix 5)', async () => {
    const f = await folder('ticket-slots'), report = await run(f, { store: await store('store-ticket-slots', true), ticketCounts: true });
    expect(report.export).toMatchObject({ status: 'uncompared', expected: { slots: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [i + 1, 20])) } });
    const said = report.export!.uncompared!;
    for (const slot of ['slot 1 0 of 20', 'slot 4 (latin) 6 of 20', 'slot 5 (emoji) 6 of 20', 'slot 6 (cjk) 6 of 20', 'slot 60 0 of 20', 'slot 61 (latin) 6 of 20']) expect(said).toContain(slot);
    expect(said.match(/ of 20/g)).toHaveLength(61);
  }, T);

  it('leaves the export uncompared, with 0 frames there, when frames/export/ holds no stored frame (fix 5)', async () => {
    const f = await folder('empty'), seen: Seen[] = [];
    for (const n of [...G03_EXPORT.latin, ...G03_EXPORT.emoji, ...G03_EXPORT.cjk]) await rm(stored(f, n));
    const report = await run(f, { store: await store('store-empty', true), seen });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], frames: { latin: 0, emoji: 0, cjk: 0 },
      uncompared: expect.stringContaining('there: latin 0 of 12, emoji 0 of 6, cjk 0 of 6, slot 4 0 of 6, slot 5 0 of 6, slot 6 0 of 6, slot 61 0 of 6)') });
    expect(report.status).toBe('uncompared');
    expect(seen).toEqual([]);
  }, T);

  it('names the missing stored frames also when the parity-switches proof fails (fix 5)', async () => {
    const f = await folder('missing-proof');
    await rm(stored(f, 'slot04-pop-x1-latin-k30.png'));
    const report = await run(f, { store: await store('store-missing-proof', true), switches: { served: 0, replaced: [] } });
    expect(report.export).toMatchObject({ status: 'uncompared', diffs: [], uncompared: expect.stringMatching(/latin 11 of 12.*route proof failed/) });
    expect(report.status).toBe('uncompared');
  }, T);
});
