// SPDX-License-Identifier: AGPL-3.0-only
// T03 G-01 replay support (parity/g01.ts) against a SYNTHETIC stored reference written by parity/g01-synthetic.ts. This is NOT Xapp parity:
// no real stored reference is read here. Oracle: agent tool results §5 G-01 (stored-file reading, @@SAME blocks, Q32 deviation), ticket § T03.
// Provisional: the synthetic folder is written by the implementer's own writer (independent layout writers), so a pass proves the replay
// machinery (id learning, comparison, error paths, CLI exit codes), not that Cutframe matches Xapp.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadStored, runG01 } from '../parity/g01';
import { SYNTHETIC_FIELDS, writeSyntheticG01 } from '../parity/g01-synthetic';

const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
const BLOCK = '\n<<<BLOCK>>>\n';
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'g01-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const folder = async (blockBase?: 0 | 1) => { const dir = path.join(root, 'ref'); const written = await writeSyntheticG01(dir, { blockBase }); return { dir, ...written, out: path.join(root, 'out') }; };
const readRecord = async (dir: string, name: string) => JSON.parse(await readFile(path.join(dir, 'results', `${name}.json`), 'utf8')) as Record<string, any>;
const writeRecord = (dir: string, name: string, record: unknown) => writeFile(path.join(dir, 'results', `${name}.json`), JSON.stringify(record, null, 2));
const run = (f: Awaited<ReturnType<typeof folder>>, extra: Partial<Parameters<typeof runG01>[1]> = {}) =>
  runG01(f.dir, { calls: f.calls, assets: f.assets, toolField: f.toolField, inputField: f.inputField, output: f.out, ...extra });
const failing = (report: Awaited<ReturnType<typeof runG01>>) => report.parts.flatMap(p => p.steps).filter(s => s.status === 'failed');

