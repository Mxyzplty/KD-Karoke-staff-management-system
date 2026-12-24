// SPDX-License-Identifier: AGPL-3.0-only
// T16 OT-6 (#7b) export-only setup (method A; proposal "t16-ot6-export-only-proposal r2 (C)", re-review N1-N9, lane A WRITE GO 24 Nov).
// Method label: "export-only setup: upload+probe, no preparation; lane A 24 Nov". An explicitly labelled test method, NOT full-ingest
// acceptance: the assets stay processing_status 'processing' with processing_steps { upload: 'complete' } (database.ts:166); the test
// runs the real probeMedia and persists only its real fields (prepare.ts:150 mapping minus `location` and the `probe` step); it never
// writes probe: 'complete' and never touches processing_steps. Export accepts a 'processing' asset (export/prep.ts:125-126).
// Bypassed (never loaded or run by this setup):
//   - main.tsx and the app/editor mount (React, the editor's preview decoder and audio pools); the Vite client and HMR connection;
//   - on app mount (main.tsx:29): projectStore.retryCleanup(), recoverOnLoad (scanMissing, resumePreparations; prepare.ts:278-285)
//     and connectProviders(projectStore) (N8);
//   - bindPreparationLifecycle pagehide / visibility hooks (prepare.ts:50-56, bound at main.tsx:31);
//   - createProject's page.goto('/') (t02-support.ts:58) and openProject's last_accessed_at write (line not re-traced);
//   - prepareAsset claims, budget timers, heartbeat, retries; placeName; thumbnails, waveform, proxy; T19 analysis, transcription,
//     embeddings.
// Retained, not mocked: real projectStore.create / upload (SHA-256, OPFS) / attach, linkClip's read+save, real probeMedia on the page
// main thread (as media/worker-client.ts:35 calls it), and the unchanged export (runExport -> startExport / awaitExport).
// Teardown: option (b), lane A 24 Nov. Cleanup relies on disposing the owned context; there is no teardown helper. Evidence (b7ffada):
//   - playwright.config.ts:3 has no storageState or persistent context (only baseURL, webServer, reporter);
//   - OT6 imports the base test from '@playwright/test' (t16-expp.spec.ts:41), not t16-persistent-support.ts;
//   - browser.newPage() gives an owned context (playwright-core coreBundle.js newPage sets page._ownedContext, re-review Q3), which
//     the OT6 afterAll's page.close() at t16-expp.spec.ts:171 closes.
//   The fresh-storage precondition below (N9) turns that into an observed fact: a non-empty store fails "unsupported: shared storage".
//   If OT6 ever moves to the persistent fixture, re-review N1's option (a) teardown becomes mandatory.
// Quiescence gate (fails closed, never a grace wait): page.on('worker') + page.workers(); a CDP session with Target.setAutoAttach
// (recorded and detached at the gate, N7); an initial-page allowlist by identity; navigator.locks.query(); a request / response log;
// websockets; the import inventory (request log + performance resource entries); per-asset-id store and OPFS checks (N1, N3).
// Not observable (no web API): open OPFS handles, in-flight IndexedDB transactions, pending timers. Their absence rests on every setup
// promise being awaited and on the import inventory showing that no scheduler module was loaded.
// The page-side functions (entryState, readBack, probeAndPersist, scopedSnapshot) take an optional `mods` argument: in the page it is
// absent and they import the real modules from the dev server; tests/t16-export-only-support.test.ts passes the real modules over
// fake-indexeddb. The checkers (checkFresh, checkBytes, checkProbePersist, checkScoped, checkGate, checkAfterGate) are pure.
// Written, not run (lane A lights gated).
import { test } from '@playwright/test';
import type { BrowserContext, CDPSession, Page, Request, TestInfo, WebSocket, Worker } from '@playwright/test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { ProjectStore } from '../../apps/web/src/store/database';
import type { MediaInfo } from '../../apps/web/src/media/probe';
import { linkClip } from './t02-support';
import { uploadAsset } from './t15-support';
import { mimeOf } from './t16a-support';

