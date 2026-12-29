// SPDX-License-Identifier: AGPL-3.0-only
// T18 connected-folder and stock group (apps/web/src/agent/tools/media.ts), test writer TB. Oracles:
// - agent tool results §2 listAllowedDir (top-level files[] / directories[] / truncated; limit default 500 counting files and
//   directories; filter default video/image/audio; hidden and system names skipped; browser order; failures with the
//   snake_case code in `error` + "Cutframe note: move the error code into a code field");
// - error codes §11 rows allowed_dir_not_configured, allowed_dir_permission_denied, path_traversal_blocked (the three texts),
//   path_not_found, path_not_a_directory, allowed_dir_unavailable;
// - contracts §2 listAllowedDir / importFromAllowedDir / searchExternalMedia (count default 5, max 10; nothing is added) /
//   addExternalToProject (items[].type required; agent ids ready for addMedia), §3h items 51 and 53, §3i item 57;
// - lane R RC 8.1 D4 / B3 (searchExternalMedia top-level snake_case candidates, partial and provider fields, the D26 plural
//   rule; addExternalToProject per-item added / failed, agent_id + project_asset_id, "candidate not found or expired");
// - results §4 rule 2 (code-less Xapp failures keep `error`, Cutframe adds `code`);
// - lane G review r1 F1 (import reloads the runtime index once after >=1 upload, none when all fail; a runtime gone after an
//   import started is NO_PROJECT with operationMayHaveRun true);
// - T20 ticket row 17, item 180 (6), in place of review r1 F5: addExternalToProject takes its links back when the runtime is
//   gone, so its answer is the plain NO_PROJECT (more in tests/t20-takeback.test.ts);
// - T18 r2 N1 (rulings N1, U2 plan): the agent addMedia reloads the runtime asset index once for an id it does not know;
// - contracts §3h item 53 / §2 addExternalToProject items[].description: "the optional one-line description becomes the searchable
//   summary" (stored trimmed on Asset.source.description; indexed as its own 'summary' chunk by analysis/search.ts FootageIndex).
// Network: global fetch is stubbed; no real request is made. Keys come from a mocked settings/secrets.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---- module mocks (hoisted): the project store, the encrypted key store and the upload pipeline.
const db = vi.hoisted(() => ({ dirs: [] as unknown[], links: [] as unknown[], library: [] as unknown[] }));
const secrets = vi.hoisted(() => ({ keys: {} as Record<string, string> }));
const uploads = vi.hoisted(() => ({ calls: [] as { files: File[]; options: Record<string, unknown> }[], next: 0 }));
vi.mock('../apps/web/src/store/database', () => ({ projectStore: {
  rows: async (table: string) => table === 'dirs' ? db.dirs : [],
  row: async () => undefined, deleteRow: async () => undefined,
  projectAssets: async () => db.links, library: async () => ({ assets: db.library }), attach: async () => undefined,
} }));
vi.mock('../apps/web/src/settings/secrets', () => ({
  getSecret: async (id: string) => secrets.keys[id] ?? null, putSecret: async () => undefined, removeSecret: async () => undefined,
}));
vi.mock('../apps/web/src/media/ingest', () => ({
  uploadToProject: async (_store: unknown, projectId: string, files: File[], options: Record<string, unknown>) => {
    uploads.calls.push({ files, options });
    const assets = files.map(() => { const id = `asset-${++uploads.next}`; const type = String((files[0].type || 'video/x').split('/')[0]);
      db.links.push({ assetId: id, agent_id: `${type}_${uploads.next}`, projectId, deleted_at: null });
      const stored = { id, name: files[0].name, type, durationMs: null, source: options.source }; db.library.push(stored); return stored; });
    return { assets, failed: [], preparing: [] };
  },
}));

import { group } from '../apps/web/src/agent/tools/media';
import { FootageIndex } from '../apps/web/src/analysis/search';
import { assetInput } from '../apps/web/src/analysis/service';
import type { ToolContext } from '../apps/web/src/agent/tools/types';
import { createEditor } from '../apps/web/src/timeline/harness';
import { build, mkTrack } from './t03-fixtures';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const NO_PROJECT = { success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' };
const NOT_CONFIGURED_TEXT = 'No allowed directory is configured on this device. The user can connect one in Settings → External Agent.';

// ---- fake File System Access handles.
type Tree = { [name: string]: Tree | File };
const MTIME = Date.parse('2026-10-20T09:14:02.000Z');
const file = (name: string, type: string, size = 10) => new File([new Uint8Array(size)], name, { type, lastModified: MTIME });
const domError = (name: string) => Object.assign(new Error(name), { name });
function dirHandle(name: string, tree: Tree, permission: PermissionState = 'granted'): Any {
  return {
    kind: 'directory', name,
    queryPermission: async () => permission,
    async getDirectoryHandle(seg: string) { const v = tree[seg]; if (v === undefined) throw domError('NotFoundError'); if (v instanceof File) throw domError('TypeMismatchError'); return dirHandle(seg, v); },
    async getFileHandle(seg: string) { const v = tree[seg]; if (v === undefined) throw domError('NotFoundError'); if (!(v instanceof File)) throw domError('TypeMismatchError'); return { kind: 'file', name: seg, getFile: async () => v }; },
    async *entries() { for (const [n, v] of Object.entries(tree)) yield [n, v instanceof File ? { kind: 'file', name: n, getFile: async () => v } : dirHandle(n, v)]; },
  };
}
const folder = (name: string, tree: Tree, permission?: PermissionState) => ({ id: name, name, handle: dirHandle(name, tree, permission), added_at: '2026-10-01T00:00:00Z' });

const runtime = { projectId: 'p1', reloadAssets: vi.fn(async () => undefined), relink: async (ids: string[]) => { db.links = db.links.filter(l => !ids.includes((l as Any).assetId)); } };
function ctxOf(rt: unknown = runtime): ToolContext { // ctxOf(null): no project open
  return { session: 's1', runtime: () => (rt ?? undefined) as Any, asAgent: <T>(fn: () => T) => fn(), markRead: vi.fn(), analysis: async () => ({ store: {} as Any, service: {} as Any }), dryRun: async () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) };
}
const h = (tool: string, input: Record<string, unknown>, ctx = ctxOf()): Promise<Any> => Promise.resolve(group.handlers[tool](input, ctx));

