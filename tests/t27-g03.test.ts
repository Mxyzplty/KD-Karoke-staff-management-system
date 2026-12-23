// SPDX-License-Identifier: AGPL-3.0-only
// T27 first slice: `npm run parity -- --golden G-03 …` replays a SYNTHETIC G-03 stored folder (parity/g03-synthetic.ts) through the
// real CLI, call scope only. NOT Xapp parity: no stored reference is read. Oracle: tickets § T27 (Build 1 and 4; acceptance "exit
// codes as the other goldens: 0 passed, 1 failed, 2 uncompared"), RC 5.10's record shape, and the T27 first-slice packet (explicit
// replay order, mapped ids, the helper's schema refusal, a compared mismatch told apart from a missing result). The export, T05's
// check and A15's SSIM are later T27 work. The CLI is spawned with separate arguments (as tests/t13-g09.test.ts does), so no shell
// touches the --frame-name regex.
// T27 slice 2 (the last three cases, on the synthetic folder's opt-in variant): c001's refusal before a project opens is replayed
// and compared (lane A, item 86, 18:00, ruling 1; a later getAgentOverview is a named uncompared row), and each context /
// viewItemDetails read is compared with g01's compares and marked rebuilt from its note (ruling 2).
// T27 slice 3 (the last case): the replay runs under PARITY.weightFace 'keep' (Build 1; G-03 decision 1) and restores the switch after.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { G03_FIELDS, G03_FRAME_NAME, G03_IDS, G03_LATE_OVERVIEW, G03_ORDER, G03_PRE_OPEN, G03_READS, G03_REBUILT, writeSyntheticG03, type G03Fault } from '../parity/g03-synthetic';
import type { ProjectDocument } from '../apps/web/src/store/model';

const TSX = path.resolve('node_modules/tsx/dist/cli.mjs');
let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), 'g03-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

type Step = { id: string; tool: string | null; status: string; replayed: boolean; compared: boolean; rebuilt?: boolean; ours?: Record<string, unknown>; diffs: { part: string; path: string }[]; note?: string };
type Folder = { ref: string; calls: string; out: string };
const folder = async (fault?: G03Fault, name = 'ref'): Promise<Folder> => {
  const ref = path.join(root, name);
  await writeSyntheticG03(ref, fault ? { fault } : {});
  return { ref, calls: path.join(ref, 'calls.json'), out: path.join(root, `${name}-out`) };
};
/** The slice-2 variant: c001 first and the two rebuilt reads last. */
const variant = async (fault?: G03Fault, name = 'ref-v'): Promise<Folder> => {
  const ref = path.join(root, name);
  await writeSyntheticG03(ref, { preOpenAndReads: true, ...fault ? { fault } : {} });
  return { ref, calls: path.join(ref, 'calls.json'), out: path.join(root, `${name}-out`) };
};
/** The full G-03 command line; an override of null leaves that flag out. */
const args = (f: Folder, over: Record<string, string | null> = {}) => {
  const flags: Record<string, string | null> = { '--xapp-ref': f.ref, '--calls': f.calls, '--tool-field': G03_FIELDS.toolField, '--input-field': G03_FIELDS.inputField,
    '--frame-name': G03_FRAME_NAME, '--frame-time-unit': 'frame', '--output': f.out, ...over };
  return ['--golden', 'G-03', ...Object.entries(flags).flatMap(([k, v]) => v === null ? [] : [k, v])];
};
const cli = (a: string[]) => spawnSync(process.execPath, [TSX, 'parity/cli.ts', ...a], { encoding: 'utf8', timeout: 120000 });
const steps = (report: { calls: Step[] }) => report.calls;

