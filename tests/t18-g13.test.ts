// SPDX-License-Identifier: AGPL-3.0-only
// T18 (U9): G-13 replay support (parity/g13.ts, CLI `parity --golden G-13`) against a SYNTHETIC stored reference from parity/g13-synthetic.ts.
// This is NOT Xapp parity: no stored reference is read. Written-spec oracle: agent tool results §4 (G-13 rules 1–6, the surprises table,
// "Not captured") and the per-tool §2 blocks the synthetic records are written from, in lane R's stored layout (RC 8.1 part H: the steps
// are the lines of results.jsonl in file order, extra lines included, and only each line's result_text is read). Step list (29):
// S01.attempt1 S01–S04 T01–T06 P01 P02 E01 E02 M01 M02 K01–K04 U01–U06 L05 X01. Uncompared by design: S01.attempt1 (ECONNRESET, no Xapp
// result), U01 (not served in this lane, harness once `workspace` is served (T23)), X01 (not served in this lane), U02 / U03 / U05
// (harness), U06 (contract), L05 (skipped). Documented (reported, not failed): T06 / K03 (a code added to a code-less failure, rule 2),
// P01 (parallel race, rule 5), M02 (patchCode no match), K02 (D32 locked-track transition). Perturbations edit the result_text of one
// results.jsonl line each.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { errorPath, runG13, SKIPPED } from '../parity/g13';
import { writeSyntheticG13 } from '../parity/g13-synthetic';
import { validate } from '../apps/helper/src/schemas';
import { SERVED_TOOLS } from '../apps/web/src/agent/protocol';

const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
type Rec = Record<string, any>;
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'g13-t18-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const folder = async () => { const dir = path.join(root, 'ref'); const written = await writeSyntheticG13(dir); return { dir, ...written, out: path.join(root, 'out') }; };
type Folder = Awaited<ReturnType<typeof folder>>;
const run = (f: Folder, extra: Partial<Parameters<typeof runG13>[1]> = {}) =>
  runG13(f.dir, { assets: f.assets, parallel: f.parallel, output: f.out, ...extra });
type Report = Awaited<ReturnType<typeof runG13>>;
const list = (r: Report) => r.parts.flatMap(p => p.steps);
const step = (r: Report, id: string) => list(r).find(s => s.id === id)!;
const idsWith = (r: Report, status: string) => list(r).filter(s => s.status === status).map(s => s.id);