export const EXPORT_ONLY_METHOD = 'export-only setup: upload+probe, no preparation; lane A 24 Nov';
/** The one inert same-origin path (N2: the font route matches only fonts.(googleapis|gstatic).com, parity/t16-store-fonts.ts:25). */
export const INERT_PATH = '/__t16-export-only';
const INERT_HTML = '<!doctype html><meta charset="utf-8"><title>T16 export-only setup</title>';
/** Per-asset stores, all keyed by asset id (N3: keyPath 'id', database.ts:31; removed per id at :15, :292; prepare.ts:82). */
export const ASSET_CACHES = ['thumbnails', 'waveforms', 'preparations', 'transcripts', 'analyses', 'rhythms', 'search_index'] as const;
/** Import inventory traced at b7ffada (static imports; type-only imports are erased): store/database.ts:2-9; store/model.ts:2 (type
 *  only); store/media.ts:2-3; media/codes.ts:3; media/files.ts:3-4; media/probe.ts:4-9; media/sha256.ts, bigtiff.ts, heif.ts: none.
 *  probe.ts:81 imports ./libav dynamically for containers Mediabunny cannot read, and libav.ts:33-34 lets libav.js start its own worker
 *  (vendor behaviour, not verified), so the libav path is NOT in the inventory: it fails the gate as unsupported. probe.ts:214 (exifr)
 *  is for images only. */
// versions/crosstab.ts: store/database.ts imports it since f328482a. It does nothing when it loads: it only defines constants, one unset
// variable (activeChannel) and a class; the BroadcastChannel is opened by the class's constructor. Its own imports are type-only.
// Static imports of the listed files traced again on 72c96d1a (23 Dec 2026).
export const IMPORT_INVENTORY = ['/src/store/database.ts', '/src/store/model.ts', '/src/store/media.ts', '/src/media/codes.ts', '/src/media/files.ts', '/src/media/locks.ts', '/src/media/sha256.ts', '/src/media/probe.ts', '/src/media/bigtiff.ts', '/src/media/heif.ts', '/src/versions/crosstab.ts'] as const;
/** The /@fs/ prefix under which Vite serves this repo's files outside its root 'apps/web' (vite.config.ts:33), as #7b run1 saw it
 *  (27 Nov): '/@fs/' + the repo root, taken at run time from this module's location (as MANIFEST below), with forward slashes, an
 *  upper-case drive letter and no leading or trailing slash. The Linux form (a POSIX root drops its leading slash) is NOT verified:
 *  #7b runs only on Windows. A root with characters that a URL path percent-encodes would not match, and fails the gate closed. */
export const REPO_FS_PREFIX = `/@fs/${fileURLToPath(new URL('../../', import.meta.url)).replaceAll('\\', '/').replace(/^\/+|\/+$/g, '').replace(/^[a-z]:/, d => d.toUpperCase())}`;
/** Pre-bundled bare imports (vite.config.ts:33 optimizeDeps.include has mediabunny). Vite 8.3.5 pre-bundles with rolldown, and its
 *  cache (<repo>/node_modules/.vite, outside the root 'apps/web') is served under REPO_FS_PREFIX, as #7b run1 saw it (27 Nov); the
 *  root form is kept, and classify() sends both forms through this rule, on the pathname only (the ?v= query is ignored). The entry
 *  is exact; src-<hash>.js and rolldown-runtime-<hash>.js are its static chunk chain (mediabunny.js -> src-* -> rolldown-runtime-*,
 *  no import() calls; _metadata.json `chunks`). A chunk loads only when an importer asks for it, so another dep loading in setup
 *  still fails on its own entry name. esbuild's chunk-<hash>.js is dropped. A renamed chunk prefix fails the gate closed, by design,
 *  and then this list needs a reviewed revision (lane A 27 Nov 07:00), never a silent widening. */
const DEP = /^\/node_modules\/\.vite\/deps\/(mediabunny\.js|src-[\w-]+\.js|rolldown-runtime-[\w-]+\.js)$/;
/** N4: exact paths only, never a /@vite/ prefix. */
const APP_ENTRY = ['/@vite/client', '/src/main.tsx'];
/** F9: loaded by the export graph after startExport (render/decoder-pool.ts:97, render/sources.ts:79); legitimate after the gate. */
const EXPORT_LOADS = ['/src/media/worker-client.ts', '/src/media/work.ts'];

export class ExportOnlyError extends Error { constructor(message: string) { super(`T16 export-only setup: ${message}`); this.name = 'ExportOnlyError'; } }
const fail = (failures: string[], what: string) => { if (failures.length) throw new ExportOnlyError(`${what}: ${failures.join('; ')}`); };

