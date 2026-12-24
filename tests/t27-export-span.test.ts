// SPDX-License-Identifier: AGPL-3.0-only
// T27 slice 3, step 5: the export ranges the G-03 and G-04 runners ask for, through their OWN default exporters (no `exporter`
// option: parity/g03-export.ts browserExporter, parity/g04-export.ts's default lambda) and the real exportRanges
// (parity/g08-export.ts). Only vite and the browser are stubbed, as tests/t16-g06-export.test.ts (N5) does, with a persistent context
// added (both runners export with persistent: true). The page stub records the document of the setup call and the range of each
// export call, and fails each export, so no exported frame is decoded. Each recorded range then goes through the real prepare()
// (apps/web/src/export/prep.ts), the call the export makes (apps/web/src/export/pipeline.ts).
// Oracle: a cluster of stored frames a…b exports exactly frames a…b, floor(startS × fps) = a and ceil(endS × fps) − 1 = b, and a
// one-frame cluster exactly frame a (tickets T27 Build 3 and 4). The heavy run on c3 (13 Dec) refused G-03's one-frame clusters
// with CLIENT_BUG: their range had startS = endS.
// Synthetic stored folders only. The fixture store is an empty folder, so the CJK frames are skipped, as in that heavy run.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runG03 } from '../parity/g03';
import { runG04 } from '../parity/g04';
import { browserExporter, compareExport as g03Export } from '../parity/g03-export';
import { compareExport as g04Export } from '../parity/g04-export';
import { G03_FIELDS, G03_FRAME_NAME, writeSyntheticG03 } from '../parity/g03-synthetic';
import { G04_FRAME_NAME, writeSyntheticG04 } from '../parity/g04-synthetic';
import { prepare } from '../apps/web/src/export/prep';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { createEditor } from '../apps/web/src/timeline/harness';

// ---- vite and the browser, stubbed. exportRanges imports both lazily.
type Recorded = { doc: unknown; range: { startS: number; endS: number } };
const page = vi.hoisted(() => ({ doc: undefined as unknown, recorded: [] as { doc: unknown; range: { startS: number; endS: number } }[], routes: [] as [unknown, (route: unknown) => unknown][], servers: { created: 0, closed: 0 }, cjkLoaded: true, closed: false, routeFails: false }));
vi.mock('vite', () => ({ createServer: async () => { page.servers.created++; return { listen: async () => {}, resolvedUrls: { local: ['http://127.0.0.1:9/'] }, close: async () => { page.servers.closed++; } }; } }));
vi.mock('@playwright/test', () => {
  const p = { route: async () => {}, goto: async () => {}, on: () => {}, waitForTimeout: async () => {},
    evaluate: async (code: string) => {
      if (code.includes('document.fonts')) { if (page.closed) throw Error('the context is closed'); return page.cjkLoaded; }
      const setup = /\)\((\{"doc":.*\})\)$/s.exec(code);
      if (setup) { page.doc = JSON.parse(setup[1]).doc; return 'stub-project'; }
      const exported = /\)\((\{"id":.*\})\)$/s.exec(code);
      if (exported) { page.recorded.push({ doc: page.doc, range: JSON.parse(exported[1]).range }); return { error: 'stubbed browser' }; }
      return code.includes('.library()') ? [] : true;
    } };
  const context = { pages: () => [p], newPage: async () => p, route: async (url: unknown, handler: (route: unknown) => unknown) => { if (page.routeFails) throw Error('synthetic: no route'); if (typeof url !== 'function' && !(url instanceof RegExp)) throw Error('the route stub models RegExp and predicate matchers only'); page.routes.push([url, handler]); }, close: async () => { page.closed = true; } };
  return { chromium: { launchPersistentContext: async () => { page.closed = false; return { ...context }; } } };
});

const T = 300_000;
let root: string, store: string;
beforeAll(async () => { root = await mkdtemp(path.join(tmpdir(), 't27-export-span-')); store = path.join(root, 'empty-store'); await mkdir(store); });
afterAll(async () => { await rm(root, { recursive: true, force: true }); });
beforeEach(() => { page.doc = undefined; page.recorded.length = 0; page.routes.length = 0; page.servers.created = page.servers.closed = 0; });