describe('G-01 replay support (synthetic stored reference, not Xapp parity)', () => {
  it('replays the synthetic folder to a pass for both @@SAME block bases, detecting the base itself', async () => {
    for (const base of [1, 0] as const) {
      await rm(root, { recursive: true, force: true }); await mkdir(root, { recursive: true });
      const f = await folder(base); expect(f.blockBase).toBe(base);
      const report = await run(f); // the base is auto-detected: it is not passed
      expect(report.blockBase, `base ${base}`).toBe(base);
      expect(report, `base ${base}`).toMatchObject({ version: 1, golden: 'G-01', status: 'passed', steps: 21, passed: 21, failed: 0, uncompared: 0 });
      expect(JSON.parse(await readFile(path.join(f.out, 'report.json'), 'utf8')).status).toBe('passed'); // report.json is written
    }
  });

  it('learns the id map (Xapp ids → replayed ids); the two ids differ and every mapped id exists in the replayed document', async () => {
    const f = await folder(); const report = await run(f);
    const [a, b] = report.parts;
    expect(Object.keys(a.ids)).toHaveLength(6); expect(Object.keys(b.ids)).toHaveLength(5);
    expect(a.ids['track_a2f3']).toBeDefined(); expect(a.ids['track_a2f3']).not.toBe('track_a2f3');
    for (const part of report.parts) for (const [xapp, ours] of Object.entries(part.ids)) { expect(typeof ours, xapp).toBe('string'); expect(ours, xapp).not.toBe(''); }
    expect(new Set(Object.values(a.ids)).size).toBe(6); // one replayed id per Xapp id
  });

  it('a perturbed S12 viewItemDetails endTime (+0.5 s) fails exactly S12 with a vid diff', async () => {
    const f = await folder(); const r = await readRecord(f.dir, 'S12.vid');
    const blocks = (r.result_text as string).split(BLOCK); const data = JSON.parse(blocks[1]); data.data.results[0].endTime += 0.5; blocks[1] = JSON.stringify(data);
    await writeRecord(f.dir, 'S12.vid', { ...r, result_text: blocks.join(BLOCK) });
    const report = await run(f); const bad = failing(report);
    expect(report.status).toBe('failed'); expect(report.failed).toBe(1); expect(bad.map(s => s.id)).toEqual(['S12']);
    expect(bad[0].diffs).toHaveLength(1); const d = bad[0].diffs[0];
    expect(d).toMatchObject({ part: 'vid', expected: 4.5, actual: 4 }); expect(d.path).toMatch(/\.endTime$/);
    expect(Object.values(report.parts[0].ids)).toContain(d.path.replace(/\.endTime$/, '')); // the path names our id, not Xapp's
  });

  describe('F14: a viewItemDetails step is compared on the items it asked for (T03 landed audit)', () => {
    /** S8 asks for `asked` and lists only clip-1, while the document also holds clip-2. */
    const s8 = async (dir: string, asked: string[]) => {
      const r = await readRecord(dir, 'S8'); const blocks = r.result_blocks as string[]; const data = JSON.parse(blocks[1]);
      expect(data.data.results.map((d: { id: string }) => d.id)).toEqual(['clip-1', 'clip-2']);
      data.data.results = data.data.results.slice(0, 1); blocks[1] = JSON.stringify(data);
      await writeRecord(dir, 'S8', { ...r, tool_input: { itemIds: asked }, result_blocks: blocks });
    };
    it('S8 asks for and lists one item of two: S8 passes', async () => {
      const f = await folder(); await s8(f.dir, ['clip-1']);
      const report = await run(f);
      expect(failing(report).map(s => ({ id: s.id, diffs: s.diffs }))).toEqual([]);
      expect(report.parts[0].steps.find(s => s.id === 'S8')).toMatchObject({ status: 'passed', compared: ['call(viewItemDetails)'] });
    });
    it('S8 asks for two items and lists one: S8 fails with one vid diff for the item it lacks', async () => {
      const f = await folder(); await s8(f.dir, ['clip-1', 'clip-2']);
      const report = await run(f); const bad = failing(report); const missing = report.parts[0].ids['clip-2'];
      expect(bad.map(s => s.id)).toEqual(['S8']); expect(missing).toBeDefined();
      expect(bad[0].diffs).toEqual([{ part: 'vid', path: missing, actual: missing, note: 'item missing from the stored read' }]);
    });
    it('S8 asks for an unknown item and its stored reply is a refusal: S8 is uncompared, not passed', async () => {
      const f = await folder(); const r = await readRecord(f.dir, 'S8'); const blocks = r.result_blocks as string[];
      blocks[1] = JSON.stringify({ success: false, code: 'ITEM_NOT_FOUND', error: 'Item not found' });
      await writeRecord(f.dir, 'S8', { ...r, tool_input: { itemIds: ['clip-unknown'] }, result_blocks: blocks });
      const report = await run(f);
      expect(report.parts[0].steps.find(s => s.id === 'S8')).toMatchObject({ status: 'uncompared', compared: [], diffs: [] });
      expect(report).toMatchObject({ status: 'uncompared', failed: 0, uncompared: 1 });
    });
    it('S8 asks for a known and an unknown item and lists the known one: S8 fails with one vid diff that names the unknown id', async () => {
      const f = await folder(); await s8(f.dir, ['clip-1', 'clip-unknown']);
      const bad = failing(await run(f));
      expect(bad.map(s => s.id)).toEqual(['S8']);
      expect(bad[0].diffs).toEqual([{ part: 'vid', path: 'clip-unknown', note: 'item asked for, not in the stored read and not mapped to a Cutframe item' }]);
    });
  });

  describe('F15: every documented item property is compared (results §2 viewItemDetails `properties`; T03 landed audit)', () => {
    type Props = Record<string, any>;
    const editS12 = async (dir: string, edit: (results: { id: string; properties: Props }[]) => void) => {
      const r = await readRecord(dir, 'S12.vid'); const blocks = (r.result_text as string).split(BLOCK); const data = JSON.parse(blocks[1]);
      edit(data.data.results); blocks[1] = JSON.stringify(data); await writeRecord(dir, 'S12.vid', { ...r, result_text: blocks.join(BLOCK) });
    };
    const before12 = (calls: Awaited<ReturnType<typeof folder>>['calls'], ...steps: unknown[]) => { const first = [...calls[0]]; first.splice(first.indexOf('S12'), 0, ...steps as never[]); return [first, calls[1]]; };
    /** The synthetic folder has video items only, so these cases add a text and a shape before S12: stored calls and stored Details written by hand. */
    const withTextAndShape = async () => {
      const f = await folder();
      const call = (id: string, tool: string, input: unknown, data: unknown) => writeRecord(f.dir, id, { tool_name: tool, tool_input: input, result_text: [`${tool} result`, JSON.stringify({ success: true, data })].join(BLOCK), notes: '' });
      await call('X1', 'manageTrack', { action: 'create', kind: 'overlay', name: 'SYN-O' }, { track: { id: 'track_ov' } });
      await call('X2', 'addText', { trackId: 'track_ov', textContent: 'SYN title', timelineStart: 0, duration: 2, font: 'Roboto', fontSize: 120, color: '#ff8800', bounds: { x: 100, y: 200, width: 400 } }, { itemId: 'txt-1', trackId: 'track_ov' });
      await call('X3', 'addShape', { trackId: 'track_ov', shape: 'rectangle', timelineStart: 3, duration: 2, bounds: { x: 100, y: 300, width: 200, height: 100 }, fillColor: '#ff0000', strokeWidth: 4, strokeColor: '#00ff00' }, { itemId: 'shp-1', trackId: 'track_ov' });
      await editS12(f.dir, results => results.push(
        { id: 'txt-1', type: 'text', startTime: 0, endTime: 2, duration: 2, layer: 'track_ov', properties: { position: { x: 100, y: 200 }, content: 'SYN title', font: { family: 'Roboto', size: 120, weight: 'normal' }, color: '#ff8800' } } as never,
        { id: 'shp-1', type: 'shape', startTime: 3, endTime: 5, duration: 2, layer: 'track_ov', properties: { position: { x: 100, y: 300 }, size: { width: 200, height: 100 }, fillColor: '#ff0000', strokeWidth: 4, strokeColor: '#00ff00' } } as never));
      return { ...f, calls: before12(f.calls, 'X1', 'X2', 'X3') };
    };
    /** S12 alone fails, with exactly one vid diff at our id's `properties.<key>`. */
    const expectOne = (report: Awaited<ReturnType<typeof runG01>>, xappId: string, key: string, expected: unknown, actual: unknown) => {
      const bad = failing(report);
      expect(bad.map(s => s.id)).toEqual(['S12']);
      expect(bad[0].diffs).toEqual([{ part: 'vid', path: `${report.parts[0].ids[xappId]}.properties.${key}`, expected, actual }]);
    };

    it('the folder with a text and a shape passes unperturbed', async () => {
      const report = await run(await withTextAndShape());
      expect(failing(report).map(s => ({ id: s.id, diffs: s.diffs }))).toEqual([]);
      expect(report).toMatchObject({ status: 'passed', steps: 24, passed: 24 });
    });

    // Defaults: findings part 2 §40.
    it.each<[string, unknown, unknown]>([
      ['flipX', true, false], ['flipY', true, false], ['blur', 5, 0], ['brightness', 1.5, 1], ['borderColor', '#ff0000', '#000000'], ['borderWidth', 3, 0], ['borderRadius', 12, 0],
      ['boxShadow', { color: '#ff0000', x: 1, y: 2, blur: 3 }, { color: 'transparent', x: 0, y: 0, blur: 0 }],
    ])('media: a stored %s against our default fails S12 with one vid diff', async (key, stored, ours) => {
      const f = await folder(); await editS12(f.dir, results => { results[0].properties[key] = stored; });
      expectOne(await run(f), 'clip-1', key, stored, ours);
    });

    it('media: an omitted flipX that is true on our side fails S12 with one vid diff', async () => {
      const f = await folder();
      const calls = before12(f.calls, { id: 'V1', tool: 'editProperties', input: { itemId: 'clip-1', properties: { flipX: true } } });
      expectOne(await run(f, { calls }), 'clip-1', 'flipX', false, true);
    });

    it.each<[string, string, (p: Props) => void, unknown, unknown]>([
      ['txt-1', 'content', p => { p.content = 'Other'; }, 'Other', 'SYN title'],
      ['txt-1', 'font.family', p => { p.font.family = 'Open Sans'; }, 'Open Sans', 'Roboto'],
      ['txt-1', 'font.size', p => { p.font.size = 90; }, 90, 120],
      ['txt-1', 'font.weight', p => { p.font.weight = '700'; }, '700', 'normal'],
      ['txt-1', 'color', p => { delete p.color; }, '#ffffff', '#ff8800'], // omitted: the §40 fallback
      ['shp-1', 'fillColor', p => { p.fillColor = '#0000ff'; }, '#0000ff', '#ff0000'],
      ['shp-1', 'fillOpacity', p => { p.fillOpacity = 0.5; }, 0.5, 1],
      ['shp-1', 'strokeColor', p => { delete p.strokeColor; }, 'none', '#00ff00'], // omitted: the §40 default
      ['shp-1', 'strokeWidth', p => { p.strokeWidth = 8; }, 8, 4],
      ['shp-1', 'strokeOpacity', p => { p.strokeOpacity = 0.5; }, 0.5, 1],
    ])('%s: a changed %s fails S12 with one vid diff', async (id, key, edit, stored, ours) => {
      const f = await withTextAndShape(); await editS12(f.dir, results => edit(results.find(d => d.id === id)!.properties));
      expectOne(await run(f), id, key, stored, ours);
    });

    // A text or caption has no default border colour (findings part 2 §40; part 5: no colour, no stroke). Every other type has #000000.
    const blackBorder = async (f: Awaited<ReturnType<typeof folder>>, id: string) => {
      await editS12(f.dir, results => Object.assign(results.find(d => d.id === id)!.properties, { borderWidth: 3, borderColor: '#000000' }));
      return before12(f.calls, { id: 'V1', tool: 'editProperties', input: { itemId: id, properties: { borderWidth: 3 } } });
    };
    it('txt-1: a stored black borderColor that our text does not have fails S12 with one vid diff', async () => {
      const f = await withTextAndShape(); const calls = await blackBorder(f, 'txt-1');
      expectOne(await run(f, { calls }), 'txt-1', 'borderColor', '#000000', null);
    });
    it('media: a stored black borderColor is our default, so S12 passes', async () => {
      const f = await folder(); const calls = await blackBorder(f, 'clip-1');
      const report = await run(f, { calls });
      expect(failing(report).map(s => ({ id: s.id, diffs: s.diffs }))).toEqual([]);
      expect(report.parts[0].steps.find(s => s.id === 'S12')!.status).toBe('passed');
    });
  });

  it("a stored tool that is not a T03 tool is 'uncompared' with its owner note, so the run is 'uncompared' (exit 2), not a pass", async () => {
    const f = await folder(); const calls = [[...f.calls[0], 'S90'], f.calls[1]];
    const report = await run(f, { calls }); const s90 = report.parts[0].steps.find(s => s.id === 'S90')!;
    expect(report.status).toBe('uncompared'); expect(report.uncompared).toBe(1); expect(report.failed).toBe(0);
    expect(s90.status).toBe('uncompared'); expect(s90.note).toMatch(/^not replayed: 'generateCaptions' is not a T03 tool/);
  });

  it('a wrong --tool-field names the missing field and the keys the stored record does have', async () => {
    const f = await folder();
    await expect(run(f, { toolField: 'tool' })).rejects.toThrow("results/S1.json has no 'tool' field; its top-level keys are: tool_name, tool_input, result_text, notes");
    await expect(run(f, { toolField: '', inputField: '' })).rejects.toThrow(/--tool-field and --input-field are required/);
  });

  it("Q32 is compared as the documented deviation (stored refusal 'Group is locked'); a different stored error fails it citing §5", async () => {
    const f = await folder(); const report = await run(f); const q32 = report.parts[1].steps.find(s => s.id === 'Q32')!;
    expect(q32.compared).toEqual(['call(Q32 deviation)']); expect(q32.status).toBe('passed'); expect(q32.diffs).toEqual([]);
    // Q34 (viewItemDetails after Q32) passes only because the replay patches the moved item's layer to K-V1: covered by the whole-run pass.
    expect(report.parts[1].steps.find(s => s.id === 'Q34')!.status).toBe('passed');
    const r = await readRecord(f.dir, 'Q32'); const blocks = (r.result_text as string).split(BLOCK); const data = JSON.parse(blocks[1]); data.error = 'Other'; blocks[1] = JSON.stringify(data);
    await writeRecord(f.dir, 'Q32', { ...r, result_text: blocks.join(BLOCK) });
    const bad = failing(await run(f)); expect(bad.map(s => s.id)).toEqual(['Q32']);
    expect(bad[0].diffs[0]).toMatchObject({ part: 'call', path: 'Q32' }); expect(bad[0].diffs[0].note).toMatch(/§5/);
  });

  describe('loadStored error paths', () => {
    const s10 = async (dir: string, blocks: string[]) => { const r = await readRecord(dir, 'S10'); await writeRecord(dir, 'S10', { ...r, result_text: blocks.join(BLOCK) }); };

    it('reads the written folder: file list, resolved @@SAME blocks equal the referenced file, same-as files resolve', async () => {
      const { dir, blockBase } = await folder(); const stored = await loadStored(dir);
      expect(stored.blockBase).toBe(blockBase); expect(stored.has('S1')).toBe(true); expect(stored.has('S90')).toBe(true); expect(stored.has('Nope')).toBe(false);
      expect(stored.blocks('S10')).toEqual(stored.blocks('S9.ctx')); expect(stored.blocks('S11')).toEqual(stored.blocks('S10')); // @@SAME and the notes-named same-as file
    });
    it('an @@SAME reference to a missing file throws "unknown file"', async () => {
      const { dir } = await folder(); await s10(dir, ['@@SAME:NOPE#1']);
      await expect(loadStored(dir)).rejects.toThrow(/unknown file/);
    });
    it('an out-of-range block throws "out of range" when the base is given; without a base the numbering cannot be told', async () => {
      const { dir } = await folder(); await s10(dir, ['@@SAME:S9.ctx#9', '@@SAME:S9.ctx#9']);
      await expect((async () => (await loadStored(dir, 1)).blocks('S10'))()).rejects.toThrow(/out of range/);
      await expect(loadStored(dir)).rejects.toThrow('pass --block-base 0 or --block-base 1');
    });
    it('a same-as file whose notes name no stored file throws "no stored file"', async () => {
      const { dir } = await folder(); const r = await readRecord(dir, 'S11'); await writeRecord(dir, 'S11', { ...r, notes: 'Nothing named here.' });
      await expect((async () => (await loadStored(dir)).blocks('S11'))()).rejects.toThrow(/no stored file/);
    });
    it('an @@SAME cycle between two files throws "cycle" when the block is resolved', async () => {
      const { dir } = await folder(); await writeRecord(dir, 'CYC1', { result_text: '@@SAME:CYC2#1', notes: '' }); await writeRecord(dir, 'CYC2', { result_text: '@@SAME:CYC1#1', notes: '' });
      await expect((async () => (await loadStored(dir, 1)).blocks('CYC1'))()).rejects.toThrow(/cycle/);
    });
    it('both #0 and #<block count> references without a base throw "contradictory"; passing the base avoids it', async () => {
      const { dir } = await folder(1); await writeRecord(dir, 'MIX', { result_text: '@@SAME:S9.ctx#0', notes: '' });
      await expect(loadStored(dir)).rejects.toThrow(/contradictory/);
      await expect(loadStored(dir, 1)).resolves.toBeDefined();
    });
    it('a folder with no results/ folder throws "No results/ folder"', async () => {
      const empty = path.join(root, 'empty'); await mkdir(empty);
      await expect(loadStored(empty)).rejects.toThrow(/No results\/ folder/);
    });
  });

  it('the output directory may not sit inside (or contain) the reference directory', async () => {
    const f = await folder();
    await expect(run(f, { output: path.join(f.dir, 'report') })).rejects.toThrow(/overlap/);
    await expect(run(f, { output: root })).rejects.toThrow(/overlap/);
  });

  describe('CLI (npm run parity -- --golden G-01 …)', () => {
    const cli = (args: string[]) => spawnSync(process.execPath, [TSX, 'parity/cli.ts', ...args], { encoding: 'utf8', timeout: 120000 });
    const common = (f: Awaited<ReturnType<typeof folder>>) => ['--golden', 'G-01', '--xapp-ref', f.dir, '--calls', path.join(f.dir, 'calls.json'), '--assets', path.join(f.dir, 'assets.json'),
      '--tool-field', SYNTHETIC_FIELDS.toolField, '--input-field', SYNTHETIC_FIELDS.inputField, '--output', f.out];

    it('exits 0 and prints status passed for the synthetic folder', async () => {
      const f = await folder(); const r = cli(common(f));
      expect(r.status, r.stderr).toBe(0); expect(JSON.parse(r.stdout)).toMatchObject({ golden: 'G-01', status: 'passed', steps: 21, passed: 21 });
    });
    it('exits 1 for a perturbed folder', async () => {
      const f = await folder(); const rec = await readRecord(f.dir, 'S12.vid'); const blocks = (rec.result_text as string).split(BLOCK); const data = JSON.parse(blocks[1]); data.data.results[0].endTime += 0.5; blocks[1] = JSON.stringify(data);
      await writeRecord(f.dir, 'S12.vid', { ...rec, result_text: blocks.join(BLOCK) });
      const r = cli(common(f)); expect(r.status).toBe(1); expect(JSON.parse(r.stdout).status).toBe('failed');
    });
    it('exits 2 when a step is uncompared', async () => {
      const f = await folder(); const calls = path.join(root, 'calls-s90.json'); await writeFile(calls, JSON.stringify([[...f.calls[0], 'S90'], f.calls[1]]));
      const args = common(f); args[args.indexOf('--calls') + 1] = calls;
      const r = cli(args); expect(r.status).toBe(2); expect(JSON.parse(r.stdout).status).toBe('uncompared');
    });
    it('--golden G-99 and missing arguments are usage errors (non-zero, usage text)', async () => {
      const f = await folder(); const other = common(f); other[1] = 'G-99';
      const a = cli(other); expect(a.status).not.toBe(0); expect(a.stderr).toMatch(/--golden G-01 --xapp-ref/);
      const b = cli(['--golden', 'G-01', '--xapp-ref', f.dir]); expect(b.status).not.toBe(0); expect(b.stderr).toMatch(/--calls <calls\.json>/);
    });
    it('--self-check together with --xapp-ref still refuses', async () => {
      const f = await folder(); const r = cli(['--self-check', '--xapp-ref', f.dir]);
      expect(r.status).not.toBe(0);
    });
  });
});