// ---- the fixture manifest (in-repo) ------------------------------------------------------------------------------------------------
export type ManifestEntry = { size: number; sha256: string };
const MANIFEST = fileURLToPath(new URL('../../fixtures/Cutframe test fixtures (C).md', import.meta.url));
/** The fixture manifest's rows "| `name` | bytes | `sha256` | ..." (fixtures/Cutframe test fixtures (C).md:29-38 for the corpus). */
export function fixtureManifest(file = MANIFEST): Map<string, ManifestEntry> {
  const out = new Map<string, ManifestEntry>();
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\| `([^`]+)` \| (\d+) \| `([0-9a-f]{64})` \|/.exec(line);
    if (m) out.set(m[1], { size: Number(m[2]), sha256: m[3] });
  }
  return out;
}

// ---- page-side functions (self-contained: no reference to this module's scope; `mods` only from tests) --------------------------------
export type Mods = { projectStore: ProjectStore; probeMedia?: (blob: Blob, name: string, kind: 'video' | 'image' | 'audio') => Promise<MediaInfo>; lockNames?: () => Promise<string[]> };
export type EntryState = { assets: number; projects: number; links: number; locks: string[] };
/** N9: the state at setup entry, before the first create. */
export async function entryState(_arg: null, mods?: Mods): Promise<EntryState> {
  const s = '/src/store/database.ts', store: ProjectStore = mods?.projectStore ?? (await import(/* @vite-ignore */ s)).projectStore;
  const names = mods?.lockNames ?? (async () => {
    const locks = (navigator as unknown as { locks?: { query(): Promise<{ held?: { name?: string }[]; pending?: { name?: string }[] }> } }).locks;
    if (!locks) throw new Error('unsupported: navigator.locks is not available');
    const q = await locks.query(); return [...(q.held ?? []), ...(q.pending ?? [])].map(l => l.name ?? '');
  });
  const [assets, projects, links, locks] = await Promise.all([store.rows('assets'), store.rows('projects'), store.rows('links'), names()]);
  return { assets: assets.length, projects: projects.length, links: links.length, locks: locks.filter(n => n.startsWith('cutframe-')) };
}
export type ReadBack = { assetId: string; error?: string; size?: number; sha256?: string; stored?: { sha256: string | null; status: string; steps: Record<string, string>; location: unknown } };
/** Reads the stored original back (projectStore.media.read) and hashes it; also returns the asset row's own sha256 and status. */
export async function readBack(arg: { assetId: string }, mods?: Mods): Promise<ReadBack> {
  const s = '/src/store/database.ts', store: ProjectStore = mods?.projectStore ?? (await import(/* @vite-ignore */ s)).projectStore;
  const row = await store.row<{ sha256?: string | null; processing_status: string; processing_steps: Record<string, string>; location: unknown }>('assets', arg.assetId);
  if (!row) return { assetId: arg.assetId, error: 'asset row missing' };
  const stored = { sha256: row.sha256 ?? null, status: row.processing_status, steps: row.processing_steps, location: row.location };
  let blob: Blob;
  try { blob = await store.media.read(arg.assetId); } catch (e) { return { assetId: arg.assetId, stored, error: `original missing: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}` }; }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return { assetId: arg.assetId, stored, size: blob.size, sha256: Array.from(digest, b => b.toString(16).padStart(2, '0')).join('') };
}
export type ProbeResult = { assetId: string; error?: string; info?: MediaInfo; stored?: { sha256: string | null; durationMs: number | null; media: unknown; recorded_at: unknown; latitude: unknown; longitude: unknown; location: unknown; status: string; steps: Record<string, string> } | null };
/** F6: the real probeMedia on the stored original, then ONLY its real fields through updateAsset, guarded by an unchanged sha256
 *  (the predicate runs inside updateAsset's one transaction, database.ts:226-233). Never probe: 'complete'; processing_steps untouched. */
export async function probeAndPersist(arg: { assetId: string; sha256: string }, mods?: Mods): Promise<ProbeResult> {
  const s = '/src/store/database.ts', p = '/src/media/probe.ts';
  const store: ProjectStore = mods?.projectStore ?? (await import(/* @vite-ignore */ s)).projectStore;
  const probe = mods?.probeMedia ?? (await import(/* @vite-ignore */ p)).probeMedia;
  const asset = await store.row<{ name: string; type: 'video' | 'image' | 'audio' }>('assets', arg.assetId);
  if (!asset) return { assetId: arg.assetId, error: 'asset row missing' };
  let info: MediaInfo;
  try { info = await probe(await store.media.read(arg.assetId), asset.name, asset.type); }
  catch (e) { return { assetId: arg.assetId, error: `probe failed: ${(e as { code?: string }).code ?? ''} ${(e as Error).message}` }; }
  const next = await store.updateAsset(arg.assetId, current => current.sha256 !== arg.sha256 ? current
    : { ...current, media: info, durationMs: info.durationMs, recorded_at: info.capturedAt, latitude: info.latitude, longitude: info.longitude });
  const stored = next ? { sha256: next.sha256 ?? null, durationMs: next.durationMs, media: next.media ?? null, recorded_at: next.recorded_at, latitude: next.latitude ?? null, longitude: next.longitude ?? null, location: next.location, status: next.processing_status ?? '', steps: { ...next.processing_steps } } : null;
  return { assetId: arg.assetId, info, stored };
}
export type Scoped = {
  project: boolean; links: { id: string; assetId: string; deleted_at: string | null }[]; cacheRows: string[]; cleanupRows: string[];
  assets: Record<string, { present: boolean; status?: string; steps?: Record<string, string>; sha256?: string | null; location?: unknown; probeFields?: boolean; size?: number; opfsError?: string }>;
  locks: string[];
};
/** N1/N3: every check by this project's id and this setup's asset ids. Links are read with NO deleted_at filter (deleteAssets
 *  tombstones links, database.ts:296; projectAssets filters on deleted_at, :358), and OPFS by asset id (media.read). */
export async function scopedSnapshot(arg: { projectId: string; assetIds: string[] }, mods?: Mods): Promise<Scoped> {
  const s = '/src/store/database.ts', store: ProjectStore = mods?.projectStore ?? (await import(/* @vite-ignore */ s)).projectStore;
  const caches = ['thumbnails', 'waveforms', 'preparations', 'transcripts', 'analyses', 'rhythms', 'search_index'] as const;
  const names = mods?.lockNames ?? (async () => {
    const locks = (navigator as unknown as { locks?: { query(): Promise<{ held?: { name?: string }[]; pending?: { name?: string }[] }> } }).locks;
    if (!locks) throw new Error('unsupported: navigator.locks is not available');
    const q = await locks.query(); return [...(q.held ?? []), ...(q.pending ?? [])].map(l => l.name ?? '');
  });
  const out: Scoped = { project: !!(await store.row('projects', arg.projectId)), links: [], cacheRows: [], cleanupRows: [], assets: {}, locks: (await names()).filter(n => n.startsWith('cutframe-')) };
  out.links = (await store.library()).links.filter(l => l.projectId === arg.projectId).map(l => ({ id: l.id, assetId: l.assetId, deleted_at: l.deleted_at }));
  if (await store.row('cleanup', `project:${arg.projectId}`)) out.cleanupRows.push(`project:${arg.projectId}`);
  for (const id of arg.assetIds) {
    for (const c of caches) if (await store.row(c, id) !== undefined) out.cacheRows.push(`${c}:${id}`);
    if (await store.row('cleanup', `asset:${id}`)) out.cleanupRows.push(`asset:${id}`);
    const a = await store.row<{ processing_status: string; processing_steps: Record<string, string>; sha256?: string | null; location: unknown; media?: unknown }>('assets', id);
    const entry: Scoped['assets'][string] = a ? { present: true, status: a.processing_status, steps: a.processing_steps, sha256: a.sha256 ?? null, location: a.location, probeFields: a.media != null } : { present: false };
    try { entry.size = (await store.media.read(id)).size; } catch (e) { entry.opfsError = `${(e as { code?: string }).code ?? ''} ${(e as Error).message}`; }
    out.assets[id] = entry;
  }
  return out;
}

// ---- pure checkers ------------------------------------------------------------------------------------------------------------------
/** N9 / item 2: fresh storage at setup entry, else "unsupported: shared storage". Never a skip. */
export function checkFresh(s: EntryState) {
  if (s.assets || s.projects || s.links || s.locks.length) throw new ExportOnlyError(`unsupported: shared storage (assets ${s.assets}, projects ${s.projects}, links ${s.links}, cutframe locks [${s.locks.join(', ')}])`);
}
export type Upload = { file: string; name: string; assetId: string; fileSize: number; fileSha256: string; manifest?: ManifestEntry };
/** Bytes: SHA-256 of the read-back original = the asset row's sha256 = the uploaded file's = the fixture manifest's; sizes equal. */
export function checkBytes(u: Upload, r: ReadBack) {
  const f: string[] = [];
  if (!u.manifest) f.push(`${u.name}: no row in the fixture manifest`);
  else {
    if (u.manifest.sha256 !== u.fileSha256) f.push(`${u.name}: file SHA-256 ${u.fileSha256} != manifest ${u.manifest.sha256}`);
    if (u.manifest.size !== u.fileSize) f.push(`${u.name}: file ${u.fileSize} bytes != manifest ${u.manifest.size}`);
  }
  if (r.error) f.push(`${u.name}: ${r.error}`);
  else {
    if (r.sha256 !== u.fileSha256) f.push(`${u.name}: read-back SHA-256 ${r.sha256} != uploaded ${u.fileSha256}`);
    if (r.stored?.sha256 !== u.fileSha256) f.push(`${u.name}: asset.sha256 ${r.stored?.sha256} != uploaded ${u.fileSha256}`);
    if (r.size !== u.fileSize) f.push(`${u.name}: read-back ${r.size} bytes != uploaded ${u.fileSize}`);
  }
  if (r.stored && (r.stored.status !== 'processing' || !isDeepStrictEqual(r.stored.steps, { upload: 'complete' }))) f.push(`${u.name}: after upload the row is ${r.stored.status} ${JSON.stringify(r.stored.steps)}, want processing { upload: 'complete' } (database.ts:166)`);
  fail(f, 'bytes');
}
/** N5: compare the fields updateAsset returned (it returns the unchanged row when the guard trips, database.ts:230-231). */
export function checkProbePersist(r: ProbeResult, sha256: string) {
  const f: string[] = [];
  if (r.error) f.push(`${r.assetId}: ${r.error}`);
  else if (!r.stored) f.push(`${r.assetId}: updateAsset returned no row (the asset is gone)`);
  else {
    const s = r.stored, i = r.info!;
    if (s.sha256 !== sha256) f.push(`${r.assetId}: stored sha256 ${s.sha256} != uploaded ${sha256}`);
    if (s.durationMs !== i.durationMs) f.push(`${r.assetId}: stored durationMs ${s.durationMs} != probe ${i.durationMs}`);
    if (!isDeepStrictEqual(s.media, i)) f.push(`${r.assetId}: stored media is not the probe result (guard tripped or write lost)`);
    if (s.recorded_at !== i.capturedAt || s.latitude !== i.latitude || s.longitude !== i.longitude) f.push(`${r.assetId}: recorded_at / latitude / longitude are not the probe's`);
    if (s.location !== null) f.push(`${r.assetId}: location ${JSON.stringify(s.location)}, want null (no placeName)`);
    if (s.status !== 'processing' || !isDeepStrictEqual(s.steps, { upload: 'complete' })) f.push(`${r.assetId}: row is ${s.status} ${JSON.stringify(s.steps)}, want processing { upload: 'complete' } (no probe step written)`);
  }
  fail(f, 'probe');
}
export type Expected = { projectId: string; assets: { id: string; sha256: string; size: number }[] };
/** The scoped store / OPFS state: project present; its links exactly the setup's assets, all live; no per-asset cache row (preparation
 *  included), no queued cleanup; each asset processing { upload: 'complete' }, its sha256, location null, probe fields present; OPFS
 *  original present with its size; no cutframe-* lock. Returns failures (the caller decides when to throw). */