describe('G-03 call replay (T27 first slice; synthetic stored folder, not Xapp parity)', () => {
  it('replays ordered synthetic G-03 calls', async () => {
    const f = await folder(), r = cli(args(f));
    expect(r.status, r.stderr).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(JSON.parse(await readFile(path.join(f.out, 'report.json'), 'utf8'))).toEqual(report);
    expect(report).toMatchObject({ golden: 'G-03', scope: 'calls', status: 'passed', steps: 10, compared: 10, passed: 10, failed: 0, uncompared: 0, missing: [], unlisted: [] });
    // The explicit list orders the replay, not ts (c013 and c017 carry earlier ts than the calls they depend on).
    expect(steps(report).map(s => s.id)).toEqual([...G03_ORDER]);
    expect(steps(report).every(s => s.status === 'passed' && s.replayed && s.compared && s.diffs.length === 0)).toBe(true);
    expect(steps(report).filter(s => s.rebuilt).map(s => s.id)).toEqual(G03_REBUILT);
    // The schema refusal is one of the ten comparisons: the helper refused before the tool ran.
    expect(steps(report).at(-1)).toMatchObject({ id: 'syn-schema-refusal', tool: 'addText', status: 'passed', ours: { success: false, error: 'Invalid input for addText', code: 'INVALID_TOOL_INPUT' } });
    // Ids learnt from the successful creation outcomes: the track, four items and the split's right piece (the left keeps slot 61's id).
    expect(Object.keys(report.ids).sort()).toEqual(Object.values(G03_IDS).sort());
    expect(new Set(Object.values(report.ids)).size).toBe(6);
    expect(report.frameMapping).toMatchObject({ unit: 'frame', fps: 30 });
    expect(report.frameMapping.probes).toContainEqual({ name: 'slot61-pop-x1-latin-k45.png', frame: 3645, seconds: 121.5 });
  }, 120_000);

  it('fails a seeded result mismatch on the centring row and names the call, tool and fields', async () => {
    const f = await folder('mismatch'), r = cli(args(f));
    expect(r.stdout, r.stderr).toMatch(/^\{/);
    expect(r.status).toBe(1);
    const report = JSON.parse(r.stdout);
    expect(report).toMatchObject({ status: 'failed', steps: 10, compared: 10, passed: 9, failed: 1, uncompared: 0, missing: [] });
    const bad = steps(report).filter(s => s.status === 'failed');
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ id: 's61-transformItem-center', tool: 'transformItem', rebuilt: true, replayed: true, ours: { success: true } });
    expect(bad[0].diffs.map(d => d.path).sort()).toEqual(['code', 'error', 'success']);
  }, 120_000);

  it('reports a missing result file and a row with no outcome as uncompared, never passed', async () => {
    const miss = await folder('missing', 'ref-missing'), r1 = cli(args(miss));
    expect(r1.status, r1.stderr).toBe(2);
    const m = JSON.parse(r1.stdout);
    expect(m).toMatchObject({ status: 'uncompared', steps: 10, compared: 9, passed: 9, failed: 0, uncompared: 1,
      missing: [{ id: 's61-transformItem-center', file: 'results/s61-transformItem-center.json' }], unlisted: [] });
    expect(steps(m).map(s => s.id)).toEqual([...G03_ORDER]);
    expect(steps(m).find(s => s.id === 's61-transformItem-center')).toMatchObject({ status: 'uncompared', replayed: false, compared: false });

    const none = await folder('no-outcome', 'ref-none'), r2 = cli(args(none));
    expect(r2.status, r2.stderr).toBe(2);
    const n = JSON.parse(r2.stdout);
    expect(n).toMatchObject({ status: 'uncompared', steps: 10, compared: 9, passed: 9, failed: 0, uncompared: 1, missing: [] });
    expect(steps(n).find(s => s.id === 'c015-writeKeyframes')).toMatchObject({ status: 'uncompared', replayed: true, compared: false, note: expect.stringMatching(/no stored result/) });
  }, 120_000);

  it('fails a map conflict and reports a stored record left out of --calls as uncompared, never passed', async () => {
    // c017's stored right piece is s04's id, already paired at s04-addText with a different Cutframe id.
    const c = await folder('conflict', 'ref-conflict'), r1 = cli(args(c));
    expect(r1.stdout, r1.stderr).toMatch(/^\{/);
    expect(r1.status).toBe(1);
    const k = JSON.parse(r1.stdout);
    expect(k).toMatchObject({ status: 'failed', steps: 10, compared: 10, passed: 9, failed: 1, uncompared: 0 });
    const bad = steps(k).filter(s => s.status === 'failed');
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ id: 'c017-splitItem', tool: 'splitItem' });
    expect(bad[0].diffs).toHaveLength(1);
    expect(bad[0].diffs[0]).toMatchObject({ part: 'map', path: 'call.data.rightItemId' });
    const { track, s04, s05, s06, s61 } = G03_IDS;
    expect(Object.keys(k.ids).sort()).toEqual([track, s04, s05, s06, s61].sort());

    // The full folder with a list of the first nine ids: the schema-refusal record is stored but not listed.
    const f = await folder(), nine = path.join(root, 'nine.json');
    await writeFile(nine, JSON.stringify([G03_ORDER.slice(0, 9)]));
    const r2 = cli(args(f, { '--calls': nine }));
    expect(r2.status, r2.stderr).toBe(2);
    expect(JSON.parse(r2.stdout)).toMatchObject({ status: 'uncompared', steps: 9, compared: 9, passed: 9, failed: 0, uncompared: 0,
      unlisted: ['syn-schema-refusal'], missing: [] });
  }, 120_000);

  it('refuses malformed --calls (invalid JSON, more than one block, an empty list, a duplicate or unsafe id) as input errors', async () => {
    const f = await folder();
    const write = async (name: string, text: string) => { const p = path.join(root, name); await writeFile(p, text); return p; };
    const cases: [string, RegExp][] = [
      [await write('bad.json', '[["c007-manageTrack",'), /--calls is not valid JSON/],
      [await write('two.json', JSON.stringify([['c007-manageTrack'], ['s04-addText']])), /one ordered block/],
      [await write('empty.json', '[[]]'), /--calls is empty/],
      [await write('dup.json', JSON.stringify([[...G03_ORDER, 'c013-editProperties']])), /duplicate call id 'c013-editProperties'/],
      [await write('escape.json', JSON.stringify([['../c007-manageTrack']])), /invalid call id "\.\.\/c007-manageTrack"/],
    ];
    for (const [calls, message] of cases) {
      const r = cli(args(f, { '--calls': calls }));
      expect(r.stderr).toMatch(message);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
    }
  }, 120_000);

  it('refuses a missing flag, a non-frame time unit, a frame regex that gives no frame index, --export and overlapping paths', async () => {
    const f = await folder();
    const cases: [Record<string, string | null>, RegExp, string[]][] = [
      [{ '--tool-field': null }, /Use --golden G-03/, []],
      [{ '--frame-time-unit': 'ms' }, /--frame-time-unit must be frame for G-03/, []],
      [{ '--frame-name': String.raw`^slot(\d{2})-(.+)\.png$` }, /--frame-name does not map/, []],
      [{ '--output': path.join(f.ref, 'report') }, /overlap/, []],
      // T27 slice 3 (C8 assertion-only edit, lane A 13 Dec 06:12, ruling 1): was "--export: unsupported scope for G-03"; --export is
      // supported now and needs --assets (ruling 4). Moved last so the rows above are checked before it.
      [{}, /--export needs --assets/, ['--export']],
    ];
    for (const [over, message, extra] of cases) {
      const r = cli([...args(f, over), ...extra]);
      expect(r.stderr).toMatch(message);
      expect(r.status).toBe(1);
      expect(r.stdout).toBe('');
    }
  }, 120_000);

  it('replays c001 before a project opens and compares the rebuilt context and viewItemDetails reads', async () => {
    const f = await variant(), r = cli(args(f));
    expect(r.stdout, r.stderr).toMatch(/^\{/);
    expect(r.status).toBe(0);
    const report = JSON.parse(r.stdout);
    expect(report).toMatchObject({ status: 'passed', steps: 13, compared: 13, passed: 13, failed: 0, uncompared: 0, missing: [], unlisted: [] });
    expect(steps(report).map(s => s.id)).toEqual([G03_PRE_OPEN, ...G03_ORDER, ...G03_READS]);
    // c001: the refusal getAgentOverview gives before a project opens, from the same function overview.ts calls.
    expect(steps(report)[0]).toMatchObject({ id: G03_PRE_OPEN, tool: 'getAgentOverview', status: 'passed', replayed: true, compared: true,
      ours: { success: false, code: 'PROJECT_FORBIDDEN', error: 'Open a project owned by your signed-in account.' } });
    expect(steps(report).slice(-2)).toMatchObject([{ tool: 'context', status: 'passed', replayed: true, compared: true, rebuilt: true },
      { tool: 'viewItemDetails', status: 'passed', replayed: true, compared: true, rebuilt: true }]);
    expect(report.rebuilt).toEqual([...G03_REBUILT, ...G03_READS]);
    expect(Object.keys(report.ids).sort()).toEqual(Object.values(G03_IDS).sort());
  }, 120_000);

  it('fails a seeded mismatch in the rebuilt context read and in the rebuilt viewItemDetails read', async () => {
    const cases: [G03Fault, string, string, (ids: Record<string, string>) => string][] = [
      ['context-mismatch', 'context', 'ctx', ids => `tracks.${ids[G03_IDS.track]}.items`],
      ['details-mismatch', 'viewItemDetails', 'vid', ids => `${ids[G03_IDS.s04]}.startTime`],
    ];
    for (const [fault, tool, part, at] of cases) {
      const f = await variant(fault, `ref-${fault}`), r = cli(args(f));
      expect(r.stdout, r.stderr).toMatch(/^\{/);
      expect(r.status).toBe(1);
      const report = JSON.parse(r.stdout);
      expect(report).toMatchObject({ status: 'failed', steps: 13, compared: 13, passed: 12, failed: 1, uncompared: 0 });
      const bad = steps(report).filter(s => s.status === 'failed');
      expect(bad).toHaveLength(1);
      expect(bad[0]).toMatchObject({ tool, rebuilt: true, compared: true });
      expect(bad[0].diffs).toHaveLength(1);
      expect(bad[0].diffs[0]).toMatchObject({ part, path: at(report.ids) });
    }
  }, 120_000);

  it('reports a getAgentOverview after the project opened as uncompared, never passed', async () => {
    const f = await variant('late-overview', 'ref-late'), r = cli(args(f));
    expect(r.stdout, r.stderr).toMatch(/^\{/);
    expect(r.status).toBe(2);
    const report = JSON.parse(r.stdout);
    expect(report).toMatchObject({ status: 'uncompared', steps: 14, compared: 13, passed: 13, failed: 0, uncompared: 1, missing: [], unlisted: [] });
    expect(steps(report).map(s => s.id)).toEqual([G03_PRE_OPEN, G03_ORDER[0], G03_LATE_OVERVIEW, ...G03_ORDER.slice(1), ...G03_READS]);
    expect(steps(report).find(s => s.id === G03_LATE_OVERVIEW)).toMatchObject({ tool: 'getAgentOverview', status: 'uncompared', replayed: false, compared: false,
      note: expect.stringMatching(/T23/) });
  }, 120_000);

  it('replays under weightFace "keep": after c013 sets weight 700, s04 keeps the Roboto Regular face, and the switch is restored', async () => {
    // Imported here, not at the top, so a load failure reddens this case only and not the spawned-CLI cases above.
    const { runG03 } = await import('../parity/g03'), { PARITY } = await import('../apps/web/src/text/parity-switches'), { resolveFont } = await import('../apps/web/src/text/font-registry');
    const f = await folder(), seen: { doc: ProjectDocument; weightFace: string }[] = [];
    const report = await runG03(f.ref, { calls: JSON.parse(await readFile(f.calls, 'utf8')), ...G03_FIELDS, frameName: G03_FRAME_NAME, frameTimeUnit: 'frame', output: f.out,
      export: async (doc: ProjectDocument) => { seen.push({ doc: structuredClone(doc), weightFace: PARITY.weightFace }); return { diffs: [], summary: {} }; } });
    expect(report.status).toBe('passed');
    // The exported state is the replayed one, taken while the replay's switch is still set.
    expect(seen).toHaveLength(1);
    expect(seen[0].weightFace).toBe('keep');
    const regular = resolveFont('Roboto', 'normal', 'normal')!.variant.face, bold = resolveFont('Roboto', '700', 'normal')!.variant.face;
    expect(regular).not.toBe(bold);
    expect(seen[0].doc.items.find(i => i.id === report.ids[G03_IDS.s04])?.details.fontFamily).toBe(regular);
    expect(PARITY.weightFace).toBe('switch');
  }, 120_000);

  it('control: writeFont with c013\'s input gives the Bold face under weightFace "switch" and keeps the Regular face under "keep"', async () => {
    // T27 slice 3, lane A's added check (13 Dec 06:19): the switch itself decides the face, so the "keep" case above can fail.
    const { PARITY } = await import('../apps/web/src/text/parity-switches'), { resolveFont } = await import('../apps/web/src/text/font-registry');
    const { writeFont } = await import('../apps/web/src/text/properties'), { createEditor } = await import('../apps/web/src/timeline/harness');
    const regular = resolveFont('Roboto', 'normal', 'normal')!.variant.face, bold = resolveFont('Roboto', '700', 'normal')!.variant.face;
    expect(regular).not.toBe(bold);
    // A Roboto Regular item, as s04 (parity/g03-synthetic.ts TEXT), and c013's input (its properties).
    const e = createEditor(), track = (e.call('manageTrack', { action: 'create', kind: 'overlay' }) as unknown as { data: { track: { id: string } } }).data.track.id;
    const added = e.call('addText', { duration: 2, font: 'Roboto', fontSize: 120, trackId: track, textContent: 'AB', timelineStart: 0 }) as unknown as { data: { itemId: string } };
    const item = e.doc.items.find(i => i.id === added.data.itemId)!;
    expect(item.details.fontFamily).toBe(regular);
    const c013 = { fontWeight: '700', textAlign: 'center' }, face = PARITY.weightFace;
    const faceUnder = (mode: 'switch' | 'keep') => { PARITY.weightFace = mode; const i = structuredClone(item) as unknown as Parameters<typeof writeFont>[0]; writeFont(i, c013); return i.details.fontFamily; };
    try {
      expect(faceUnder('switch')).toBe(bold);
      expect(faceUnder('keep')).toBe(regular);
    } finally { PARITY.weightFace = face; }
  }, 120_000);
});
