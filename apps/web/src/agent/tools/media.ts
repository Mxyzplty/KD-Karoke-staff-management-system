// SPDX-License-Identifier: AGPL-3.0-only
// T18 connected-folder and stock tools: listAllowedDir, importFromAllowedDir (contracts §2, §3i item 57; results §2
// listAllowedDir), searchExternalMedia, addExternalToProject (contracts §2, §3h items 51, 53; MED-01, MED-02). Folder
// failures keep Xapp's shape (the lower-snake code in `error`) and add the same value as `code` (error codes §11).
import { fileKind, folderPermission, folders, importFromAllowedDir } from '../../media/folders';
import { parseAllowedPath } from '../../media/files';
import { addStockToProject, keepStock, leaveStock, readKeys, searchPhotos, searchSounds, searchVideos, takeBackStock } from '../../media/stock';
import type { Provider, StockItem, StockKeys, StockPage } from '../../media/stock';
import type { ProjectStore } from '../../store/database';
import { NO_PROJECT } from '../protocol';
import type { ToolResult } from '../protocol';
import type { ToolContext, ToolGroup } from './types';

type Kind = 'video' | 'image' | 'audio' | 'other';
const store = async (): Promise<ProjectStore> => (await import('../../store/database')).projectStore;
const rl = (error: string, message: string): ToolResult => ({ success: false, error, code: error, message });
const NOT_CONFIGURED = rl('allowed_dir_not_configured', 'No allowed directory is configured on this device. The user can connect one in Settings → External Agent.');

// ---- listAllowedDir (results §2: top-level files[] / directories[] / truncated, browser order, hidden and system names skipped).
const SKIPPED = new Set(['node_modules', '__pycache__', '$RECYCLE.BIN', 'Thumbs.db', 'desktop.ini']);
const skipped = (name: string) => name.startsWith('.') || SKIPPED.has(name);
const kindOf = fileKind; // MIME type, else Xapp's extension list (RC 10.3 B1)
async function listDir(input: Record<string, unknown>): Promise<ToolResult> {
  const path = typeof input.path === 'string' ? input.path : '', filter = (input.filter as Kind[] | undefined) ?? ['video', 'image', 'audio'];
  const limit = typeof input.limit === 'number' ? input.limit : 500, all = await folders(await store());
  if (!all.length) return NOT_CONFIGURED;
  const parsed = parseAllowedPath(path);
  if ('error' in parsed) return rl(parsed.error, parsed.message);
  if (!parsed.folder) return { success: true, files: [], directories: all.map(f => ({ path: f.name })), truncated: false };
  const record = all.find(f => f.name === parsed.folder);
  if (!record) return rl('folder_not_found', `No allowed folder named "${parsed.folder}" on this device. Configured: ${all.map(f => f.name).join(', ')}.`);
  if (await folderPermission(record.handle) !== 'granted') return rl('allowed_dir_permission_denied', `Permission to read "${record.name}" was revoked. The user can reconnect in Settings → External Agent.`);
  const unreadable = (e: unknown) => rl('allowed_dir_unavailable', `Could not read "${record.name}": ${(e as Error)?.message || 'unknown error'}`);
  // RC 11.5 Q3: messages quote the whole requested sub-path after the folder name, whichever segment failed.
  let dir = record.handle;
  const shown = parsed.segments.join('/');
  for (const segment of parsed.segments) {
    try { dir = await dir.getDirectoryHandle(segment); } catch (e) {
      const name = (e as DOMException).name;
      if (name === 'TypeMismatchError') return rl('path_not_a_directory', `'${shown}' is a file, not a directory.`);
      if (name === 'NotFoundError') return rl('path_not_found', `Directory '${shown}' not found.`);
      return unreadable(e);
    }
  }
  const base = [record.name, ...parsed.segments].join('/'), files: Record<string, unknown>[] = [], directories: { path: string }[] = [];
  let truncated = false;
  try {
    for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      // RC 11.5 Q4: checked before the entry is looked at, so truncated means an entry (even a skipped one) was left.
      if (files.length + directories.length >= limit) { truncated = true; break; }
      if (skipped(name)) continue;
      let file: File | undefined;
      if (handle.kind === 'file') { file = await (handle as FileSystemFileHandle).getFile(); if (!filter.includes(kindOf(file))) continue; }
      if (!file) directories.push({ path: `${base}/${name}` });
      else files.push({ path: `${base}/${name}`, name, size: file.size, mimeType: file.type || 'application/octet-stream', modifiedAt: new Date(file.lastModified).toISOString(), kind: kindOf(file) });
    }
  } catch (e) { return unreadable(e); }
  return { success: true, files, directories, truncated };
}