export function checkScoped(s: Scoped, e: Expected, when: string): string[] {
  const f: string[] = [], ids = e.assets.map(a => a.id).sort();
  if (!s.project) f.push(`${when}: project ${e.projectId} row missing`);
  const live = s.links.filter(l => l.deleted_at === null).map(l => l.assetId).sort();
  if (!isDeepStrictEqual(live, ids) || s.links.length !== ids.length) f.push(`${when}: links of the project ${JSON.stringify(s.links)} != the setup's assets ${JSON.stringify(ids)} (no tombstones expected)`);
  for (const r of s.cacheRows) f.push(`${when}: unexplained per-asset row ${r}`);
  for (const r of s.cleanupRows) f.push(`${when}: unexplained cleanup row ${r}`);
  for (const a of e.assets) {
    const x = s.assets[a.id];
    if (!x?.present) { f.push(`${when}: asset ${a.id} row missing`); continue; }
    if (x.status !== 'processing' || !isDeepStrictEqual(x.steps, { upload: 'complete' })) f.push(`${when}: asset ${a.id} is ${x.status} ${JSON.stringify(x.steps)}, want processing { upload: 'complete' }`);
    if (x.sha256 !== a.sha256) f.push(`${when}: asset ${a.id} sha256 ${x.sha256} != ${a.sha256}`);
    if (x.location !== null) f.push(`${when}: asset ${a.id} location ${JSON.stringify(x.location)}, want null`);
    if (!x.probeFields) f.push(`${when}: asset ${a.id} has no persisted probe media`);
    if (x.opfsError || x.size !== a.size) f.push(`${when}: asset ${a.id} OPFS original ${x.opfsError ?? `${x.size} bytes`} != ${a.size} bytes`);
  }
  for (const l of s.locks) f.push(`${when}: lock held or pending ${l}`);
  return f;
}
/** What a setup-window request is, by the import inventory; null = not explained. */
export function classify(url: string): 'inert' | 'module' | 'dep' | 'font' | 'inline' | 'browser' | null {
  let u: URL; try { u = new URL(url); } catch { return null; }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return 'inline';
  if (/^fonts\.(googleapis|gstatic)\.com$/.test(u.hostname)) return 'font';
  if (u.pathname === INERT_PATH) return 'inert';
  if ((IMPORT_INVENTORY as readonly string[]).includes(u.pathname)) return 'module';
  if (DEP.test(u.pathname.startsWith(`${REPO_FS_PREFIX}/`) ? u.pathname.slice(REPO_FS_PREFIX.length) : u.pathname)) return 'dep';
  // Chromium may ask for /favicon.ico for a top-level document; whether it does here is not verified.
  if (u.pathname === '/favicon.ico') return 'browser';
  return null;
}
export type Req = { url: string; method: string; resourceType: string; phase: 'setup' | 'after-gate'; status?: number; done?: 'finished' | 'failed'; failure?: string; ms: number };
export type GateObs = {
  cdp: { attached: { type: string; url: string }[]; error?: string };
  workers: string[]; liveWorkers: string[]; extraPages: string[]; websockets: string[];
  requests: Req[]; resources: string[]; locks: string[]; scoped: string[];
};
/** The quiescence gate. Any failure throws; an instrument that could not attach is "unsupported". */
export function checkGate(o: GateObs) {
  const f: string[] = [];
  if (o.cdp.error) f.push(`unsupported: CDP Target.setAutoAttach: ${o.cdp.error}`);
  for (const t of o.cdp.attached) f.push(`CDP target attached during setup: ${t.type} ${t.url}`);
  for (const w of o.workers) f.push(`worker created during setup: ${w}`);
  for (const w of o.liveWorkers) f.push(`worker alive at the gate: ${w}`);
  for (const p of o.extraPages) f.push(`page outside the allowlist: ${p}`);
  for (const w of o.websockets) f.push(`websocket during setup: ${w}`);
  for (const r of o.requests) {
    const p = (() => { try { return new URL(r.url).pathname; } catch { return r.url; } })();
    if (APP_ENTRY.includes(p)) f.push(`app entry requested during setup (N4): ${r.url}`);
    if (r.status === 504) f.push(`504 during setup (N4): ${r.url}`);
    if (!r.done) f.push(`request outstanding at the gate: ${r.url}`);
    if (r.done === 'failed') f.push(`request failed during setup: ${r.url} ${r.failure ?? ''}`);
    if (/\/src\/media\/libav\.ts$/.test(p)) f.push(`unsupported: probe took the libav path (${r.url}); its worker is not covered`);
    else if (!classify(r.url)) f.push(`not in the import inventory: ${r.url}`);
  }
  for (const url of o.resources) if (!classify(url)) f.push(`resource not in the import inventory: ${url}`);
  for (const l of o.locks) f.push(`lock held or pending at the gate: ${l}`);
  f.push(...o.scoped);
  fail(f, 'quiescence gate');
}
/** N4 after the gate: a /@vite/client or /src/main.tsx request, or a 504, is an instrument finding that stops the run for review;
 *  F9's export loads are labelled; everything else is recorded with its phase (provenance by initiator chain is not verified). */
