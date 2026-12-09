// SPDX-License-Identifier: AGPL-3.0-only
// T16 OT-6 (#7b) export-only setup (tests/ui/t16-export-only-support.ts; r2 + re-review N6, lane A: a separate focused test file):
// the setup FAILS on missing or mutated bytes, on a probe failure, and on an unexplained worker or preparation row; and passes on a
// clean state (the positive controls, so a check that always fails would show). Real code throughout: the support's own page-side
// functions run here with the real ProjectStore over fake-indexeddb, the real probeMedia and the real lock module; the stored
// originals live in an in-memory MediaStore (the tests/t14-ingest.test.ts pattern), which is how bytes are mutated or removed.
// No page: the worker / CDP / page / request instruments only collect observations in the browser, and the decision on them is the
// pure checkGate / checkAfterGate, which is tested here on explicit observations. Whether the browser-side collection sees every
// worker is NOT verified here (re-review Q4); that rests on the Playwright run.
// '@playwright/test' is mocked only so the support's imports (t02-support, t15-support, t16a-support take `expect` from it) load under
// vitest; nothing here calls it. Whether the unmocked import would load under vitest is not verified.
// Written, not run (lane A lights gated).
import 'fake-indexeddb/auto';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore } from '../apps/web/src/store/database';
import type { MediaStore } from '../apps/web/src/store/media';
import { mediaError } from '../apps/web/src/media/codes';
import { heldLocks, lockNames, withLock } from '../apps/web/src/media/locks';
import { probeMedia, type MediaInfo } from '../apps/web/src/media/probe';
import { hasStore, STORE } from './media-fixtures';
import {
  checkAfterGate, checkBytes, checkFresh, checkGate, checkProbePersist, checkScoped, classify, entryState, ExportOnlyError, fixtureManifest,
  IMPORT_INVENTORY, INERT_PATH, probeAndPersist, readBack, REPO_FS_PREFIX, scopedSnapshot, type GateObs, type Mods, type Upload,
} from './ui/t16-export-only-support';

vi.mock('@playwright/test', () => ({
  expect: () => { throw new Error('t16-export-only-support.test: @playwright/test is not used here'); },
  test: { info: () => { throw new Error('t16-export-only-support.test: @playwright/test is not used here'); } },
}));

const opened: ProjectStore[] = [];
let tick = Date.parse('2026-11-24T00:00:00Z');
function mk() {
  const files = new Map<string, Blob>();
  const media: MediaStore = {
    write: async (id, blob) => { files.set(id, blob); }, read: async id => { const b = files.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; },
    remove: async (kind, id) => { if (kind === 'asset') files.delete(id); }, list: async () => [...files.keys()],
    writeProxy: async () => {}, readProxy: async () => { throw mediaError('WORKSPACE_FILE_MISSING'); },
  };
  const store = new ProjectStore(crypto.randomUUID(), () => tick++, media); opened.push(store);
  const mods: Mods = { projectStore: store, probeMedia, lockNames: async () => [...await heldLocks()] };
  return { store, files, mods };
}
afterEach(async () => { for (const s of opened.splice(0)) await s.close(); });
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
/** Real upload + attach through the product store, as uploadAsset does in the page (t15-support.ts:34-40). */
async function upload(store: ProjectStore, projectId: string, bytes: Uint8Array<ArrayBuffer>, name: string, type = 'video/mp4') {
  const a = await store.upload(new File([bytes], name, { type })); await store.attach(projectId, a.id); return a.id;
}
const MANIFEST_MD = fileURLToPath(new URL('../fixtures/Cutframe test fixtures (C).md', import.meta.url));
const OT6 = ['tos-speech-45s.mp4', 'tos-action-30s.mp4', 'tos-credits-music-40s.mp4'];