const fetchMock = vi.fn();
beforeEach(() => {
  db.dirs = []; db.links = []; db.library = []; secrets.keys = {}; uploads.calls = []; uploads.next = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => { throw new Error(`unexpected fetch ${url}`); });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('t18 media: listAllowedDir (results §2 listAllowedDir; error codes §11)', () => {
  const shoot = (): Tree => ({
    'a.mp4': file('a.mp4', 'video/mp4', 100), '.DS_Store': file('.DS_Store', ''), 'notes.txt': file('notes.txt', 'text/plain'),
    sub: {}, node_modules: {}, '.git': {}, 'Thumbs.db': file('Thumbs.db', ''), 'b.png': file('b.png', 'image/png', 7), 'noext': file('song.flac', ''),
  });
  it('no folder connected: allowed_dir_not_configured in error and code, with the Settings text', async () => {
    expect(await h('listAllowedDir', {})).toEqual({ success: false, error: 'allowed_dir_not_configured', code: 'allowed_dir_not_configured', message: NOT_CONFIGURED_TEXT });
  });
  it('empty path: the connected folders under directories, files [] and truncated false; fields at the top level', async () => {
    db.dirs = [folder('Footage', {}), folder('Archive', {})];
    const r = await h('listAllowedDir', { path: '' });
    expect(r).toEqual({ success: true, files: [], directories: expect.arrayContaining([{ path: 'Footage' }, { path: 'Archive' }]), truncated: false });
    expect(r).not.toHaveProperty('data');
    expect(r.directories).toHaveLength(2);
  });
  it('a folder: one level, browser order, hidden/system names skipped, default filter video/image/audio, directories never filtered', async () => {
    db.dirs = [folder('Footage', { shoot: shoot() })];
    const r = await h('listAllowedDir', { path: 'Footage/shoot' });
    expect(r.success).toBe(true);
    expect(r.files.map((f: Any) => f.name)).toEqual(['a.mp4', 'b.png', 'noext']);
    expect(r.directories).toEqual([{ path: 'Footage/shoot/sub' }]);
    expect(r.truncated).toBe(false);
    expect(r.files[0]).toEqual({ path: 'Footage/shoot/a.mp4', name: 'a.mp4', size: 100, mimeType: 'video/mp4', modifiedAt: '2026-10-20T09:14:02.000Z', kind: 'video' });
    expect(new Date(r.files[1].modifiedAt).toISOString()).toBe(r.files[1].modifiedAt); // ISO 8601
  });
  it('kind falls back to the extension; an unknown MIME type is application/octet-stream; filter "other" shows the rest', async () => {
    db.dirs = [folder('F', { 'x.mov': file('x.mov', ''), 'r.txt': file('r.txt', '') })];
    const def = await h('listAllowedDir', { path: 'F' });
    expect(def.files).toEqual([expect.objectContaining({ name: 'x.mov', kind: 'video', mimeType: 'application/octet-stream' })]);
    const other = await h('listAllowedDir', { path: 'F', filter: ['other'] });
    expect(other.files).toEqual([expect.objectContaining({ name: 'r.txt', kind: 'other' })]);
  });
  it('limit counts files and directories together and sets truncated; the default limit is 500', async () => {
    const big: Tree = {};
    for (let i = 0; i < 260; i++) { big[`d${i}`] = {}; big[`f${i}.mp4`] = file(`f${i}.mp4`, 'video/mp4'); }
    db.dirs = [folder('F', big)];
    const def = await h('listAllowedDir', { path: 'F' });
    expect(def.files.length + def.directories.length).toBe(500);
    expect(def.truncated).toBe(true);
    const three = await h('listAllowedDir', { path: 'F', limit: 3 });
    expect(three.files.length + three.directories.length).toBe(3);
    expect(three.truncated).toBe(true);
    db.dirs = [folder('G', { 'a.mp4': file('a.mp4', 'video/mp4'), s: {} })];
    // RC 11.5 Q4 (reverts C6): the limit is checked at the top of each step, so truncated means an entry was left.
    expect((await h('listAllowedDir', { path: 'G', limit: 2 })).truncated).toBe(false);
    // An entry left over counts even when it would have been skipped.
    db.dirs = [folder('H', { 'a.mp4': file('a.mp4', 'video/mp4'), s: {}, '.hidden': file('.hidden', '') })];
    const h2 = await h('listAllowedDir', { path: 'H', limit: 2 });
    expect(h2.files.length + h2.directories.length).toBe(2);
    expect(h2.truncated).toBe(true);
  });
  // RC 10.3 B1 (f8f6262), C1: a leading `/` or `\` first, then any `\`, then `.` / `..`.
  it.each([
    ['/abs/path', 'Path must be relative to the allowed directory.'],
    ['\\x', 'Path must be relative to the allowed directory.'],
    ['F\\sub', 'Use forward slashes only.'],
    ['F/../etc', 'Path cannot contain `..` or `.`.'],
    ['F/./sub', 'Path cannot contain `..` or `.`.'],
  ])('path safety: %s → path_traversal_blocked "%s"', async (path, message) => {
    db.dirs = [folder('F', { sub: {} })];
    expect(await h('listAllowedDir', { path })).toEqual({ success: false, error: 'path_traversal_blocked', code: 'path_traversal_blocked', message });
  });
  it('drive and scheme prefixes are folder names (C1): C:/x and file:/x end as folder_not_found, no granted handle is touched', async () => {
    const granted = folder('F', { x: {}, 'x.mp4': file('x.mp4', 'video/mp4') });
    const spies = (['getDirectoryHandle', 'getFileHandle', 'entries', 'queryPermission'] as const).map(m => vi.spyOn(granted.handle, m));
    db.dirs = [granted];
    for (const path of ['C:/Users', 'C:/x', 'file:/x']) {
      const folderName = path.split('/')[0];
      expect(await h('listAllowedDir', { path })).toEqual({ success: false, error: 'folder_not_found', code: 'folder_not_found', message: `No allowed folder named "${folderName}" on this device. Configured: F.` });
    }
    const r = await h('importFromAllowedDir', { paths: ['C:/x.mp4', 'file:/x.mp4'] });
    expect(r).toMatchObject({ success: true, imported: [] });
    expect(r.failed).toEqual([
      expect.objectContaining({ path: 'C:/x.mp4', error: 'folder_not_found', message: 'No allowed folder named "C:". Configured: F.' }),
      expect.objectContaining({ path: 'file:/x.mp4', error: 'folder_not_found', message: 'No allowed folder named "file:". Configured: F.' }),
    ]);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(uploads.calls).toHaveLength(0);
  });
  // D127 item 3 (lane R findings §5, l.67–76): a bare scheme with no '/' is the literal folder "scheme:" with an empty sub-path, so both tools end as folder_not_found.
  it('a bare scheme (D127): scheme: is the folder "scheme:" with no sub-path → folder_not_found in listAllowedDir and importFromAllowedDir, no granted handle is touched', async () => {
    const granted = folder('F', { x: {}, 'x.mp4': file('x.mp4', 'video/mp4') });
    const spies = (['getDirectoryHandle', 'getFileHandle', 'entries', 'queryPermission'] as const).map(m => vi.spyOn(granted.handle, m));
    db.dirs = [granted];
    expect(await h('listAllowedDir', { path: 'scheme:' })).toEqual({ success: false, error: 'folder_not_found', code: 'folder_not_found', message: 'No allowed folder named "scheme:" on this device. Configured: F.' });
    const r = await h('importFromAllowedDir', { paths: ['scheme:'] });
    expect(r).toMatchObject({ success: true, imported: [] });
    expect(r.failed).toEqual([expect.objectContaining({ path: 'scheme:', error: 'folder_not_found', message: 'No allowed folder named "scheme:". Configured: F.' })]);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
    expect(uploads.calls).toHaveLength(0);
  });
  it('folder_not_found lists the connected names; a revoked permission is allowed_dir_permission_denied', async () => {
    db.dirs = [folder('Footage', {}), folder('Locked', {}, 'prompt')];
    const nf = await h('listAllowedDir', { path: 'Nope' });
    expect(nf).toMatchObject({ success: false, error: 'folder_not_found', code: 'folder_not_found' });
    expect(nf.message).toContain('Footage');
    expect(await h('listAllowedDir', { path: 'Locked' })).toEqual({ success: false, error: 'allowed_dir_permission_denied', code: 'allowed_dir_permission_denied', message: 'Permission to read "Locked" was revoked. The user can reconnect in Settings → External Agent.' });
  });
  it('path_not_found and path_not_a_directory with their texts (RC 10.3 B1, C3: the sub-path without the folder name)', async () => {
    db.dirs = [folder('F', { 'a.mp4': file('a.mp4', 'video/mp4') })];
    expect(await h('listAllowedDir', { path: 'F/missing' })).toEqual({ success: false, error: 'path_not_found', code: 'path_not_found', message: "Directory 'missing' not found." });
    expect(await h('listAllowedDir', { path: 'F/a.mp4' })).toEqual({ success: false, error: 'path_not_a_directory', code: 'path_not_a_directory', message: "'a.mp4' is a file, not a directory." });
  });
  it('any other read failure: allowed_dir_unavailable "Could not read "<folder>": <reason>"', async () => {
    const broken = folder('F', {});
    broken.handle.entries = async function* () { throw new Error('disk gone'); };
    db.dirs = [broken];
    expect(await h('listAllowedDir', { path: 'F' })).toEqual({ success: false, error: 'allowed_dir_unavailable', code: 'allowed_dir_unavailable', message: 'Could not read "F": disk gone' });
  });
  it('answers with no project open (noProject)', async () => {
    expect(group.noProject?.has('listAllowedDir')).toBe(true);
    db.dirs = [folder('F', {})];
    expect((await h('listAllowedDir', {}, ctxOf(null))).success).toBe(true);
  });
});

describe('t18 media: importFromAllowedDir (contracts §2, §3i item 57; error codes §11)', () => {
  it('whole-call failures: no_paths, no_project, allowed_dir_not_configured (code = error)', async () => {
    expect(await h('importFromAllowedDir', { paths: [] })).toEqual({ success: false, error: 'no_paths', code: 'no_paths', message: 'No paths provided.' });
    expect(await h('importFromAllowedDir', { paths: ['F/a.mp4'] }, ctxOf(null))).toEqual({ success: false, error: 'no_project', code: 'no_project', message: 'No project is open. Open a project in the editor first.' });
    expect(await h('importFromAllowedDir', { paths: ['F/a.mp4'] })).toEqual({ success: false, error: 'allowed_dir_not_configured', code: 'allowed_dir_not_configured', message: NOT_CONFIGURED_TEXT });
  });
  it('imports answer each path as queued; per-path failures sit in failed[] with code; unsafe paths are refused', async () => {
    db.dirs = [folder('F', { 'a.mp4': file('a.mp4', 'video/mp4'), 'r.txt': file('r.txt', 'text/plain'), sub: {} })];
    runtime.reloadAssets.mockClear();
    const r = await h('importFromAllowedDir', { paths: ['F/a.mp4', '../x.mp4', 'F/missing.mp4', 'F/r.txt', 'F/sub'] });
    expect(r.success).toBe(true);
    // RC 10.3 B2 / B3 (C8): {path, status:'queued'} per imported path, no ids (Xapp's handler; its tool text promises ids).
    expect(r.imported).toEqual([{ path: 'F/a.mp4', status: 'queued' }]);
    // Review r1 F1: one reload after >=1 file uploaded, so addMedia resolves the new agent ids.
    expect(runtime.reloadAssets).toHaveBeenCalledTimes(1);
    // RC 10.3 B2 l.78 (C8): Xapp's note, verbatim (em dash).
    expect(r.note).toBe('Files queued for upload. They are NOT on the timeline yet — uploads run in the background. Poll viewProjectAssets to see when the assets appear and when their processingStatus flips to ready.');
    const byPath = Object.fromEntries(r.failed.map((f: Any) => [f.path, f]));
    expect(byPath['../x.mp4']).toMatchObject({ error: 'path_traversal_blocked', code: 'path_traversal_blocked' });
    expect(byPath['F/missing.mp4']).toMatchObject({ error: 'file_not_found', code: 'file_not_found' });
    expect(byPath['F/r.txt']).toMatchObject({ error: 'unsupported_type', code: 'unsupported_type' });
    expect(byPath['F/sub']).toMatchObject({ error: 'path_not_a_file', code: 'path_not_a_file' });
    expect(uploads.calls).toHaveLength(1);
    expect(uploads.calls[0].files.map(f => f.name)).toEqual(['a.mp4']);
  });
  it('a failure on the way to the file quotes the parent sub-path (RC 11.5 Q3)', async () => {
    db.dirs = [folder('F', { 'a.mp4': file('a.mp4', 'video/mp4') })];
    runtime.reloadAssets.mockClear();
    const r = await h('importFromAllowedDir', { paths: ['F/x/y.mp4', 'F/a.mp4/y.mp4'] });
    expect(r).toMatchObject({ success: true, imported: [] });
    expect(r.failed).toEqual([
      expect.objectContaining({ path: 'F/x/y.mp4', error: 'file_not_found', message: "Directory 'x' not found." }),
      expect.objectContaining({ path: 'F/a.mp4/y.mp4', error: 'path_traversal_blocked', message: "'a.mp4' is a file, not a directory." }),
    ]);
    expect(uploads.calls).toHaveLength(0);
    expect(runtime.reloadAssets).not.toHaveBeenCalled(); // review r1 F1: every path failed, no reload
  });
  it('review r1 F1: after an import, the agent addMedia resolves the new asset\'s agent id (no MEDIA_NOT_FOUND)', async () => {
    db.dirs = [folder('F', { 'b.png': file('b.png', 'image/png') })];
    const e = createEditor(build({ tracks: [mkTrack('V1', 'video')] }), { options: { projectId: 'p1', loadAssets: async () => ({ assets: db.library as Any, links: db.links as Any }) } });
    expect(JSON.stringify(e.call('addMedia', { trackId: 'V1', timelineStart: 0, items: [{ assetId: 'image_1' }] }))).toContain('MEDIA_NOT_FOUND'); // not indexed yet
    const r = await h('importFromAllowedDir', { paths: ['F/b.png'] }, ctxOf(e.runtime));
    expect(r.imported).toEqual([{ path: 'F/b.png', status: 'queued' }]);
    const added = e.call('addMedia', { trackId: 'V1', timelineStart: 0, items: [{ assetId: 'image_1' }] }) as Any;
    expect(JSON.stringify(added)).not.toContain('MEDIA_NOT_FOUND');
    expect(added.success).toBe(true);
  });
  // T18 r2 N1 (rulings N1, U2 plan "Tests"): an asset the Media panel uploads after install is in the store but not in the
  // runtime index; the agent addMedia reloads the index once, then resolves. The executor is loaded inside the tests.
  const n1 = async () => {
    const { Executor } = await import('../apps/web/src/agent/executor');
    const mem = { assets: [] as Any[], links: [] as Any[] };
    const loadAssets = vi.fn(async () => ({ assets: [...mem.assets], links: [...mem.links] }));
    const e = createEditor(build({ tracks: [mkTrack('V1', 'video')] }), { options: { projectId: 'p1', loadAssets } });
    const data = new Map<string, string>(), storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    const ex = new Executor({ storage, current: () => e.runtime, ui: () => ({ selection: [], playheadMs: 0 }) });
    ex.gate.markRead('s1'); // the session has read the timeline: only the asset index is under test
    let n = 0;
    const execute = (input: Record<string, unknown>) => ex.execute({ type: 'call', callId: `n1-${++n}`, executionKey: `mcp:conn:n1-${n}`, toolName: 'addMedia', input, session: 's1' }) as Promise<Any>;
    return { mem, loadAssets, execute };
  };
  it('review r2 N1: an asset uploaded after install is placed by the agent addMedia with one index reload', async () => {
    const { mem, loadAssets, execute } = await n1();
    mem.assets.push({ id: 'asset-new', name: 'new.png', type: 'image', sizeBytes: 10, mimeType: 'image/png', folderId: null, created_at: '2026-10-01T00:00:00Z', recorded_at: null, location: null, durationMs: null, processing_status: 'ready' });
    mem.links.push({ id: 'l-image_9', projectId: 'p1', assetId: 'asset-new', agent_id: 'image_9', content_type: 'image', added_at: '2026-10-02T00:00:00Z', deleted_at: null });
    loadAssets.mockClear();
    const r = await execute({ trackId: 'V1', timelineStart: 0, assetId: 'image_9' });
    expect(JSON.stringify(r)).not.toContain('MEDIA_NOT_FOUND');
    expect(r.success).toBe(true);
    expect(loadAssets).toHaveBeenCalledTimes(1);
  });
  it('review r2 N1: an id still missing after the reload keeps today\'s MEDIA_NOT_FOUND text, after one reload', async () => {
    const { loadAssets, execute } = await n1();
    loadAssets.mockClear();
    const r = await execute({ trackId: 'V1', timelineStart: 0, assetId: 'image_42' });
    expect(r).toMatchObject({ success: false, code: 'VALIDATION_FAILED' });
    expect(r.data.failures).toEqual([{ assetId: 'image_42', code: 'MEDIA_NOT_FOUND', error: "Media asset not found 'image_42' is not in this project; the user may have removed it." }]);
    expect(loadAssets).toHaveBeenCalledTimes(1);
  });
  it('review r1 F1: the runtime gone after the upload → NO_PROJECT with operationMayHaveRun true', async () => {
    db.dirs = [folder('F', { 'a.mp4': file('a.mp4', 'video/mp4') })];
    const r = await h('importFromAllowedDir', { paths: ['F/a.mp4'] }, ctxOf(null));
    expect(r.code).toBe('no_project'); // control: gone before anything starts is the plain refusal
    const ctx = { ...ctxOf(), runtime: () => (uploads.calls.length ? undefined : runtime) as Any };
    expect(await h('importFromAllowedDir', { paths: ['F/a.mp4'] }, ctx)).toEqual({ ...NO_PROJECT, operationMayHaveRun: true });
    expect(uploads.calls).toHaveLength(1);
  });
  it('nothing importable: success with imported [] and no note', async () => {
    db.dirs = [folder('F', {})];
    const r = await h('importFromAllowedDir', { paths: ['F/none.mp4'] });
    expect(r).toMatchObject({ success: true, imported: [] });
    expect(r).not.toHaveProperty('note');
  });
});

// ---- stock providers (fetch stubbed with provider-shaped answers).
const PEXELS_PHOTO = { id: 11, alt: 'Beach', width: 4000, height: 3000, photographer: 'Ann Lee', url: 'https://www.pexels.com/photo/11/', src: { original: 'https://images.pexels.com/11.jpeg', large: 'https://images.pexels.com/11-l.jpeg', medium: 'https://images.pexels.com/11-m.jpeg' } };
const UNSPLASH_PHOTO = { id: 'u22', alt_description: 'Hill', width: 5000, height: 3300, user: { name: 'Bo Kim' }, urls: { full: 'https://images.unsplash.com/u22-full', regular: 'https://images.unsplash.com/u22', small: 'https://images.unsplash.com/u22-s' }, links: { html: 'https://unsplash.com/photos/u22', download_location: 'https://api.unsplash.com/photos/u22/download' } };
const PEXELS_VIDEO = { id: 33, width: 1920, height: 1080, duration: 12, url: 'https://www.pexels.com/video/33/', image: 'https://images.pexels.com/v33.jpg', user: { name: 'Cy Dee' }, video_files: [{ file_type: 'video/mp4', width: 1920, height: 1080, link: 'https://videos.pexels.com/33.mp4' }] };
const SOUND = { id: 44, name: 'Rain', duration: 3.5, username: 'dan', license: 'Creative Commons 0', url: 'https://freesound.org/s/44/', tags: ['rain', 'storm', 'water', 'x'], previews: { 'preview-hq-mp3': 'https://cdn.freesound.org/44.mp3' } };
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body, blob: async () => new Blob([new Uint8Array(4)], { type: 'image/jpeg' }) });
function providers(photos = 1) {
  fetchMock.mockImplementation(async (url: string) => {
    if (url.startsWith('https://api.pexels.com/v1/search')) return json({ photos: Array.from({ length: photos }, (_, i) => ({ ...PEXELS_PHOTO, id: 11 + i })) });
    if (url.startsWith('https://api.unsplash.com/search/photos')) return json({ results: [UNSPLASH_PHOTO], total_pages: 1 });
    if (url.startsWith('https://api.unsplash.com/photos/')) return json({});
    if (url.startsWith('https://api.pexels.com/v1/videos/search')) return json({ videos: [PEXELS_VIDEO] });
    if (url.startsWith('https://freesound.org/apiv2/search/')) return json({ results: [SOUND] });
    if (/^https:\/\/(images|videos|cdn)\./.test(url)) return json({});
    throw new Error(`unexpected fetch ${url}`);
  });
}