/** What the real prepare() makes of a recorded range: the plan's frames, or the refusal. */
const prepared = ({ doc, range }: Recorded) => {
  try { const { plan } = prepare(doc as ProjectDocument, range); return { first: plan.first, count: plan.count }; }
  catch (e) { return { error: `${(e as { code?: string }).code}: ${(e as Error).message}` }; }
};
const frames = (clusters: [number, number][]) => clusters.map(([a, b]) => ({ first: a, count: b - a + 1 }));
/** G-03: the Latin and emoji frames (CJK skipped) in clusters of gap 15: the 7 ranges of the c3 heavy run. */
const G03_CLUSTERS: [number, number][] = [[180, 190], [210, 210], [239, 250], [270, 270], [299, 299], [3600, 3610], [3640, 3659]];
/** G-04: frames 15, 135, 165, 315, 465 and 615 (parity/g04-synthetic.ts G04_EXPORT), one cluster each. */
const G04_CLUSTERS: [number, number][] = [[15, 15], [135, 135], [165, 165], [315, 315], [465, 465], [615, 615]];
/** The runner asked for exactly these clusters, and the real prepare() plans exactly frames a…b for each. */
function pinned(ex: { [key: string]: any } | undefined, clusters: [number, number][]) {
  expect(ex!.ranges.map((r: { range: [number, number] }) => r.range)).toStrictEqual(clusters);
  expect(page.recorded.map(prepared)).toStrictEqual(frames(clusters));
}
const json = async (file: string) => JSON.parse(await readFile(file, 'utf8'));
const handlerFor = (url: string) => [...page.routes].reverse().find(([m]) => typeof m === 'function' ? m(new URL(url)) : m instanceof RegExp && m.test(url))?.[1];
const answer = async (url: string) => { let got: unknown; await handlerFor(url)?.({ request: () => ({ url: () => url }), fulfill: async (x: unknown) => { got = x; }, fetch: async () => { throw Error('no network in this test'); } }); return got; };