// ---- importFromAllowedDir (shape RP: per-path failures in failed[] of a success; imports are always footage).
/** The project's agent ids (`video_1`) for stored asset ids, after the runtime's index is reloaded so addMedia sees them. */
async function agentIds(ctx: ToolContext, db: ProjectStore, projectId: string, assetIds: string[]): Promise<string[] | undefined> {
  const links = await db.projectAssets(projectId), rt = ctx.runtime();
  if (!rt) return undefined;
  await rt.reloadAssets();
  return assetIds.map(id => links.find(l => l.assetId === id && l.deleted_at === null)?.agent_id ?? id);
}
async function importDir(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const paths = Array.isArray(input.paths) ? input.paths as string[] : [];
  if (!paths.length) return rl('no_paths', 'No paths provided.');
  const projectId = ctx.runtime()?.projectId;
  if (!projectId) return rl('no_project', 'No project is open. Open a project in the editor first.');
  const db = await store(); // opened after the store-free refusals (RC 10.3 order)
  if (!(await folders(db)).length) return NOT_CONFIGURED;
  const result = await importFromAllowedDir(db, projectId, paths);
  if (!result.success) return { ...result, code: result.error };
  // RC 10.3 B2/B3: queued paths and Xapp's note, no ids (the handler, not its tool text). The links are already in the store;
  // the runtime's index is reloaded so the ids viewProjectAssets shows resolve for the agent's addMedia (review r1 F1).
  if (result.imported.length) {
    const rt = ctx.runtime();
    if (!rt) return { ...NO_PROJECT, operationMayHaveRun: true };
    await rt.reloadAssets();
    if (!ctx.runtime()) return { ...NO_PROJECT, operationMayHaveRun: true };
  }
  const failed = result.failed.map(f => ({ ...f, code: f.error }));
  return { success: true, imported: result.imported, failed, ...(result.imported.length ? { note: 'Files queued for upload. They are NOT on the timeline yet — uploads run in the background. Poll viewProjectAssets to see when the assets appear and when their processingStatus flips to ready.' } : {}) };
}

// ---- searchExternalMedia / addExternalToProject (no paging; candidates kept in this tab until it reloads).
export type MediaType = StockItem['type'];
const NEEDS: Record<MediaType, Provider[]> = { image: ['pexels', 'unsplash'], video: ['pexels'], audio: ['freesound'] };
const NAMES: Record<Provider, string> = { pexels: 'Pexels', unsplash: 'Unsplash', freesound: 'Freesound' };
const SEARCH: Record<MediaType, (keys: StockKeys, query: string, page: number) => Promise<StockPage>> = { image: searchPhotos, video: searchVideos, audio: searchSounds };
/** Last 500 candidates by id; the id names the provider item, so a repeated search gives the same id. */
const CANDIDATES = new Map<string, StockItem>(), KEEP = 500;
const candidateId = (item: StockItem) => `${item.provider}-${item.type}-${item.provider_id}`;
export const remember = (item: StockItem) => { const id = candidateId(item); CANDIDATES.delete(id); CANDIDATES.set(id, item); if (CANDIDATES.size > KEEP) CANDIDATES.delete(CANDIDATES.keys().next().value!); return id; };
/** The candidate a search in this tab gave this id (T20 row 39: a card's stock clip). */
export const candidate = (id: string): StockItem | undefined => CANDIDATES.get(id);
/** Asks every provider with a key for `type`, each on its own (`read` gives one of its pages; `index` of `providers` is its place);
 *  no key, or no provider that answers, is the refusal. Shared with the chat's searchStockMedia. */
