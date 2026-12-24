// SPDX-License-Identifier: AGPL-3.0-only
// T27 slice 3, step 4 (heavy, Windows and Ubuntu): the WIRING of `parity --golden G-03|G-04 … --export` through Cutframe's real export
// in headless Chromium (parity/g08-export.ts exportRanges, unchanged), on the synthetic stored folders. Lane A's ruling Q2 (13 Dec
// 05:51): the comparator checks and every seeded fault run in vitest with an injected exporter (tests/t27-g03-export.test.ts,
// tests/t27-g04-export.test.ts); this spec checks only that the real path is reached and reports what it must. It gives NO parity
// verdict: the G-03 stored frames are the oracle's boxes, not glyphs (scope §3), so their frame diffs are expected and not asserted.
// The synthetic folders and the lavfi media come from a tsx child (tests/ui/t27-export-setup.ts), and the CLI runs in a second tsx
// child (as tests/ui/t16-expp.spec.ts l.65-71): Playwright's loader cannot import the parity runners. No fixture store is needed; the
// CJK frames are compared only when a Noto Sans SC file sits in $CUTFRAME_FIXTURES/fonts, and are skipped with T05's notice if not.
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ffmpegAvailable } from '../media-fixtures';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the media and decodes the exported frames');
test.describe.configure({ mode: 'serial' });

const REPO = fileURLToPath(new URL('../..', import.meta.url)), TSX = path.join(REPO, 'node_modules/tsx/dist/cli.mjs');
const RUN_MS = 840_000;
const sha256 = (f: string) => createHash('sha256').update(readFileSync(f)).digest('hex');
type Setup = { ref: string; calls: string; assets: string; toolField: string; inputField: string; frameName: string; stored: unknown; media: Record<string, string> };
function setup(golden: 'G-03' | 'G-04') {
  const dir = path.join(tmpdir(), 'cutframe-t27-export', randomUUID());
  mkdirSync(dir, { recursive: true });
  const r = spawnSync(process.execPath, [TSX, 'tests/ui/t27-export-setup.ts', golden, dir], { encoding: 'utf8', timeout: 300_000, cwd: REPO });
  expect(r.status, `t27-export-setup ${golden}: ${r.stderr || r.error}`).toBe(0);
  return { dir, ...JSON.parse(r.stdout) as Setup };
}
/** One CLI run. A usage error exits 1 with nothing on stdout, so the report must parse: that is what tells a run from a refusal. */
function cli(s: Setup & { dir: string }, golden: string) {
  const args = ['parity/cli.ts', '--golden', golden, '--xapp-ref', s.ref, '--calls', s.calls, '--tool-field', s.toolField, '--input-field', s.inputField,
    '--frame-name', s.frameName, '--frame-time-unit', 'frame', '--export', '--assets', s.assets, ...Object.entries(s.media).flatMap(([k, f]) => ['--media', `${k}=${f}`]),
    '--output', path.join(s.dir, 'out')];
  const r = spawnSync(process.execPath, [TSX, ...args], { encoding: 'utf8', maxBuffer: 1 << 26, timeout: RUN_MS, cwd: REPO });
  test.info().annotations.push({ type: 'cli', description: `exit ${r.status}; stderr ${(r.stderr ?? '').slice(-2000)}` });
  expect([0, 1, 2], `${golden} --export: exit ${r.status} (${r.error ?? ''}) ${r.stderr}`).toContain(r.status);
  const report = JSON.parse(r.stdout) as Record<string, any>;
  expect(r.status, `${golden} --export: the exit code of '${report.status}'`).toBe(({ passed: 0, failed: 1, uncompared: 2 } as Record<string, number>)[report.status]);
  return report;
}
/** The real export ran for every cluster of stored frames: each range has its file and no error. */
function exported(ex: Record<string, any>) {
  expect(ex.ranges.length, 'clusters exported').toBeGreaterThan(0);
  for (const r of ex.ranges) { expect(r.error, `range ${r.range}`).toBeNull(); expect(r.file, `range ${r.range}`).toEqual(expect.stringMatching(/frames-\d+-\d+\.mp4$/)); }
}
const viaMedia = (s: Setup, name: string) => ({ name, file: path.resolve(s.media[name]), sha256: sha256(s.media[name]), check: 'recorded, not checked (--media)' });