describe('T27 --export ranges through the runners\' own exporters and the real prepare() (synthetic; vite and the browser stubbed)', () => {
  it('G-03: each cluster of stored frames exports exactly frames a…b, one-frame clusters included', async () => {
    const ref = path.join(root, 'g03'), s4 = path.join(root, 'g03-s4.mp4');
    await writeSyntheticG03(ref, { exportFrames: true });
    await writeFile(s4, 'S4 stand-in: recorded by --media, never decoded (the browser is stubbed)');
    const report = await runG03(ref, { calls: await json(path.join(ref, 'calls.json')), ...G03_FIELDS, frameName: G03_FRAME_NAME, frameTimeUnit: 'frame',
      output: path.join(root, 'g03-out'), assets: await json(path.join(ref, 'assets.json')), export: g03Export(ref, { frameName: G03_FRAME_NAME, media: { S4: s4 }, store }) });
    pinned(report.export, G03_CLUSTERS);
  }, T);

  it('G-04: each stored frame, a one-frame cluster, exports exactly that frame', async () => {
    const dir = path.join(root, 'g04'), s1 = path.join(root, 'g04-s1.mp4'), s4 = path.join(root, 'g04-s4.mp4');
    const written = await writeSyntheticG04(dir, { exportFrames: true });
    await writeFile(s1, 'S1 stand-in: recorded by --media, never decoded (the browser is stubbed)');
    await writeFile(s4, 'S4 stand-in: recorded by --media, never decoded (the browser is stubbed)');
    const report = await runG04(dir, { calls: written.calls, toolField: written.toolField, inputField: written.inputField, blockBase: written.blockBase,
      output: path.join(root, 'g04-out'), assets: await json(path.join(dir, 'assets.json')),
      export: g04Export(dir, { frameName: G04_FRAME_NAME, frameTimeUnit: 'frame', media: { S1: s1, S4: s4 }, store }) });
    pinned(report.export, G04_CLUSTERS);
  }, T);

  it('answers 404 to every Google Fonts request but the Noto Sans SC CSS and the CJK fixture, which win by registering later (fix 2, F7(a))', async () => {
    const out = path.join(root, 'fonts-out'), font = path.join(root, 'cjk-dummy.ttf'), css = 'https://fonts.googleapis.com/css2?family=Roboto:wght@400;700&display=swap';
    const woff = 'https://fonts.gstatic.com/s/roboto/v1/synthetic.woff2', notoWoff = 'https://fonts.gstatic.com/s/notosanssc/v36/synthetic.woff2', noto = 'https://fonts.googleapis.com/css2?family=Noto+Sans+SC:wght@100..900', cjk = 'https://fonts.gstatic.com/cjk-fixture';
    await writeFile(font, 'not a font: nothing draws with it');
    await browserExporter()(createEditor().doc, {}, [[0, 0]], out).catch(() => undefined); // the routes are the subject, not the stubbed export
    for (const u of [css, woff, notoWoff, noto]) expect(await answer(u), u).toEqual({ status: 404 });
    page.routes.length = 0;
    await browserExporter({ cjkFont: font })(createEditor().doc, {}, [[0, 0]], out).catch(() => undefined);
    for (const u of [css, woff, notoWoff]) expect(await answer(u), u).toEqual({ status: 404 });
    expect(await answer(noto)).toMatchObject({ contentType: 'text/css' });
    expect(await answer(cjk)).toMatchObject({ contentType: 'font/ttf' });
  }, T);

  it('asks the export page whether a Noto Sans SC face is loaded, before its context closes; without a font file it never is (review Major 3)', async () => {
    const out = path.join(root, 'loaded-out'), font = path.join(root, 'cjk-loaded.ttf');
    await writeFile(font, 'not a font: nothing draws with it');
    for (const loaded of [true, false]) {
      page.cjkLoaded = loaded;
      expect((await browserExporter({ cjkFont: font })(createEditor().doc, {}, [[0, 0]], out)).fonts, `the page says ${loaded}`).toEqual({ cjk: 0, loaded });
      expect(page.closed).toBe(true);
    }
    page.cjkLoaded = true;
    expect((await browserExporter()(createEditor().doc, {}, [[0, 0]], out)).fonts, 'no font file').toEqual({ cjk: 0, loaded: false });
  }, T);

  it('closes the Vite server when the CJK font file cannot be read: the read happens before the export starts (fix 2, F7(b))', async () => {
    const missing = path.join(root, 'no-such-font.ttf');
    await expect(browserExporter({ cjkFont: missing })(createEditor().doc, {}, [[0, 0]], path.join(root, 'missing-font-out'))).rejects.toThrow(/ENOENT/);
    expect(page.servers.closed).toBe(page.servers.created);
  }, T);

  it('closes the browser when a route cannot be installed on it (review Minor 11)', async () => {
    page.routeFails = true;
    try { await expect(browserExporter()(createEditor().doc, {}, [[0, 0]], path.join(root, 'route-out'))).rejects.toThrow(/synthetic: no route/); }
    finally { page.routeFails = false; }
    expect(page.closed).toBe(true);
  }, T);

  it('counts both parity defaults in every parity-switches body it serves (review Minor 10)', async () => {
    const { switches } = await browserExporter()(createEditor().doc, {}, [[0, 0]], path.join(root, 'bodies-out')), handler = handlerFor('http://127.0.0.1:9/src/text/parity-switches.ts')!;
    const serve = async (text: string) => { let got: { body?: string } = {}; await handler({ fetch: async () => ({ text: async () => text }), fulfill: async (x: { body?: string }) => { got = x; } }); return got.body; };
    const body = 'export const PARITY = { weightFace: "switch", fontChain: "bundled", gradientText: "render" };';
    expect(await serve(body)).toBe(body.replace('"switch"', '"keep"'));
    await serve(body.replace('"bundled"', '"os"'));
    expect(switches).toEqual({ served: 2, replaced: [1, 1], bundled: [1, 0] });
  }, T);
});
