// SPDX-License-Identifier: AGPL-3.0-only
// T45: the export ranges the G-08 and G-18 runners ask for, through the real exportRanges (parity/g08-export.ts). Only vite and the browser
// are stubbed (as in tests/t27-export-span.test.ts, the same check for G-03 and G-04): the page stub records the document of the setup call
// and the range of each export call, and fails each export, so no frame is decoded. Each recorded range then goes through the real
// prepare() (apps/web/src/export/prep.ts), the call the export makes.
// Oracle: a cluster of stored frames a…b exports exactly frames a…b, a one-frame cluster exactly frame a. With exportRanges' default range
// (rangeOf) a one-frame cluster has startS = endS, which the export refuses with CLIENT_BUG.
// Synthetic folders only: file names and an empty window list; no stored reference is read.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compareExport as g08Export } from '../parity/g08-export';
import { compareExport as g18Export } from '../parity/g18-export';
import { prepare } from '../apps/web/src/export/prep';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';

const page = vi.hoisted(() => ({ doc: undefined as unknown, recorded: [] as { doc: unknown; range: { startS: number; endS: number } }[] }));
vi.mock('vite', () => ({ createServer: async () => ({ listen: async () => {}, resolvedUrls: { local: ['http://127.0.0.1:9/'] }, close: async () => {} }) }));
vi.mock('@playwright/test', () => {
  const p = { route: async () => {}, goto: async () => {}, on: () => {}, waitForTimeout: async () => {},
    evaluate: async (code: string) => {
      const setup = /\)\((\{"doc":.*\})\)$/s.exec(code);
      if (setup) { page.doc = JSON.parse(setup[1]).doc; return 'stub-project'; }
      const exported = /\)\((\{"id":.*\})\)$/s.exec(code);
      if (exported) { page.recorded.push({ doc: page.doc, range: JSON.parse(exported[1]).range }); return { error: 'stubbed browser' }; }
      return code.includes('.library()') ? [] : true;
    } };
  return { chromium: { launch: async () => ({ newPage: async () => p, close: async () => {} }) } };
});

let root: string;
beforeAll(async () => { root = await mkdtemp(path.join(tmpdir(), 't45-export-span-')); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });
beforeEach(() => { page.doc = undefined; page.recorded.length = 0; });

/** A 10 s project (300 frames) with one text. */
function project(): ProjectDocument {
  const e = createEditor(), made = e.call('manageTrack', { action: 'create', kind: 'overlay' }) as unknown as { data: { track: { id: string } } };
  expect(e.call('addText', { trackId: made.data.track.id, textContent: 'AB', timelineStart: 0, duration: 10 })).toMatchObject({ success: true });
  return e.doc;
}
/** Frames 30 and 299 (the last one) alone, 60 and 63 in one cluster (gap 15). */
const STORED = [30, 60, 63, 299], WANT = [{ first: 30, count: 1 }, { first: 60, count: 4 }, { first: 299, count: 1 }], NAME = '^E-(\\d+)\\.png$';
async function frames(...folder: string[]) {
  const dir = path.join(root, ...folder);
  await mkdir(dir, { recursive: true });
  for (const n of STORED) await writeFile(path.join(dir, `E-${n}.png`), 'never decoded: the stubbed export fails');
  return dir;
}
/** What the real prepare() makes of each recorded range: the plan's frames, or the refusal. */
const planned = () => page.recorded.map(({ doc, range }) => {
  try { const { plan } = prepare(doc as ProjectDocument, range); return { first: plan.first, count: plan.count }; }
  catch (e) { return { error: `${(e as { code?: string }).code}: ${(e as Error).message}` }; }
});

describe('T45: G-08 and G-18 --export ask for exactly the stored frames (synthetic; vite and the browser stubbed)', () => {
  it('G-08: a one-frame cluster exports that frame', async () => {
    await writeFile(path.join(await frames('g08', 'frames', 'export'), '_windows.json'), '[]');
    await g08Export(path.join(root, 'g08'), { frameName: NAME, frameUnit: 'frame', windows: { start: 'start', length: 'length', label: 'label', unit: 's' } })(project(), 'the end', path.join(root, 'g08-out'));
    expect(planned()).toStrictEqual(WANT);
  }, 60_000);

  it('G-18: a one-frame cluster exports that frame', async () => {
    await frames('g18', 'frames', 'export', 'default');
    await g18Export(path.join(root, 'g18'), { modes: ['default'], frameName: NAME, frameUnit: 'frame' })(project(), 'the end', path.join(root, 'g18-out'));
    expect(planned()).toStrictEqual(WANT);
  }, 60_000);
});