const jsonl = (dir: string) => path.join(dir, 'results.jsonl');
/** Edits the stored call result (result_text, one JSON text) of one results.jsonl line; one JSON object per line is kept. */
async function edit(dir: string, name: string, change: (json: Rec) => void) {
  const lines = (await readFile(jsonl(dir), 'utf8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as Rec), r = lines.find(l => l.id === name)!;
  const j = JSON.parse(r.result_text); change(j); r.result_text = JSON.stringify(j, null, 2);
  await writeFile(jsonl(dir), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
}
const ALL = ['S01.attempt1', 'S01', 'S02', 'S03', 'S04', 'T01', 'T02', 'T03', 'T04', 'T05', 'T06', 'P01', 'P02', 'E01', 'E02', 'M01', 'M02', 'K01', 'K02', 'K03', 'K04', 'U01', 'U02', 'U03', 'U04', 'U05', 'U06', 'L05', 'X01'];
const UNCOMPARED = ['S01.attempt1', 'U01', 'U02', 'U03', 'U05', 'U06', 'L05', 'X01'];
const only = (r: Report, ids: string[]) => { expect(r.status).toBe('failed'); expect(idsWith(r, 'failed')).toEqual(ids); expect(r.failed).toBe(ids.length); };

describe('G-13 replay: the synthetic run passes (synthetic stored reference, written-spec oracle, not Xapp parity)', () => {
  it('1. 29 steps in results.jsonl order, 0 failed, 21 passed, 8 uncompared; status "uncompared"; report.json written', async () => {
    const f = await folder(); const report = await run(f);
    expect(list(report).map(s => s.id)).toEqual(ALL);
    expect(idsWith(report, 'failed')).toEqual([]);
    expect(report).toMatchObject({ version: 1, golden: 'G-13', status: 'uncompared', steps: 29, passed: 21, failed: 0, uncompared: 8 });
    expect(report).not.toHaveProperty('blockBase');
    expect(idsWith(report, 'uncompared')).toEqual(UNCOMPARED);
    for (const s of list(report).filter(s => s.status === 'passed')) { expect(s.diffs, s.id).toEqual([]); expect(s.compared.length, s.id).toBeGreaterThan(0); }
    expect(report.summary).toMatch(/^21 passed, 0 failed, 8 uncompared/);
    expect(JSON.parse(await readFile(path.join(f.out, 'report.json'), 'utf8'))).toEqual(JSON.parse(JSON.stringify(report)));
  });
  it('1b. only results.jsonl is read (H1): an unreadable results/T03.json changes nothing', async () => {
    const f = await folder(); await writeFile(path.join(f.dir, 'results', 'T03.json'), 'not json');
    expect(await run(f)).toMatchObject({ passed: 21, failed: 0, uncompared: 8 });
  });
  it('2. the replay learns the stored ids from the results (track, both clips, the clone)', async () => {
    const report = await run(await folder());
    expect(Object.keys(report.parts[0].ids)).toEqual(expect.arrayContaining(['trk_v1', 'clip-a', 'clip-b', 'clip-a-copy']));
  });
});

describe('G-13 replay: documented improvements are reported, not failed (results §4)', () => {
  it('3a. rule 2: a code-less Xapp failure (T06 unknown clone id, K03 locked trim) passes; Cutframe\'s added code is a documented `code` diff', async () => {
    const report = await run(await folder());
    for (const id of ['T06', 'K03']) {
      expect(step(report, id).status, id).toBe('passed');
      expect(step(report, id).documentedDiffs!.map(d => d.path), id).toContain('code');
    }
  });
  it('3b. K03 still compares Xapp\'s error text where it has no code ("Trim was not applied: TRACK_LOCKED")', async () => {
    const f = await folder(); await edit(f.dir, 'K03', j => { j.error = 'Trim was not applied: SOMETHING_ELSE'; });
    const report = await run(f); only(report, ['K03']);
    expect(step(report, 'K03').diffs).toEqual([expect.objectContaining({ part: 'call', path: 'error', expected: 'Trim was not applied: SOMETHING_ELSE', actual: 'Trim was not applied: TRACK_LOCKED' })]);
  });
  it('3c. rule 5: P01 raced in Xapp\'s parallel block (TRACK_OVERLAP); Cutframe succeeds; the diffs are documented, the step passes', async () => {
    const report = await run(await folder());
    expect(step(report, 'P01').status).toBe('passed');
    expect(step(report, 'P01').documentedDiffs!.map(d => d.path)).toContain('success');
    for (const d of step(report, 'P01').documentedDiffs!) expect(d.note).toMatch(/parallel/);
  });
  it('3d. without the parallel block list the same P01 outcome is a real failure', async () => {
    const report = await run(await folder(), { parallel: [] }); only(report, ['P01']);
    expect(step(report, 'P01').diffs.map(d => d.path)).toContain('success');
  });
  it('3e. M02 patchCode with no match: Xapp succeeds, Cutframe fails STRING_NOT_FOUND; documented, passes', async () => {
    const report = await run(await folder());
    expect(step(report, 'M02')).toMatchObject({ status: 'passed', diffs: [] });
    expect(step(report, 'M02').documentedDiffs).toEqual([expect.objectContaining({ path: 'success', note: expect.stringMatching(/patchCode/) })]);
  });
  it('3f. K02 applyTransition on a locked track: D32 TRACK_LOCKED is documented, the step passes', async () => {
    const report = await run(await folder());
    expect(step(report, 'K02')).toMatchObject({ status: 'passed', diffs: [] });
    expect(step(report, 'K02').documentedDiffs).toEqual([expect.objectContaining({ path: 'success', note: expect.stringMatching(/D32/) })]);
  });
  it('3g. the documented count is the number of steps carrying documented diffs (T06 P01 M02 K02 K03)', async () => {
    const report = await run(await folder());
    expect(list(report).filter(s => s.documentedDiffs).map(s => s.id)).toEqual(['T06', 'P01', 'M02', 'K02', 'K03']);
    expect(report.documented).toBe(5);
  });
  it('3h. §4 surprises compare as Xapp stored them: trim / slip clamp (success), moveItem COLLISION, reorderItems TARGET_INVALID, transformItem PROPERTY_VALIDATION_FAILED, deleteItems on a locked track deletes', async () => {
    const report = await run(await folder());
    for (const id of ['T01', 'T02', 'T03', 'T04', 'T05', 'K04']) { expect(step(report, id).status, id).toBe('passed'); expect(step(report, id).documentedDiffs, id).toBeUndefined(); }
  });
});

describe('G-13 replay: a planted mismatch fails, naming the step and the field', () => {
  it('4a. T03 stored code COLLISION → TRACK_OVERLAP: T03 fails at `code`', async () => {
    const f = await folder(); await edit(f.dir, 'T03', j => { j.code = 'TRACK_OVERLAP'; });
    const report = await run(f); only(report, ['T03']);
    expect(step(report, 'T03').diffs).toEqual([expect.objectContaining({ part: 'call', path: 'code', expected: 'TRACK_OVERLAP', actual: 'COLLISION' })]);
  });
  it('4b. T01 stored success → false: T01 fails at `success`', async () => {
    const f = await folder(); await edit(f.dir, 'T01', j => { j.success = false; });
    const report = await run(f); only(report, ['T01']);
    expect(step(report, 'T01').diffs.map(d => d.path)).toContain('success');
  });
  it('4c. a result path only Xapp has (S02 data.track.extraField): S02 fails at that path as a missing path', async () => {
    const f = await folder(); await edit(f.dir, 'S02', j => { j.data.track.extraField = 1; });
    const report = await run(f); only(report, ['S02']);
    expect(step(report, 'S02').diffs).toEqual([expect.objectContaining({ part: 'call', path: 'data.track.extraField', expected: 'number', actual: null })]);
  });
  it('4d. a JSON type mismatch (S03 data.addedItemIds → a string) fails at that path', async () => {
    const f = await folder(); await edit(f.dir, 'S03', j => { j.data.addedItemIds = 'x'; });
    const report = await run(f); only(report, ['S03']);
    expect(step(report, 'S03').diffs.map(d => d.path)).toContain('data.addedItemIds');
  });
  it('4e. paths only Cutframe has are listed (extraPaths), not failed', async () => {
    const report = await run(await folder());
    expect(step(report, 'S02')).toMatchObject({ status: 'passed' });
    expect(step(report, 'S02').extraPaths).toEqual(expect.arrayContaining(['timelineChanges']));
  });
  it('4f. a perturbation leaves the other counts as they were (20 passed, 1 failed, 8 uncompared)', async () => {
    const f = await folder(); await edit(f.dir, 'T04', j => { j.code = 'ITEM_NOT_FOUND'; });
    expect(await run(f)).toMatchObject({ passed: 20, failed: 1, uncompared: 8, status: 'failed' });
  });
});

describe('G-13 replay: calls that cannot run direct are uncompared with a reason, never passed', () => {
  it('5a. each uncompared step has its reason and a note, compares nothing and has no diffs', async () => {
    const report = await run(await folder());
    const reasons = Object.fromEntries(UNCOMPARED.map(id => [id, step(report, id).reason]));
    // T18 r2 U01: one exact value per tree under test (lane A's C8 condition, 20:1x). Lane F's T18+T23 merge (a503025) serves
    // `workspace`, so U01 ran with no project store and was compared; with U9's harnessReason change it is 'harness' there.
    const u01 = (SERVED_TOOLS as readonly string[]).includes('workspace') ? 'harness' : 'not-served';
    expect(reasons).toEqual({ 'S01.attempt1': 'no-xapp-result', U01: u01, U02: 'harness', U03: 'harness', U05: 'harness', U06: 'contract', L05: 'skipped', X01: expect.stringMatching(/^(not-served|harness)$/) });
    for (const id of UNCOMPARED) { const s = step(report, id); expect(s.status, id).toBe('uncompared'); expect(s.note, id).toBeTruthy(); expect(s.compared, id).toEqual([]); expect(s.diffs, id).toEqual([]); }
    expect(report.reasons).toMatchObject({ contract: 1, skipped: 1, 'no-xapp-result': 1, timing: 0, 'attempt-applied': 0 });
    expect(report.reasons['not-served'] + report.reasons.harness).toBe(5);
  });
  it('5b. the notes name why: captureFrame (browser render), smart-mask transport, stored analysis, the allowed folder, the skipped placeholder', async () => {
    const report = await run(await folder());
    expect(step(report, 'U02').note).toMatch(/browser/);
    expect(step(report, 'U03').note).toMatch(/smart-mask/);
    expect(step(report, 'U05').note).toMatch(/analysis/);
    expect(step(report, 'U06').note).toMatch(/allowed_dir_not_configured/);
    expect(step(report, 'L05').note).toMatch(/skipped/);
  });
  it('5c. the 7 skipped ids of results §4 "Not captured" are the skipped set', () => {
    expect([...SKIPPED].sort()).toEqual(['L05', 'L06', 'L08', 'L09', 'L14', 'L15', 'L26']);
  });
  it('5d. a stored mismatch on an uncompared call does not fail it (U05 stored success → false stays uncompared)', async () => {
    const f = await folder(); await edit(f.dir, 'U05', j => { j.success = false; });
    const report = await run(f);
    expect(step(report, 'U05')).toMatchObject({ status: 'uncompared', reason: 'harness' });
    expect(report.failed).toBe(0);
  });
  it('5f. H1 text forms: the ECONNRESET line is not compared (no-xapp-result) and S01 after it is; "SKIPPED: …" is skipped', async () => {
    const report = await run(await folder());
    expect(step(report, 'S01.attempt1')).toMatchObject({ status: 'uncompared', reason: 'no-xapp-result', compared: [] });
    expect(step(report, 'S01')).toMatchObject({ status: 'passed', diffs: [] });
    expect(step(report, 'L05')).toMatchObject({ status: 'uncompared', reason: 'skipped' });
  });
  it('5g. the asset and stock tools: a valid input is harness (uncompared); an input our schema refuses stays compared (review r1 F3)', async () => {
    const VALID: [string, Rec][] = [['viewProjectAssets', {}], ['addAssetToProject', { assetId: 'tpl_x' }], ['searchExternalMedia', { query: 'beach', type: 'video' }],
      ['addExternalToProject', { items: [{ candidateId: 'c1', type: 'video' }] }]];
    const REFUSED: [string, Rec][] = [['viewProjectAssets', { sortBy: 'name' }], ['addAssetToProject', {}], ['searchExternalMedia', { query: 'beach', type: 'video', count: 11 }],
      ['addExternalToProject', { items: [] }]];
    for (const [tool, input] of VALID) expect(validate(tool, input), tool).toBeNull();
    for (const [tool, input] of REFUSED) expect(validate(tool, input), tool).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT' });
    const f = await folder(), base = await run(f);
    // Local to this test: 8 lines appended after X01; the stored refusal is the helper's own, so a compared line passes.
    const line = (id: string, tool: string, input: Rec, result: Rec) => JSON.stringify({ id, tool, input_template: input, input, result_text: JSON.stringify(result, null, 2) });
    const added = [...VALID.map(([tool, input], i) => line(`H0${i + 1}`, tool, input, { success: true })), ...REFUSED.map(([tool, input], i) => line(`R0${i + 1}`, tool, input, validate(tool, input)!))];
    await writeFile(jsonl(f.dir), (await readFile(jsonl(f.dir), 'utf8')) + added.join('\n') + '\n');
    const report = await run(f);
    VALID.forEach(([tool], i) => { const s = step(report, `H0${i + 1}`); expect(s, tool).toMatchObject({ status: 'uncompared', reason: 'harness', compared: [], diffs: [] }); expect(s.note, tool).toBeTruthy(); });
    REFUSED.forEach(([tool], i) => { const s = step(report, `R0${i + 1}`); expect(s.reason, tool).toBeUndefined(); expect(s, tool).toMatchObject({ status: 'passed', diffs: [] }); expect(s.compared.length, tool).toBeGreaterThan(0); });
    expect(report.reasons.harness).toBe(base.reasons.harness + 4);
    expect(report).toMatchObject({ steps: base.steps + 8, passed: base.passed + 4, uncompared: base.uncompared + 4, failed: 0 });
  });
  it('5e. a run with any uncompared step never reports status "passed"', async () => {
    const report = await run(await folder());
    expect(report.status).not.toBe('passed');
  });
});

describe('G-13 replay: schema refusals compare details.errors[].path (rule 1)', () => {
  it('6a. E01, E02 and U04 (a schema refusal on a harness tool) are compared and pass', async () => {
    const report = await run(await folder());
    for (const id of ['E01', 'E02', 'U04']) expect(step(report, id), id).toMatchObject({ status: 'passed', diffs: [] });
    expect(step(report, 'U04').compared.length).toBeGreaterThan(0);
  });
  it('6b. E01 stored path $.by → $.to: E01 fails at details.errors[].path', async () => {
    const f = await folder(); await edit(f.dir, 'E01', j => { j.details.errors = [{ path: '$.to' }]; });
    const report = await run(f); only(report, ['E01']);
    expect(step(report, 'E01').diffs).toEqual([expect.objectContaining({ part: 'call', path: 'details.errors[].path', expected: ['to'], actual: ['by'] })]);
  });
  it('6c. an extra stored path fails too (the paths compare as a set)', async () => {
    const f = await folder(); await edit(f.dir, 'E02', j => { j.details.errors.push({ path: '$.assetId' }); });
    const report = await run(f); only(report, ['E02']);
    expect(step(report, 'E02').diffs.map(d => d.path)).toEqual(['details.errors[].path']);
  });
  it('6d. path forms $.a.b[0], /a/b/0 and a.b.0 read the same', () => {
    for (const p of ['$.a.b[0]', '/a/b/0', 'a.b.0', '$.a.b.0']) expect(errorPath(p)).toBe('a.b.0');
  });
  it('6e. Xapp refused by schema but Cutframe\'s schema lets the input through on a harness tool: failed (U03 stored as INVALID_TOOL_INPUT)', async () => {
    const f = await folder(); await edit(f.dir, 'U03', j => { Object.assign(j, { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for viewMaskFrame', details: { errors: [{ path: '$.timelineSeconds' }] } }); });
    const report = await run(f); only(report, ['U03']);
    expect(step(report, 'U03').diffs).toEqual([expect.objectContaining({ path: 'code', expected: 'INVALID_TOOL_INPUT', actual: null })]);
  });
});

describe('G-13 replay: argument checks and the CLI (parity --golden G-13 …)', () => {
  it('7a. a reference folder without results.jsonl throws, naming the file', async () => {
    const f = await folder(); await rm(jsonl(f.dir));
    await expect(run(f)).rejects.toThrow(/has no results\.jsonl/);
  });
  it('7b. a results.jsonl line without result_text throws, naming the line', async () => {
    const f = await folder(); await writeFile(jsonl(f.dir), JSON.stringify({ id: 'S01', tool: 'context' }) + '\n');
    await expect(run(f)).rejects.toThrow(/results\.jsonl line 1: needs id, tool and result_text/);
  });
  it('7c. an unknown --assets fixture throws, naming the fixtures', async () => {
    const f = await folder();
    await expect(run(f, { assets: { video_1: 'S9' } })).rejects.toThrow(/unknown fixture 'S9'/);
  });
  it('7d. the output directory may not overlap the reference directory', async () => {
    const f = await folder();
    await expect(run(f, { output: path.join(f.dir, 'inside') })).rejects.toThrow(/overlap/);
  });

  const cli = (args: string[]) => spawnSync(process.execPath, [TSX, 'parity/cli.ts', ...args], { encoding: 'utf8', timeout: 180000 });
  /** The synthetic's asset map, written outside the reference folder (the CLI's --assets defaults to the H3 uploads). */
  const args = async (f: Folder, extra: string[] = []) => {
    const assets = path.join(root, 'assets.json'); await writeFile(assets, JSON.stringify(f.assets));
    return ['--golden', 'G-13', '--xapp-ref', f.dir, '--assets', assets, '--parallel', path.join(f.dir, 'parallel.json'), '--output', f.out, ...extra];
  };
  // T18 8a red check (D115): the CLI's G-13 server (parity/cli.ts:106, no cacheDir) keeps Vite's client dependency step on, which
  // writes <repo>/node_modules/.vite/deps/_metadata.json (Vite 8.3.5: cacheDir node.js:37800-37803, deps folder :28884-28898,
  // commit :28658-28672). The SSR runner (:107) does not use it. No other test file writes this path (they set a temp cacheDir;
  // Vitest's own server disables the optimizer). Red only from a cold or stale cache; a warm cache written by this CLI stays unchanged.
  const META = path.resolve('node_modules/.vite/deps/_metadata.json');
  const meta = () => { const s = statSync(META, { throwIfNoEntry: false }); return s ? `${s.birthtimeMs}/${s.mtimeMs}/${s.size}` : 'absent'; };
  it('8a. exit 2 (uncompared) and the JSON report is printed', async () => {
    const f = await folder(); const a = await args(f); const before = meta(); const r = cli(a); const after = meta();
    expect(r.status, r.stderr).toBe(2); expect(JSON.parse(r.stdout)).toMatchObject({ golden: 'G-13', status: 'uncompared', failed: 0, passed: 21, uncompared: 8 });
    const change = before === after ? 'unchanged' : before === 'absent' ? 'created' : after === 'absent' ? 'removed' : 'rewritten';
    expect(change, `the CLI child ran Vite's client dependency step on ${META} (before ${before}, after ${after})`).toBe('unchanged');
  });
  it('8b. exit 1 when a step fails', async () => {
    const f = await folder(); await edit(f.dir, 'T03', j => { j.code = 'TRACK_OVERLAP'; });
    const r = cli(await args(f));
    expect(r.status, r.stderr).toBe(1); expect(JSON.parse(r.stdout)).toMatchObject({ golden: 'G-13', status: 'failed', failed: 1 });
  });
});