describe('t18 media: searchExternalMedia (contracts §2, §3h item 51; lane R RC 8.1 D4)', () => {
  it.each([
    ['image', 'pexels', 'Pexels or Unsplash'],
    ['video', 'pexels', 'Pexels'],
    ['audio', 'freesound', 'Freesound'],
  ])('no %s key: STOCK_PROVIDER_NOT_CONFIGURED with the Settings message, never an empty list, no request', async (type, provider, names) => {
    const r = await h('searchExternalMedia', { query: 'beach', type });
    expect(r).toMatchObject({ success: false, code: 'STOCK_PROVIDER_NOT_CONFIGURED', provider });
    expect(r.error).toContain(names);
    expect(r.message).toContain('Settings → AI and services');
    expect(r).not.toHaveProperty('data');
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('images from both providers: top-level fields in Xapp\'s order, snake_case candidates, interleaved; nothing is added', async () => {
    secrets.keys = { 'stock:pexels': 'PK', 'stock:unsplash': 'UK' };
    providers(2);
    const r = await h('searchExternalMedia', { query: 'beach', type: 'image' });
    expect(Object.keys(r)).toEqual(['success', 'partial', 'message', 'count', 'candidates', 'providersCalled', 'providersSucceeded', 'providerErrors']);
    expect(r).toMatchObject({ success: true, partial: false, count: 3, providersCalled: ['pexels', 'unsplash'], providersSucceeded: ['pexels', 'unsplash'], providerErrors: [] });
    expect(r.message).toBe('Found 3 candidates across 2 available providers. Pass selected candidate_ids to addExternalToProject.');
    // One by one across providers: pexels, unsplash, pexels.
    expect(r.candidates.map((c: Any) => c.candidate_id)).toEqual(['pexels-image-11', 'unsplash-image-u22', 'pexels-image-12']);
    expect(r.candidates[0]).toEqual({ candidate_id: 'pexels-image-11', source: 'pexels', type: 'image', title: 'Beach', thumbnail_url: 'https://images.pexels.com/11-m.jpeg', width: 4000, height: 3000, duration_ms: null });
    expect(Object.keys(r.candidates[1])).toEqual(['candidate_id', 'source', 'type', 'title', 'thumbnail_url', 'width', 'height', 'duration_ms']);
    expect(r.candidates[1]).toMatchObject({ source: 'unsplash', title: 'Hill', width: 5000, height: 3300 });
    expect(r).not.toHaveProperty('data');
    expect(uploads.calls).toHaveLength(0);
    // Keys go only to their own provider.
    for (const [url, init] of fetchMock.mock.calls as [string, Any][]) {
      if (url.includes('pexels')) expect(init.headers.Authorization).toBe('PK');
      if (url.includes('unsplash')) expect(init.headers.Authorization).toBe('Client-ID UK');
    }
  });
  it('the message uses the singular for 1 (stored example "Found 3 candidates across 1 available provider.")', async () => {
    secrets.keys = { 'stock:pexels': 'PK' };
    providers(3);
    expect((await h('searchExternalMedia', { query: 'x', type: 'image' })).message).toBe('Found 3 candidates across 1 available provider. Pass selected candidate_ids to addExternalToProject.');
    providers(1);
    expect((await h('searchExternalMedia', { query: 'x', type: 'image' })).message).toBe('Found 1 candidate across 1 available provider. Pass selected candidate_ids to addExternalToProject.');
  });
  it('video (Pexels) and audio (Freesound): duration_ms carried', async () => {
    secrets.keys = { 'stock:pexels': 'PK', 'stock:freesound': 'FK' };
    providers();
    const v = (await h('searchExternalMedia', { query: 'city', type: 'video' })).candidates[0];
    expect(v).toMatchObject({ candidate_id: 'pexels-video-33', source: 'pexels', type: 'video', duration_ms: 12000, width: 1920, height: 1080 });
    const a = await h('searchExternalMedia', { query: 'rain', type: 'audio' });
    expect(a.providersCalled).toEqual(['freesound']);
    expect(a.candidates[0]).toMatchObject({ candidate_id: 'freesound-audio-44', source: 'freesound', type: 'audio', title: 'Rain', duration_ms: 3500 });
  });
  it('count defaults to 5 and is capped at 10; no paging field', async () => {
    secrets.keys = { 'stock:pexels': 'PK' };
    providers(15);
    expect((await h('searchExternalMedia', { query: 'x', type: 'image' })).count).toBe(5);
    expect((await h('searchExternalMedia', { query: 'x', type: 'image', count: 50 })).count).toBe(10);
    const r = await h('searchExternalMedia', { query: 'x', type: 'image', count: 2 });
    expect(r.candidates).toHaveLength(2);
    expect(r).not.toHaveProperty('page');
  });
  it('a repeated search gives the same candidate_id', async () => {
    secrets.keys = { 'stock:pexels': 'PK' };
    providers();
    const a = await h('searchExternalMedia', { query: 'x', type: 'image' }), b = await h('searchExternalMedia', { query: 'x', type: 'image' });
    expect(a.candidates[0].candidate_id).toBe(b.candidates[0].candidate_id);
  });
  it('one provider failing while the other answers: partial true with providerErrors', async () => {
    secrets.keys = { 'stock:pexels': 'PK', 'stock:unsplash': 'UK' };
    providers();
    const ok = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url: string, init?: unknown) => url.startsWith('https://api.unsplash.com/search') ? { ok: false, status: 503, json: async () => ({}) } : ok(url, init));
    const r = await h('searchExternalMedia', { query: 'beach', type: 'image' });
    expect(r).toMatchObject({ success: true, partial: true, count: 1, providersCalled: ['pexels', 'unsplash'], providersSucceeded: ['pexels'] });
    expect(r.providerErrors).toHaveLength(1);
    expect(r.providerErrors[0].provider).toBe('unsplash');
    expect(typeof r.providerErrors[0].error).toBe('string');
    expect(r.candidates.map((c: Any) => c.source)).toEqual(['pexels']);
  });
  it('every provider failing: STOCK_SEARCH_FAILED with partial false and the per-provider errors', async () => {
    secrets.keys = { 'stock:pexels': 'PK', 'stock:unsplash': 'UK' };
    fetchMock.mockImplementation(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    const r = await h('searchExternalMedia', { query: 'x', type: 'image' });
    expect(r).toMatchObject({ success: false, code: 'STOCK_SEARCH_FAILED', partial: false, providersCalled: ['pexels', 'unsplash'], providersSucceeded: [] });
    expect(typeof r.error).toBe('string');
    expect(r.providerErrors.map((e: Any) => e.provider)).toEqual(['pexels', 'unsplash']);
    expect(r).not.toHaveProperty('candidates');
  });
  it('answers with no project open (noProject)', () => { expect(group.noProject?.has('searchExternalMedia')).toBe(true); });
});

describe('t18 media: addExternalToProject (contracts §2, §3h item 53; lane R RC 8.1 D4 / B3)', () => {
  const search = async () => { secrets.keys = { 'stock:pexels': 'PK', 'stock:unsplash': 'UK' }; providers(); return (await h('searchExternalMedia', { query: 'beach', type: 'image' })).candidates as Any[]; };
  it('per item: an unknown id fails on its own ("candidate not found or expired"), the known one is still added', async () => {
    const [c] = await search();
    const r = await h('addExternalToProject', { items: [{ candidateId: c.candidate_id, type: 'image' }, { candidateId: 'pexels-image-999999', type: 'image' }] });
    expect(r.success).toBe(true);
    expect(r.added.map((a: Any) => a.candidateId)).toEqual([c.candidate_id]);
    expect(r.failed).toEqual([{ candidate_id: 'pexels-image-999999', error: 'candidate not found or expired', code: 'CANDIDATE_NOT_FOUND' }]);
    expect(r).not.toHaveProperty('message');
    expect(uploads.calls).toHaveLength(1);
  });
  it('nothing added: success false with the first failure\'s code, added [] and failed; no download', async () => {
    const [c] = await search(); fetchMock.mockClear();
    const r = await h('addExternalToProject', { items: [{ candidateId: c.candidate_id, type: 'video' }, { candidateId: 'nope', type: 'image' }] });
    expect(r).toEqual({ success: false, code: 'CANDIDATE_TYPE_MISMATCH', added: [], failed: [
      { candidate_id: c.candidate_id, error: 'candidate is image, not video', code: 'CANDIDATE_TYPE_MISMATCH' },
      { candidate_id: 'nope', error: 'candidate not found or expired', code: 'CANDIDATE_NOT_FOUND' },
    ] });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(uploads.calls).toHaveLength(0);
  });
  it('imports immediately; added carries agent_id for addMedia and project_asset_id; the asset source carries provider and licence attribution', async () => {
    const [p, u] = await search();
    const r = await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image' }, { candidateId: u.candidate_id, type: 'image' }] });
    expect(r).toEqual({ success: true, added: [
      { candidateId: p.candidate_id, title: 'Beach', agent_id: 'image_1', project_asset_id: 'asset-1', source: 'pexels', type: 'image', already_in_project: false },
      { candidateId: u.candidate_id, title: 'Hill', agent_id: 'image_2', project_asset_id: 'asset-2', source: 'unsplash', type: 'image', already_in_project: false },
    ], failed: [] });
    expect(Object.keys(r.added[0])).toEqual(['candidateId', 'title', 'agent_id', 'project_asset_id', 'source', 'type', 'already_in_project']);
    expect(r).not.toHaveProperty('timelineChanges'); // the dispatcher's, not media.ts's
    expect(uploads.calls.map(c => c.options.source)).toEqual([
      { kind: 'stock', provider: 'pexels', providerId: '11', attribution: 'Photo by Ann Lee on Pexels', licence: 'Pexels License', pageUrl: 'https://www.pexels.com/photo/11/', author: 'Ann Lee' },
      { kind: 'stock', provider: 'unsplash', providerId: 'u22', attribution: 'Photo by Bo Kim on Unsplash', licence: 'Unsplash License', pageUrl: 'https://unsplash.com/photos/u22', author: 'Bo Kim' },
    ]);
  });
  it('every download failing: success false with the download error\'s code in failed[]', async () => {
    const [p] = await search();
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({}), blob: async () => new Blob() }));
    const r = await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image' }] });
    expect(r).toMatchObject({ success: false, code: 'UPLOAD_FAILED', added: [] });
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0]).toMatchObject({ candidate_id: p.candidate_id, code: 'UPLOAD_FAILED' });
    expect(typeof r.failed[0].error).toBe('string');
  });
  it('no project: NO_PROJECT', async () => {
    const [p] = await search();
    // Review r1 F5: gone before anything starts stays the plain NO_PROJECT (no operationMayHaveRun).
    expect(await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image' }] }, ctxOf(null))).toEqual(NO_PROJECT);
  });
  it('T20 row 17: the runtime gone after the first stock item → its link is taken back, the plain NO_PROJECT', async () => {
    const [p, u] = await search();
    const ctx = { ...ctxOf(), runtime: () => (uploads.calls.length ? undefined : runtime) as Any };
    expect(await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image' }, { candidateId: u.candidate_id, type: 'image' }] }, ctx)).toEqual(NO_PROJECT);
    expect(uploads.calls).toHaveLength(1);
    expect(db.links).toEqual([]);
  });
});