export async function askProviders<T>(type: MediaType, query: string, load: (read: (page: number) => Promise<StockPage>, index: number, providers: number) => Promise<T>):
  Promise<ToolResult | { called: Provider[]; succeeded: Provider[]; pages: Awaited<T>[]; providerErrors: { provider: Provider; error: string }[] }> {
  const keys = await readKeys(await store());
  if (!NEEDS[type].some(p => keys[p])) {
    const names = NEEDS[type].map(p => NAMES[p]).join(' or ');
    return { success: false, code: 'STOCK_PROVIDER_NOT_CONFIGURED', provider: NEEDS[type][0], error: `No ${names} key is set up for stock ${type}.`, message: `The user can add a free ${names} key in Settings → AI and services.` };
  }
  // RC 8.1 D4: each configured provider is called on its own, so one failing gives `partial`, not a failed search.
  const called = NEEDS[type].filter(p => keys[p]), settled = await Promise.allSettled(called.map((p, i) => load(page => SEARCH[type]({ [p]: keys[p] }, query, page), i, called.length)));
  const pages = settled.flatMap(s => s.status === 'fulfilled' ? [s.value] : []), succeeded = called.filter((_, i) => settled[i].status === 'fulfilled');
  const providerErrors = called.flatMap((provider, i) => { const s = settled[i]; return s.status === 'rejected' ? [{ provider, error: (s.reason as Error)?.message ?? String(s.reason) }] : []; });
  if (!succeeded.length) return { success: false, code: 'STOCK_SEARCH_FAILED', error: `Stock search failed: ${providerErrors.map(e => `${NAMES[e.provider]}: ${e.error}`).join('; ')}`, partial: false, providersCalled: called, providersSucceeded: [], providerErrors };
  return { called, succeeded, pages, providerErrors };
}
async function searchStock(input: Record<string, unknown>): Promise<ToolResult> {
  const query = String(input.query ?? ''), type = input.type as MediaType, count = Math.min(10, typeof input.count === 'number' ? input.count : 5);
  const found = await askProviders(type, query, async read => (await read(1)).results);
  if ('success' in found) return found;
  const { called, succeeded, pages, providerErrors } = found;
  const merged: StockItem[] = []; // one by one across providers, as the photo panel interleaves them
  for (let i = 0; i < Math.max(...pages.map(p => p.length)); i++) for (const p of pages) if (p[i]) merged.push(p[i]);
  // RC 8.1 D4: snake_case candidates in this order.
  const candidates = merged.slice(0, count).map(item => ({ candidate_id: remember(item), source: item.provider, type: item.type, title: item.name, thumbnail_url: item.thumbnail_url || null, width: item.width, height: item.height, duration_ms: item.duration_ms }));
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`; // only "3 candidates across 1 available provider" is stored (D26)
  return { success: true, partial: providerErrors.length > 0, message: `Found ${plural(candidates.length, 'candidate')} across ${plural(called.length, 'available provider')}. Pass selected candidate_ids to addExternalToProject.`,
    count: candidates.length, candidates, providersCalled: called, providersSucceeded: succeeded, providerErrors };
}
async function addStock(input: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const items = (Array.isArray(input.items) ? input.items : []) as { candidateId: string; type: MediaType; description?: string }[];
  const home = ctx.runtime(), projectId = home?.projectId;
  if (!home || !projectId) return NO_PROJECT;
  // RC 8.1 D4 / B3: per-item results; `failed` uses snake_case candidate_id as stored (Xapp code-less; we add `code`).
  const db = await store(), done: { candidateId: string; item: StockItem; assetId: string; alreadyInProject: boolean }[] = [], failed: { candidate_id: string; error: string; code: string }[] = [];
  // T20 row 17: a call that a Stop or a closed project leaves behind takes its links back, last first, but not one that another running
  // call has asked for too: the last of them that is stopped does that (media/stock.ts, `askers`). The library copies stay.
  // A link that is still there (the unlink failed, or the timeline uses the asset by now) means that the call may have run. That is
  // read under the item's lock too: a later call that waits for the item makes the link again, and that one is its own.
  const call = {};
  const gone = async (): Promise<ToolResult> => {
    let left = false;
    for (const d of [...done].reverse()) await takeBackStock(projectId, d.item, call, async () => {
      await home.relink([d.assetId], false);
      if ((await db.projectAssets(projectId)).some(l => l.assetId === d.assetId)) left = true;
    });
    return left ? { ...NO_PROJECT, operationMayHaveRun: true } : NO_PROJECT;
  };
  // A throw ends the call: it no longer counts for any of its items, so another call that asked for one can still take it back.
  const orLeave = <T>(step: Promise<T>): Promise<T> => step.catch(e => { for (const d of done) leaveStock(projectId, d.item, call); throw e; });
  for (const it of items) {
    const item = CANDIDATES.get(it.candidateId);
    if (!item) { failed.push({ candidate_id: it.candidateId, error: 'candidate not found or expired', code: 'CANDIDATE_NOT_FOUND' }); continue; }
    if (item.type !== it.type) { failed.push({ candidate_id: it.candidateId, error: `candidate is ${item.type}, not ${it.type}`, code: 'CANDIDATE_TYPE_MISMATCH' }); continue; }
    try { const r = await addStockToProject(db, projectId, item, {}, it.description, call); done.push({ candidateId: it.candidateId, item, assetId: r.asset.id, alreadyInProject: r.alreadyInProject }); }
    catch (e) { const err = e as { code?: string; message?: string }; failed.push({ candidate_id: it.candidateId, error: err.message || 'The stock download failed.', code: err.code || 'UPLOAD_FAILED' }); }
    if (!ctx.runtime()) return orLeave(gone());
  }
  const ids = await orLeave(agentIds(ctx, db, projectId, done.map(d => d.assetId)));
  if (!ids) return orLeave(gone());
  for (const d of done) keepStock(projectId, d.item);
  const added = done.map((d, i) => ({ candidateId: d.candidateId, title: d.item.name, agent_id: ids[i], project_asset_id: d.assetId, source: d.item.provider, type: d.item.type, already_in_project: d.alreadyInProject }));
  if (!added.length && failed.length) return { success: false, code: failed[0].code, added, failed };
  return { success: true, added, failed };
}

export const group: ToolGroup = {
  handlers: { listAllowedDir: listDir, importFromAllowedDir: importDir, searchExternalMedia: searchStock, addExternalToProject: addStock },
  noProject: new Set(['listAllowedDir', 'importFromAllowedDir', 'searchExternalMedia']),
};