export function checkAfterGate(requests: Req[], scoped: string[]) {
  const f: string[] = [], labels: { url: string; label: string }[] = [];
  for (const r of requests) {
    const p = (() => { try { return new URL(r.url).pathname; } catch { return r.url; } })();
    if (APP_ENTRY.includes(p)) f.push(`instrument finding (N4): ${r.url} requested after the gate; stop for review`);
    if (r.status === 504) f.push(`instrument finding (N4): 504 after the gate: ${r.url}; stop for review`);
    labels.push({ url: r.url, label: EXPORT_LOADS.includes(p) ? 'legitimate export load (F9)' : 'after the gate (export phase), provenance not verified' });
  }
  f.push(...scoped);
  return { failures: f, labels };
}

// ---- the ledger (Playwright side) ---------------------------------------------------------------------------------------------------
export type ExportOnlyLedger = {
  method: string; startedAt: string; gateAt?: string; finishedAt?: string;
  entry?: EntryState; uploads: Upload[]; readBacks: ReadBack[]; probes: { assetId: string; info?: MediaInfo; stored?: ProbeResult['stored'] }[];
  gate?: GateObs; gateScoped?: Scoped; afterGate?: { requests: Req[]; workers: string[]; labels: { url: string; label: string }[]; scoped?: Scoped; failures: string[] };
  notVerified: string[];
};
type Monitor = { ledger: ExportOnlyLedger; attachCdp: () => Promise<void>; stop: () => void; gate: (expected: Expected) => Promise<void>; afterGate: () => { requests: Req[]; workers: string[] } };
async function monitor(page: Page): Promise<Monitor> {
  const context: BrowserContext = page.context(), t0 = Date.now(), initialPages = new Set(context.pages());
  const ledger: ExportOnlyLedger = { method: EXPORT_ONLY_METHOD, startedAt: new Date(t0).toISOString(), uploads: [], readBacks: [], probes: [], notVerified: [
    'whether page.on(\'worker\') and CDP auto-attach list nested and libav workers (re-review Q4)',
    'whether context request events include worker-initiated requests (re-review Q4)',
    'whether the three OT6 MP4s take the mediabunny probe path (r2 libav risk; the libav path fails the gate)',
    'Vite 8.3.5 serving no /@vite/client to a route-fulfilled document and the pre-bundled deps file names (N4)',
    'any effect of the extra CDP session on timing before it is detached at the gate (N7)',
    'where Playwright shows attachments made in beforeAll',
    'whether Vite\'s dev server injects /@vite/env or /@vite/client into module worker entries (vite.config.ts worker.format \'es\'): '
      + 'if it injects /@vite/client and context request events include worker requests, finish() throws on every run (N4.3 instrument finding)',
  ] };
  let phase: 'setup' | 'after-gate' = 'setup';
  const requests = new Map<Request, Req>(), workers: { url: string; phase: string }[] = [], sockets: string[] = [];
  const onRequest = (r: Request) => requests.set(r, { url: r.url(), method: r.method(), resourceType: r.resourceType(), phase, ms: Date.now() - t0 });
  const onResponse = (res: { request(): Request; status(): number }) => { const e = requests.get(res.request()); if (e) e.status = res.status(); };
  const onFinished = (r: Request) => { const e = requests.get(r); if (e) e.done = 'finished'; };
  const onFailed = (r: Request) => { const e = requests.get(r); if (e) { e.done = 'failed'; e.failure = r.failure()?.errorText; } };
  const onWorker = (w: Worker) => workers.push({ url: w.url(), phase });
  const onSocket = (w: WebSocket) => sockets.push(`${phase} ${w.url()}`);
  context.on('request', onRequest); context.on('response', onResponse); context.on('requestfinished', onFinished); context.on('requestfailed', onFailed);
  page.on('worker', onWorker); page.on('websocket', onSocket);
  const cdpState: GateObs['cdp'] = { attached: [], error: 'CDP auto-attach never sent' };
  let cdp: CDPSession | undefined;
  // Review fix 3: sent after the inert goto and before the first evaluate (no worker can exist before the first module import), so
  // whether the setting survives the about:blank -> http navigation does not matter.
  const attachCdp = async () => {
    delete cdpState.error;
    try {
      cdp = await context.newCDPSession(page);
      cdp.on('Target.attachedToTarget', e => { if (phase === 'setup') cdpState.attached.push({ type: e.targetInfo.type, url: e.targetInfo.url }); });
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    } catch (e) { cdpState.error = (e as Error).message; }
  };
  const stop = () => {
    context.off('request', onRequest); context.off('response', onResponse); context.off('requestfinished', onFinished); context.off('requestfailed', onFailed);
    page.off('worker', onWorker); page.off('websocket', onSocket);
  };
  const gate = async (expected: Expected) => {
    // N7: record, then switch auto-attach off and detach before the export; a failed detach is an unknown instrument state.
    if (cdp) {
      try { await cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }); await cdp.detach(); }
      catch (e) { cdpState.error = `${cdpState.error ?? ''} detach at the gate: ${(e as Error).message}`.trim(); }
    }
    const scoped = await page.evaluate(scopedSnapshot, { projectId: expected.projectId, assetIds: expected.assets.map(a => a.id) });
    const resources = await page.evaluate(() => performance.getEntriesByType('resource').map(e => e.name));
    const obs: GateObs = {
      cdp: cdpState, workers: workers.filter(w => w.phase === 'setup').map(w => w.url), liveWorkers: page.workers().map(w => w.url()),
      extraPages: context.pages().filter(p => p !== page && !initialPages.has(p)).map(p => p.url()), websockets: [...sockets],
      requests: [...requests.values()].filter(r => r.phase === 'setup'), resources, locks: scoped.locks, scoped: checkScoped({ ...scoped, locks: [] }, expected, 'gate'),
    };
    ledger.gate = obs; ledger.gateScoped = scoped; ledger.gateAt = new Date().toISOString();
    checkGate(obs);
    phase = 'after-gate';
  };
  const afterGate = () => ({ requests: [...requests.values()].filter(r => r.phase === 'after-gate'), workers: workers.filter(w => w.phase === 'after-gate').map(w => w.url) });
  return { ledger, attachCdp, stop, gate, afterGate };
}
/** Review fix 1: a snapshot of the ledger as it stands, so a failure before finish() still leaves the evidence. */
async function attachLedger(name: string, ledger: ExportOnlyLedger) {
  await test.info().attach(name, { body: JSON.stringify(ledger, null, 2), contentType: 'application/json' });
}