describe('t18 media: addExternalToProject description (contracts §2 items[].description, §3h item 53)', () => {
  const search = async () => { secrets.keys = { 'stock:pexels': 'PK' }; providers(); return (await h('searchExternalMedia', { query: 'beach', type: 'image' })).candidates as Any[]; };
  const sourceOf = (assetId: string) => (db.library as Any[]).find(a => a.id === assetId)?.source;
  it('given: stored trimmed on the asset source, beside the attribution', async () => {
    const [p] = await search();
    expect((await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: '  Drone shot of a sunset beach.  ' }] })).success).toBe(true);
    expect(uploads.calls[0].options.source).toMatchObject({ kind: 'stock', provider: 'pexels', licence: 'Pexels License', description: 'Drone shot of a sunset beach.' });
  });
  it('empty or blank text is not stored', async () => {
    const [p] = await search();
    await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: '   ' }] });
    expect(uploads.calls[0].options.source).not.toHaveProperty('description');
    db.library = []; db.links = []; uploads.calls = [];
    await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: '' }] });
    expect(uploads.calls[0].options.source).not.toHaveProperty('description');
  });
  it('a re-add of the same item leaves the stored description unchanged (no new upload)', async () => {
    const [p] = await search();
    const first = await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: 'Original text.' }] });
    const again = await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: 'Different text.' }] });
    expect(again.added[0]).toMatchObject({ agent_id: first.added[0].agent_id, already_in_project: true });
    expect(uploads.calls).toHaveLength(1);
    expect(sourceOf(`asset-${uploads.next}`).description).toBe('Original text.');
  });
  it('the asset is findable by its description: a summary chunk of its own, even with no analysis', async () => {
    const [p] = await search();
    await h('addExternalToProject', { items: [{ candidateId: p.candidate_id, type: 'image', description: 'Drone shot of a sunset beach.' }] });
    const stored = (db.library as Any[]).at(-1);
    // A bag-of-words embedder stands in for the real one (no model download).
    const words = (t: string) => t.toLowerCase().match(/[a-z]+/g) ?? [];
    const vocab = ['drone', 'sunset', 'beach', 'pexels', 'jpeg', 'jpg', 'city', 'night'];
    const embed = async (texts: string[]) => texts.map(t => { const v = vocab.map(w => words(t).filter(x => x === w).length + 1e-6); const n = Math.hypot(...v); return v.map(x => x / n); });
    const index = new FootageIndex(embed);
    const input = assetInput(stored, ['p1']);
    expect(input.description).toBe('Drone shot of a sunset beach.');
    await index.add(input, null, null);
    const hit = await index.search({ query: 'sunset beach drone', projectId: 'p1', mode: 'general', options: { threshold: 'medium', limit: 10 } });
    expect(hit.results).toContainEqual(expect.objectContaining({ assetId: stored.id, embeddingType: 'summary', chunkText: 'Drone shot of a sunset beach.' }));
    const miss = await index.search({ query: 'city night', projectId: 'p1', mode: 'general', options: { threshold: 'medium', limit: 10 } });
    expect(miss.results.filter(r => r.embeddingType === 'summary')).toEqual([]);
  });
});