describe('the fixture manifest', () => {
  it('has a size and SHA-256 row for each OT-6 corpus file', () => {
    const m = fixtureManifest();
    for (const n of OT6) expect(m.get(n)?.sha256, n).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('fresh-storage precondition (N9): fails "unsupported: shared storage", never skips', () => {
  it('passes on an empty store with no cutframe lock (positive control)', async () => {
    const { mods } = mk();
    const s = await entryState(null, mods);
    expect(s).toEqual({ assets: 0, projects: 0, links: 0, locks: [] });
    expect(() => checkFresh(s)).not.toThrow();
  });
  it('fails when a project already exists', async () => {
    const { store, mods } = mk();
    await store.create('left over');
    expect(() => checkFresh({ assets: 0, projects: 0, links: 0, locks: [] })).not.toThrow();
    const s = await entryState(null, mods);
    expect(() => checkFresh(s)).toThrow(/unsupported: shared storage \(assets 0, projects 1/);
  });
  it('fails when a cutframe lock is held', async () => {
    const { mods } = mk();
    await withLock(lockNames.prepare('some-asset'), async () => {
      const s = await entryState(null, mods);
      expect(() => checkFresh(s)).toThrow(/unsupported: shared storage .*cutframe-prepare:some-asset/);
    });
  });
});

describe('probe failure', () => {
  it('a source the real probeMedia cannot read fails the setup (no probe fields, no probe step)', async () => {
    const { store, mods } = mk(), { id } = await store.create('T16 probe failure');
    const bytes = readFileSync(MANIFEST_MD), assetId = await upload(store, id, bytes, 'not-media.mp4');
    const r = await probeAndPersist({ assetId, sha256: sha(bytes) }, mods);
    expect(r.error).toMatch(/^probe failed/);
    expect(() => checkProbePersist(r, sha(bytes))).toThrow(ExportOnlyError);
    expect(() => checkProbePersist(r, sha(bytes))).toThrow(/probe failed/);
    const row = await store.row<{ media?: unknown; processing_steps: Record<string, string> }>('assets', assetId);
    expect(row?.media).toBeUndefined();
    expect(row?.processing_steps).toEqual({ upload: 'complete' });
  });
});

describe.skipIf(!hasStore)('real probe on the OT-6 corpus file tos-action-30s.mp4 (fixture store)', () => {
  const file = path.join(STORE, 'corpus', 'tos-action-30s.mp4'), name = path.basename(file);
  async function uploaded() {
    const t = mk(), { id } = await t.store.create('T16 export-only'), bytes = readFileSync(file), assetId = await upload(t.store, id, bytes, name);
    const u: Upload = { file, name, assetId, fileSize: bytes.length, fileSha256: sha(bytes), manifest: fixtureManifest().get(name) };
    return { ...t, id, bytes, u };
  }
  it('clean upload + real probe pass every check (positive control); probe is never "complete", steps untouched', async () => {
    const { mods, id, u } = await uploaded();
    expect(() => checkBytes(u, { assetId: u.assetId })).toThrow(); // a read-back with no hash is not a pass
    checkBytes(u, await readBack({ assetId: u.assetId }, mods));
    const r = await probeAndPersist({ assetId: u.assetId, sha256: u.fileSha256 }, mods);
    checkProbePersist(r, u.fileSha256);
    expect(r.stored?.steps).toEqual({ upload: 'complete' });
    expect(r.stored?.status).toBe('processing');
    const snap = await scopedSnapshot({ projectId: id, assetIds: [u.assetId] }, mods);
    expect(checkScoped(snap, { projectId: id, assets: [{ id: u.assetId, sha256: u.fileSha256, size: u.fileSize }] }, 'gate')).toEqual([]);
  });
  it('N5 with the real probe: when the sha256 guard trips, updateAsset returns the unchanged row and the setup fails on its fields', async () => {
    const { store, mods, u } = await uploaded();
    await store.updateAsset(u.assetId, a => ({ ...a, sha256: 'f'.repeat(64) }));
    const r = await probeAndPersist({ assetId: u.assetId, sha256: u.fileSha256 }, mods);
    expect(r.stored).toBeTruthy(); // truthy, yet not written: hence the field comparison
    expect(() => checkProbePersist(r, u.fileSha256)).toThrow(/stored sha256 .*stored media is not the probe result/);
  });
});

// Review fix 2: the N6 bytes and row cases need no corpus: small synthetic bytes with a synthetic manifest entry built from them.
describe('bytes, guarded persistence and scoped rows on synthetic bytes (no fixture store needed)', () => {
  const name = 't16-synthetic.mp4';
  /** A fixed probe result, injected through Mods only for the synthetic N5 case (the real probe cannot read these bytes). */
  const INFO: MediaInfo = { container: 'mp4', mimeType: 'video/mp4', durationMs: 1000, video: null, audio: null, image: null, capturedAt: null, latitude: null, longitude: null, decoder: null };
  async function uploaded() {
    const t = mk(), { id } = await t.store.create('T16 export-only synthetic');
    const bytes = new TextEncoder().encode(`T16 export-only synthetic original ${crypto.randomUUID()}\n`.repeat(64)), assetId = await upload(t.store, id, bytes, name);
    const u: Upload = { file: name, name, assetId, fileSize: bytes.length, fileSha256: sha(bytes), manifest: { size: bytes.length, sha256: sha(bytes) } };
    return { ...t, id, bytes, u };
  }
  it('the synthetic bytes pass the bytes check (positive control)', async () => {
    const { mods, u } = await uploaded();
    expect(() => checkBytes(u, { assetId: u.assetId })).toThrow(); // a read-back with no hash is not a pass
    checkBytes(u, await readBack({ assetId: u.assetId }, mods));
  });
  it('mutated bytes fail', async () => {
    const { files, mods, bytes, u } = await uploaded();
    const mutated = new Uint8Array(bytes); mutated[mutated.length >> 1] ^= 0xff; files.set(u.assetId, new Blob([mutated]));
    expect(() => checkBytes(u, { assetId: u.assetId })).toThrow();
    const r = await readBack({ assetId: u.assetId }, mods);
    expect(() => checkBytes(u, r)).toThrow(/read-back SHA-256/);
  });
  it('missing bytes fail', async () => {
    const { files, mods, u } = await uploaded();
    files.delete(u.assetId);
    const r = await readBack({ assetId: u.assetId }, mods);
    expect(() => checkBytes(u, r)).toThrow(/original missing/);
  });
  it('a file with no fixture-manifest row, or a manifest hash that differs, fails', async () => {
    const { mods, u } = await uploaded(), r = await readBack({ assetId: u.assetId }, mods);
    expect(() => checkBytes({ ...u, manifest: undefined }, r)).toThrow(/no row in the fixture manifest/);
    expect(() => checkBytes({ ...u, manifest: { size: u.fileSize, sha256: '0'.repeat(64) } }, r)).toThrow(/!= manifest/);
  });
  it('N5: when the sha256 guard trips, updateAsset returns the unchanged row and the setup fails on its fields', async () => {
    const { store, mods, u } = await uploaded();
    await store.updateAsset(u.assetId, a => ({ ...a, sha256: 'f'.repeat(64) }));
    const r = await probeAndPersist({ assetId: u.assetId, sha256: u.fileSha256 }, { ...mods, probeMedia: async () => INFO });
    expect(r.stored).toBeTruthy(); // truthy, yet not written: hence the field comparison
    expect(() => checkProbePersist(r, u.fileSha256)).toThrow(/stored sha256 .*stored media is not the probe result/);
  });
  it('an unexplained preparation row fails the gate', async () => {
    const { store, mods, id, u } = await uploaded();
    await store.putRow('preparations', { id: u.assetId, attemptId: 'not-ours', phase: 'running', startedAt: 0, updatedAt: 0, sourceRevision: u.fileSha256, budgetMs: 300_000 });
    // No probe here, so "no persisted probe media" is reported too: toContain, not exact equality.
    const scoped = checkScoped(await scopedSnapshot({ projectId: id, assetIds: [u.assetId] }, mods), { projectId: id, assets: [{ id: u.assetId, sha256: u.fileSha256, size: u.fileSize }] }, 'gate');
    expect(scoped).toContain(`gate: unexplained per-asset row preparations:${u.assetId}`);
    expect(() => checkGate({ ...CLEAN, scoped })).toThrow(/unexplained per-asset row preparations:/);
  });
  it('N1: a tombstoned link is not a live link and fails the scoped check', async () => {
    const { store, mods, id, u } = await uploaded();
    await store.detach(id, u.assetId);
    expect(await store.projectAssets(id)).toEqual([]);
    const f = checkScoped(await scopedSnapshot({ projectId: id, assetIds: [u.assetId] }, mods), { projectId: id, assets: [{ id: u.assetId, sha256: u.fileSha256, size: u.fileSize }] }, 'gate');
    expect(f.join('\n')).toMatch(/links of the project/);
  });
});

const ORIGIN = 'http://127.0.0.1:4173';
const ok = (p: string) => ({ url: `${ORIGIN}${p}`, method: 'GET', resourceType: 'script', phase: 'setup' as const, status: 200, done: 'finished' as const, ms: 0 });
/** A clean setup window: the inert document and the traced import inventory, all finished. */
const CLEAN: GateObs = {
  cdp: { attached: [] }, workers: [], liveWorkers: [], extraPages: [], websockets: [],
  requests: [{ ...ok(INERT_PATH), resourceType: 'document' }, ...IMPORT_INVENTORY.map(ok)], resources: IMPORT_INVENTORY.map(p => `${ORIGIN}${p}`), locks: [], scoped: [],
};
describe('the quiescence gate decision', () => {
  it('passes a clean setup window (positive control)', () => { expect(() => checkGate(CLEAN)).not.toThrow(); });
  it('an unexplained worker fails, created during setup or alive at the gate', () => {
    expect(() => checkGate({ ...CLEAN, workers: [`${ORIGIN}/src/media/work.ts?worker_file&type=module`] })).toThrow(/worker created during setup/);
    expect(() => checkGate({ ...CLEAN, liveWorkers: [`${ORIGIN}/vendor/libav/x.mjs`] })).toThrow(/worker alive at the gate/);
    expect(() => checkGate({ ...CLEAN, cdp: { attached: [{ type: 'worker', url: 'blob:x' }] } })).toThrow(/CDP target attached during setup: worker/);
  });
  it('an instrument that could not attach is "unsupported", never a pass', () => {
    expect(() => checkGate({ ...CLEAN, cdp: { attached: [], error: 'no CDP' } })).toThrow(/unsupported: CDP/);
  });
  it('N4: /@vite/client or /src/main.tsx (exact) or a 504 in the setup window fails; a /@vite/ prefix alone is not the rule', () => {
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, ok('/src/main.tsx')] })).toThrow(/app entry requested during setup/);
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, ok('/@vite/client')] })).toThrow(/app entry requested during setup/);
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, { ...ok('/src/store/database.ts'), status: 504 }] })).toThrow(/504 during setup/);
    expect(classify(`${ORIGIN}/@vite/env`)).toBeNull(); // not in the inventory: fails as unexplained, not as an app entry
  });
  it('a module outside the import inventory (a scheduler), the libav path, an outstanding request, a lock or an extra page fails', () => {
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, ok('/src/media/prepare.ts')] })).toThrow(/not in the import inventory: .*prepare\.ts/);
    expect(() => checkGate({ ...CLEAN, resources: [...CLEAN.resources, `${ORIGIN}/src/media/ingest.ts`] })).toThrow(/resource not in the import inventory/);
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, ok('/src/media/libav.ts')] })).toThrow(/unsupported: probe took the libav path/);
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, { ...ok('/src/media/probe.ts'), done: undefined }] })).toThrow(/outstanding at the gate/);
    expect(() => checkGate({ ...CLEAN, locks: ['cutframe-upload:a'] })).toThrow(/lock held or pending at the gate/);
    expect(() => checkGate({ ...CLEAN, extraPages: ['about:blank'] })).toThrow(/page outside the allowlist/);
  });
  it('after the gate: F9 export loads are labelled by phase, not flagged; the app entry or a 504 is an instrument finding', () => {
    const after = (p: string, status = 200) => ({ ...ok(p), phase: 'after-gate' as const, status });
    const clean = checkAfterGate([after('/src/media/worker-client.ts'), after('/src/media/work.ts'), after('/src/export/index.ts')], []);
    expect(clean.failures).toEqual([]);
    expect(clean.labels.map(l => l.label)).toEqual(['legitimate export load (F9)', 'legitimate export load (F9)', 'after the gate (export phase), provenance not verified']);
    expect(checkAfterGate([after('/src/main.tsx')], []).failures.join()).toMatch(/instrument finding \(N4\)/);
    expect(checkAfterGate([after('/src/export/index.ts', 504)], []).failures.join()).toMatch(/504 after the gate/);
    expect(checkAfterGate([], ['after the full export: unexplained per-asset row preparations:a']).failures).toHaveLength(1);
  });
});
/** #7b run1 (27 Nov): the gate saw the dep cache (<repo>/node_modules/.vite, outside the root 'apps/web') under /@fs/<repo root>, as
 *  mediabunny.js -> src-<hash>.js -> rolldown-runtime-<hash>.js, all ?v=<browserHash>. The first five rows are red before the fix;
 *  the old rule returns null for every /@fs/ URL, so the last five are green before and after and guard against a fix that is wider. */