test('G-03 --export: the real export runs under weightFace "keep" (route proof), every stored frame is decoded and paired, CJK compared or skipped with T05\'s notice', async () => {
  test.setTimeout(RUN_MS + 360_000);
  const s = setup('G-03'), stored = s.stored as { latin: string[]; emoji: string[]; cjk: string[] };
  const report = cli(s, 'G-03'), ex = report.export;
  expect(report).toMatchObject({ golden: 'G-03', scope: 'calls and export' });
  expect(report.failed, 'the call replay is unchanged by the export').toBe(0);
  expect(ex, 'report.export').toBeDefined();
  // Q1 (a): the module was served at least once, with exactly one weightFace default replaced in each body.
  expect(ex.parity).toMatchObject({ weightFace: 'keep', fontChain: 'bundled' });
  expect(ex.parity.served).toBeGreaterThanOrEqual(1);
  expect(ex.parity.replaced).toStrictEqual(Array(ex.parity.served).fill(1));
  expect(ex.parity.bundled, "fontChain 'bundled' in each body").toStrictEqual(Array(ex.parity.served).fill(1));
  expect(ex.uncompared ?? '').not.toMatch(/parity-switches route proof failed/);
  exported(ex);
  expect(ex.media).toMatchObject([viaMedia(s, 'S4')]);
  // Every stored frame is decoded and paired by name: one row each (skipped CJK frames excepted), with both band counts.
  const skipped = ex.skipped?.cjk !== undefined, want = [...stored.latin, ...stored.emoji, ...(skipped ? [] : stored.cjk)].sort();
  expect(ex.rows.map((r: { file: string }) => r.file).sort()).toStrictEqual(want);
  for (const row of ex.rows) expect(row.bands, row.file).toEqual([expect.any(Number), expect.any(Number)]);
  // A15: an SSIM value on each Latin row, emoji and CJK never in its count.
  const latin = ex.rows.filter((r: { script: string }) => r.script === 'latin');
  expect(latin.length).toBe(stored.latin.length);
  for (const row of latin) { expect(typeof row.ssim, row.file).toBe('number'); expect(row.ssim).toBeGreaterThanOrEqual(-1); expect(row.ssim).toBeLessThanOrEqual(1); }
  expect(ex.a15).toMatchObject({ frames: stored.latin.length, excluded: stored.emoji.length + stored.cjk.length });
  // CJK: with Noto Sans SC in the store, the page fetched it through T05's routes and loaded it; without it, T05's notice and nothing scored.
  if (skipped) {
    expect(ex.skipped.cjk).toMatchObject({ frames: stored.cjk.length, notice: expect.stringMatching(/^The CJK font \(Noto Sans SC\) is not in \$CUTFRAME_FIXTURES\/fonts, so the CJK render check is skipped/) });
    expect(ex.fontsServed).toStrictEqual({ cjk: 0, loaded: false });
    expect(['uncompared', 'failed']).toContain(ex.status);
  } else { expect(ex.fontsServed.cjk, 'Noto Sans SC served from the store').toBeGreaterThanOrEqual(1); expect(ex.fontsServed.loaded, 'Noto Sans SC loaded in the export page').toBe(true); }
  test.info().annotations.push({ type: 'G-03 export (wiring only, no verdict)', description: JSON.stringify({ status: ex.status, diffs: ex.diffs.length, a15: ex.a15, parity: ex.parity, cjk: skipped ? 'skipped' : ex.fontsServed }) });
});

test('G-04 --export: the state up to x001 is exported with its masks and both media, every stored frame is decoded and scored', async () => {
  test.setTimeout(RUN_MS + 360_000);
  const s = setup('G-04'), stored = s.stored as string[];
  const report = cli(s, 'G-04'), ex = report.export, steps = report.parts.flatMap((p: { steps: unknown[] }) => p.steps) as Record<string, any>[];
  expect(report).toMatchObject({ golden: 'G-04', failed: 0 });
  expect(ex, 'report.export').toBeDefined();
  // The mask steps are left to T12 (uncompared). M02, the ellipse createMask on S1 (the exported state's one masked item,
  // parity/g04-synthetic.ts G04_EXPORT.masked), was applied for the export and Cutframe accepted it.
  const masks = steps.filter(x => /mask/i.test(x.tool ?? ''));
  expect(masks.map(m => m.id)).toContain('M02');
  for (const m of masks) { expect(m.status, m.id).toBe('uncompared'); expect(m.note, m.id).toMatch(/T12/); }
  expect(masks.find(m => m.id === 'M02')!.note).toBe('applied for the export, not compared: G-04 mask steps are compared by T12 (Cutframe: success)');
  expect(steps.find(x => x.id === 'x001')?.note).toMatch(/report\.export/);
  exported(ex);
  expect(ex.media).toMatchObject([viaMedia(s, 'S1'), viaMedia(s, 'S4')]);
  expect(ex.rows.map((r: { file: string }) => r.file).sort()).toStrictEqual([...stored].sort());
  for (const row of ex.rows) expect(typeof row.ssim, row.file).toBe('number');
  expect(ex.frames).toBe(stored.length);
  test.info().annotations.push({ type: 'G-04 export (wiring only, no verdict)', description: JSON.stringify({ status: ex.status, diffs: ex.diffs.length, minSsim: ex.minSsim }) });
});