export type ExportOnlySetup = { id: string; assets: Record<string, string>; ledger: ExportOnlyLedger; finish: (testInfo: TestInfo) => Promise<void> };
/** Export-only setup on `page` (which must not have navigated yet): monitors, inert document, fresh-storage precondition, real create,
 *  upload + attach + link, byte verification, real probe with guarded persistence, quiescence gate. Returns { id, assets } as setup()
 *  does (t16a-support.ts:48-57), plus the ledger and `finish`, which the spec calls after its first full export to attach the ledger. */
export async function exportOnlySetup(page: Page, doc: unknown, files: Record<string, string>, title: string): Promise<ExportOnlySetup> {
  // Review fix 4: requests made before monitor() starts are never seen by the gate.
  if (page.url() !== 'about:blank') throw new ExportOnlyError(`unsupported: page already navigated (${page.url()}), want about:blank at entry`);
  const m = await monitor(page), { ledger } = m;
  try {
    // N2: exact same-origin path only (never a glob that could catch /src/**), so the font route (fonts.* hosts only) cannot overlap.
    await page.route(u => u.pathname === INERT_PATH && ['127.0.0.1', 'localhost'].includes(u.hostname), r => r.fulfill({ status: 200, contentType: 'text/html', body: INERT_HTML }));
    await page.goto(INERT_PATH);
    await m.attachCdp();
    ledger.entry = await page.evaluate(entryState, null);
    checkFresh(ledger.entry);
    const id = await page.evaluate(async ({ doc, title }) => { const s = '/src/store/database.ts'; const { projectStore } = await import(/* @vite-ignore */ s); return (await projectStore.create(title, doc)).id as string; }, { doc, title });
    const manifest = fixtureManifest(), byFile = new Map<string, Upload>(), assets: Record<string, string> = {};
    for (const [clipId, file] of Object.entries(files)) {
      let u = byFile.get(file);
      if (!u) {
        const bytes = readFileSync(file), name = path.basename(file);
        const assetId = await uploadAsset(page, id, bytes, name, mimeOf(file));
        u = { file, name, assetId, fileSize: bytes.length, fileSha256: createHash('sha256').update(bytes).digest('hex'), manifest: manifest.get(name) };
        byFile.set(file, u); ledger.uploads.push(u);
      }
      await linkClip(page, id, u.assetId, clipId); assets[clipId] = u.assetId;
    }
    for (const u of byFile.values()) { const r = await page.evaluate(readBack, { assetId: u.assetId }); ledger.readBacks.push(r); checkBytes(u, r); }
    for (const u of byFile.values()) {
      const r = await page.evaluate(probeAndPersist, { assetId: u.assetId, sha256: u.fileSha256 });
      ledger.probes.push({ assetId: u.assetId, info: r.info, stored: r.stored });
      checkProbePersist(r, u.fileSha256);
    }
    const expected: Expected = { projectId: id, assets: [...byFile.values()].map(u => ({ id: u.assetId, sha256: u.fileSha256, size: u.fileSize })) };
    await m.gate(expected);
    // Review fix 1: the gate-time ledger, so an export failure before finish() still leaves the gate evidence.
    await attachLedger('export-only proof ledger (at the gate)', ledger);
    const finish = async (testInfo: TestInfo) => {
      const after = m.afterGate();
      m.stop();
      const scoped = await page.evaluate(scopedSnapshot, { projectId: id, assetIds: expected.assets.map(a => a.id) });
      const { failures, labels } = checkAfterGate(after.requests, checkScoped(scoped, expected, 'after the full export'));
      ledger.afterGate = { ...after, labels, scoped, failures }; ledger.finishedAt = new Date().toISOString();
      await testInfo.attach('export-only proof ledger (after the gate)', { body: JSON.stringify(ledger, null, 2), contentType: 'application/json' });
      fail(failures, 'after the gate');
    };
    return { id, assets, ledger, finish };
  } catch (e) {
    // Review fix 1: attach the ledger so far, then rethrow the original failure (an attach failure is appended, never swallowed).
    try { await attachLedger('export-only proof ledger (setup failure)', ledger); }
    catch (a) { if (e instanceof Error) e.message += ` [ledger attach also failed: ${(a as Error).message}]`; }
    throw e;
  }
}