const DEPS = `${ORIGIN}${REPO_FS_PREFIX}/node_modules/.vite/deps`;
const SEEN = ['mediabunny.js', 'src-KUi2jHl2.js', 'rolldown-runtime-BtDSRbSq.js'].map(f => `${DEPS}/${f}?v=9cc6f9c8`);
describe('the dep rule (lane A 27 Nov 07:00): the /@fs/ form #7b run1 saw, and nothing wider', () => {
  it('the observed mediabunny.js URL is a dep', () => { expect(classify(SEEN[0]), SEEN[0]).toBe('dep'); });
  it('the observed src-<hash>.js chunk URL is a dep', () => { expect(classify(SEEN[1]), SEEN[1]).toBe('dep'); });
  it('the observed rolldown-runtime-<hash>.js chunk URL is a dep', () => { expect(classify(SEEN[2]), SEEN[2]).toBe('dep'); });
  it('the query is ignored (classify tests the pathname only): no query, ?v=<token> and another query are all a dep', () => {
    for (const q of ['', '?v=9cc6f9c8', '?import&x=1']) expect(classify(`${DEPS}/mediabunny.js${q}`), q).toBe('dep');
  });
  it('checkGate passes the clean window plus only the six observed items (3 requests, 3 resources)', () => {
    expect(() => checkGate({ ...CLEAN, requests: [...CLEAN.requests, ...SEEN.map(url => ({ ...ok('/'), url }))], resources: [...CLEAN.resources, ...SEEN] })).not.toThrow();
  });
  it('null for a /@fs/ path outside the repo root', () => {
    for (const u of [`${ORIGIN}/@fs/elsewhere/node_modules/.vite/deps/mediabunny.js`, `${ORIGIN}${REPO_FS_PREFIX}-other/node_modules/.vite/deps/mediabunny.js`]) expect(classify(u), u).toBeNull();
  });
  it('null for another file under .vite/deps', () => {
    for (const f of ['react.js', 'exifr.js', '@mediabunny_ac3.js', '_metadata.json']) expect(classify(`${DEPS}/${f}`), f).toBeNull();
  });
  it('null for a chunk with another prefix', () => {
    for (const f of ['react-BhJ4D3O2.js', 'three.module-Caod3F7a.js']) expect(classify(`${DEPS}/${f}`), f).toBeNull();
  });
  it("null for a non-deps file under the root's node_modules", () => {
    expect(classify(`${ORIGIN}${REPO_FS_PREFIX}/node_modules/mediabunny/dist/modules/src/index.js`)).toBeNull();
  });
  it('the root form stays a dep', () => { expect(classify(`${ORIGIN}/node_modules/.vite/deps/mediabunny.js?v=9cc6f9c8`)).toBe('dep'); });
});
