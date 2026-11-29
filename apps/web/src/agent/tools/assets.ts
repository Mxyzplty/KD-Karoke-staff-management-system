// SPDX-License-Identifier: AGPL-3.0-only
// T18 asset and library tools, run in the tab (Xapp runs them on its server): viewProjectAssets (results §2; contracts §3h
// item 47), searchProjectAssets / searchUserLibrary (contracts §2, §3h items 48–49; T19's engine, the agent shape is ours:
// T19 notes Q6), addAssetToProject (contracts §3h item 52). Agent ids are the project links' `agent_id` (store/database
// attach, `<type>_<n>`); template media not yet linked is `tpl_<library asset id>` (T22 notes, requests to T18).
// Cutframe readings where the docs are silent are marked "reading".
import { capabilities, templateAssetIds } from '../../analysis/details';
import type { AnalysisRow, IndexRow } from '../../analysis/service';
import type { ProjectStore } from '../../store/database';
import type { Asset, AssetLink, Folder, LibrarySnapshot } from '../../store/model';
import type { ThumbnailRow } from '../../media/prepare';
import { NO_PROJECT } from '../protocol';
import type { ToolResult } from '../protocol';
import type { AnalysisDeps, ToolContext, ToolGroup } from './types';

type Row = Record<string, unknown>;
type Block = { type: 'text'; text: string } | { type: 'image'; mimeType: string; base64: string };
type Store = AnalysisDeps['store'];
const TPL = 'tpl_';
/** Reading: at most 5 previews per video (results §2 l.1431) and, so a large project stays one answer, 25 images per call
 *  (later ones `omitted_batch_budget`, viewItemDetails' status). */
const PER_VIDEO = 5, IMAGE_BUDGET = 25;
export const HINT = 'Use agentId with the timeline tools (addMedia and others). Template media listed with an assetId is not in the project yet: add it with addAssetToProject first. Reference videos are not listed here: read them with viewReferenceVideo, as style to describe, not footage to copy.';
export const MESSAGES = {
  noIds: 'Provide assetId or assetIds',
  pageNeedsLimit: 'page requires limit',
  badDate: (k: string) => `${k} must be an ISO date (YYYY-MM-DD)`,
  notFound: (x: string) => `Asset '${x}' was not found in your library.`,
  unavailable: (x: string) => `The exact source for '${x}' is unavailable in this project.`,
  templateMissing: (x: string) => `'${x}' is not media of this project's template. Call viewProjectAssets for the template media you can add.`,
  folderUnknown: (x: string) => `No folder named '${x}' in your library.`,
  folderAmbiguous: (x: string) => `More than one folder is named '${x}'; give its full path.`,
};

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const fail = (code: string, error: string, extra: Row = {}): ToolResult => ({ success: false, code, error, ...extra });
const invalid = (error: string) => fail('INVALID_TOOL_INPUT', error);
const text = (v: unknown) => typeof v === 'string' && v.trim() ? v.trim() : undefined;
const int = (v: unknown, fallback: number) => typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : fallback;
const thrown = (e: unknown): ToolResult => {
  const err = e as { code?: unknown; message?: unknown };
  return fail(typeof err?.code === 'string' && err.code ? err.code : 'PROJECT_UNAVAILABLE', typeof err?.message === 'string' && err.message ? err.message : 'Unable to read the media library.');
};
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---- Shared asset fields (results §2 viewProjectAssets, Asset table).
const duration = (a: Asset) => a.durationMs === null ? null : `${r3(a.durationMs / 1000)}s`;
function dimensions(a: Asset): string | null {
  const v = a.media?.video, i = a.media?.image;
  return a.type === 'audio' ? null : v ? `${v.displayWidth}x${v.displayHeight}` : i ? `${i.width}x${i.height}` : null;
}
const stock = (a: Asset) => a.source?.kind === 'stock';
const uploadStatus = (a: Asset) => a.processing_status === 'uploading' ? 'uploading' : 'complete';
async function summary(store: Store, a: Asset): Promise<string | undefined> {
  return (await store.row<AnalysisRow>('analyses', a.id).catch(() => undefined))?.analysis.summary || undefined;
}
async function fields(store: Store, a: Asset): Promise<Row> {
  const s = await summary(store, a);
  return { type: a.type, filename: a.name, contentType: stock(a) ? 'stock' : 'footage', duration: duration(a), dimensions: dimensions(a),
    uploadStatus: uploadStatus(a), processingStatus: a.processing_status ?? 'ready', ...(s ? { summary: s } : {}),
    ...(stock(a) ? { stockProvider: a.source?.provider ?? null, tags: [] } : { recordedAt: a.recorded_at }), ...capabilities(a) };
}

// ---- Previews: the stored source-preview frames (media/prepare thumbnails row), never the composed timeline.
/** Up to `n` frame times: analysis segment midpoints spread over the clip (selection "analysis"), else the stored frames
 *  evenly (selection "fallback"); a still is one frame at 0 s ("image"). */
function previewTimes(a: Asset, analysis: AnalysisRow | undefined, n: number): { t: number; selection: string }[] {
  if (a.type === 'image') return [{ t: 0, selection: 'image' }];
  const seg = analysis?.analysis.segments ?? [];
  if (seg.length) return pick(seg, n).map(s => ({ t: (s.start + s.end) / 2, selection: 'analysis' }));
  return [];
}
const pick = <T>(list: T[], n: number): T[] => list.length <= n ? list : Array.from({ length: n }, (_, i) => list[Math.floor((i + 0.5) * list.length / n)]);
type Budget = { left: number; blocks: Block[] };
/** The previews of one asset at the wanted times (nearest stored frame); images go to `budget.blocks` after a label block. */
async function previews(store: Store, a: Asset, label: Row, wanted: { t: number; selection: string }[] | null, budget: Budget): Promise<Row[]> {
  if (a.type === 'audio') return [];
  const thumbs = await store.row<ThumbnailRow>('thumbnails', a.id).catch(() => undefined);
  const frames = thumbs?.frames.length ? thumbs.frames : thumbs ? [{ t: 0, blob: thumbs.poster }] : [];
  const times = wanted ?? previewTimes(a, await store.row<AnalysisRow>('analyses', a.id).catch(() => undefined), PER_VIDEO);
  const chosen = times.length ? times : pick(frames, PER_VIDEO).map(f => ({ t: f.t, selection: 'fallback' }));
  const out: Row[] = [];
  for (const { t, selection } of chosen) {
    const frame = frames.reduce<typeof frames[number] | undefined>((best, f) => !best || Math.abs(f.t - t) < Math.abs(best.t - t) ? f : best, undefined);
    if (!frame) { out.push({ status: 'unavailable', timestamp_s: r3(t), selection, previewCode: 'PREVIEW_UNAVAILABLE' }); continue; }
    if (budget.left <= 0) { out.push({ status: 'omitted_batch_budget', timestamp_s: r3(frame.t), selection }); continue; }
    budget.left--;
    const entry = { status: 'ready', timestamp_s: r3(frame.t), selection, frameSelection: 'nearest_stored' };
    budget.blocks.push({ type: 'text', text: JSON.stringify({ ...label, ...entry }) }, { type: 'image', mimeType: frame.blob.type || 'image/jpeg', base64: await base64(frame.blob) });
    out.push(entry);
  }
  return out;
}
/** The result with its JSON first and the preview images after it (mcp.ts keeps a result's own `content[]`). */
const withImages = (result: ToolResult, budget: Budget): ToolResult => {
  const images = budget.blocks.filter(b => b.type === 'image').length;
  if (!images) return result;
  const full = { ...result, _completeSourcePreviewContent: true, inlineImageCount: images };
  const content: Block[] = [{ type: 'text', text: JSON.stringify(full) }, ...budget.blocks];
  return { ...full, content };
};

// ---- Paging and filters.
type Paging = { page: number; limit: number | null };
function paging(input: Row, fallback: number | null): Paging | ToolResult {
  const page = int(input.page, 1), limit = input.limit === undefined ? fallback : int(input.limit, fallback ?? 1);
  return page > 1 && limit === null ? invalid(MESSAGES.pageNeedsLimit) : { page, limit };
}
const isPaging = (p: Paging | ToolResult): p is Paging => !('success' in p);
function slice<T>(list: T[], { page, limit }: Paging) {
  const rows = limit === null ? list : list.slice((page - 1) * limit, page * limit), more = limit !== null && page * limit < list.length;
  return { rows, meta: { page, limit, total: list.length, hasMore: more, nextPage: more ? page + 1 : null } };
}
type Filters = { assetType?: string; from: number; to: number; dated: boolean; location?: string };
/** dateFrom / dateTo inclusive by local calendar day, location a case-insensitive part of the stored place name: the
 *  library browser's rules (store/model queryAssets). Reading: no geocoding, so "near" is a name match. */
function filters(input: Row): Filters | ToolResult {
  const day = (k: 'dateFrom' | 'dateTo') => {
    const v = text(input[k]);
    if (v === undefined) return undefined;
    const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00` : v);
    return Number.isNaN(ms) ? NaN : k === 'dateTo' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? ms + 86400000 - 1 : ms;
  };
  const from = day('dateFrom'), to = day('dateTo');
  if (Number.isNaN(from)) return invalid(MESSAGES.badDate('dateFrom'));
  if (Number.isNaN(to)) return invalid(MESSAGES.badDate('dateTo'));
  return { assetType: text(input.assetType), from: from ?? -Infinity, to: to ?? Infinity, dated: from !== undefined || to !== undefined, location: text(input.location)?.toLowerCase() };
}
const isFilters = (f: Filters | ToolResult): f is Filters => !('success' in f);
const passes = (a: Asset, f: Filters) => (!f.assetType || a.type === f.assetType) &&
  (!f.dated || (a.recorded_at !== null && Date.parse(a.recorded_at) >= f.from && Date.parse(a.recorded_at) <= f.to)) &&
  (!f.location || !!a.location?.toLowerCase().includes(f.location));

// ---- Folders (searchUserLibrary).
function folderPaths(folders: Folder[]): Map<string, string> {
  const byId = new Map(folders.map(f => [f.id, f])), paths = new Map<string, string>();
  const path = (f: Folder, seen = new Set<string>()): string => {
    if (paths.has(f.id)) return paths.get(f.id)!;
    const parent = f.parentId ? byId.get(f.parentId) : undefined;
    const p = parent && !seen.has(parent.id) ? `${path(parent, seen.add(f.id))}/${f.name}` : f.name;
    paths.set(f.id, p); return p;
  };
  for (const f of folders) path(f);
  return paths;
}
/** A full path (`A/B`) or a unique folder name; otherwise the refusal with the real paths. */
function findFolder(folders: Folder[], paths: Map<string, string>, name: string): Folder | ToolResult {
  const all = [...paths.values()].sort();
  const exact = folders.filter(f => paths.get(f.id) === name);
  if (exact.length === 1) return exact[0];
  const named = folders.filter(f => f.name === name);
  if (named.length === 1) return named[0];
  return named.length ? fail('FOLDER_AMBIGUOUS', MESSAGES.folderAmbiguous(name), { folders: named.map(f => paths.get(f.id)!).sort() }) : fail('FOLDER_NOT_FOUND', MESSAGES.folderUnknown(name), { folders: all });
}
const subtree = (folders: Folder[], root: string) => {
  const ids = new Set([root]);
  for (let n = -1; n !== ids.size;) { n = ids.size; for (const f of folders) if (f.parentId && ids.has(f.parentId)) ids.add(f.id); }
  return ids;
};

// ---- viewProjectAssets
type Listed = { asset: Asset; link?: AssetLink; template?: true };
const live = (lib: LibrarySnapshot, projectId: string) => lib.links.filter(l => l.projectId === projectId && l.deleted_at === null).sort((a, b) => a.added_at.localeCompare(b.added_at));
/** The bound template's library media not linked to the project yet (`asset:` refs; catalogue sounds and elements are
 *  added with addMedia by their own ids). */
async function templateMedia(store: Store, projectId: string, lib: LibrarySnapshot, linked: Set<string>): Promise<Asset[]> {
  const byId = new Map(lib.assets.map(a => [a.id, a]));
  return [...await templateAssetIds(store, projectId)].filter(id => !linked.has(id) && byId.has(id)).map(id => byId.get(id)!);
}
async function viewProjectAssets(input: Row, ctx: ToolContext): Promise<ToolResult> {
  const runtime = ctx.runtime(), projectId = runtime?.projectId;
  if (!runtime || !projectId) return NO_PROJECT;
  const page = paging(input, null);
  if (!isPaging(page)) return page;
  const sortBy = input.sortBy === 'duration' ? 'duration' : 'recordedAt', order = input.order === 'desc' ? 'desc' : 'asc';
  try {
    const { store } = await ctx.analysis(), lib = await store.library(), byId = new Map(lib.assets.map(a => [a.id, a]));
    const links = live(lib, projectId), listed: Listed[] = links.flatMap(link => byId.has(link.assetId) ? [{ asset: byId.get(link.assetId)!, link }] : []);
    for (const asset of await templateMedia(store, projectId, lib, new Set(links.map(l => l.assetId)))) listed.push({ asset, template: true });
    // Missing values sort last in both directions (contracts viewProjectAssets); ties keep the project's order.
    const key = (l: Listed) => sortBy === 'duration' ? l.asset.durationMs : l.asset.recorded_at ? Date.parse(l.asset.recorded_at) : null;
    const sorted = listed.map((l, i) => ({ l, i, k: key(l) })).sort((a, b) => a.k === null || b.k === null ? (a.k === null ? 1 : 0) - (b.k === null ? 1 : 0) || a.i - b.i : (a.k - b.k) * (order === 'desc' ? -1 : 1) || a.i - b.i).map(x => x.l);
    const { rows, meta } = slice(sorted, page), budget: Budget = { left: IMAGE_BUDGET, blocks: [] };
    const assets: Row[] = [];
    for (const { asset, link, template } of rows) {
      const id = link ? { agentId: link.agent_id } : { assetId: `${TPL}${asset.id}` };
      const row: Row = { ...id, origin: template ? 'template' : stock(asset) ? 'stock' : 'library', attached: !template, ...await fields(store, asset) };
      if (input.previews !== false) { const p = await previews(store, asset, id, null, budget); if (p.length) row.previews = p; }
      assets.push(row);
    }
    if (ctx.runtime() !== runtime) return NO_PROJECT;
    return withImages({ success: true, assets, count: assets.length, footageCount: assets.filter(a => a.contentType === 'footage').length, stockCount: assets.filter(a => a.contentType === 'stock').length,
      attachedCount: listed.filter(l => !l.template).length, availableTemplateCount: listed.filter(l => l.template).length, hint: HINT, ...meta, sortBy, order }, budget);
  } catch (e) { return thrown(e); }
}

// ---- searchProjectAssets / searchUserLibrary
type Scope = { assets: Asset[]; agentId: (assetId: string) => string | undefined; folder?: (a: Asset) => string | undefined; projectId?: string };
/** One search over the scope: with a query, T19's engine (medium threshold, no threshold input: contracts §3h item 48) gives
 *  one hit per matching row; without one, every asset that passes the filters. `pending`: assets in scope not indexed. */
async function search(input: Row, ctx: ToolContext, scope: Scope, library: boolean): Promise<ToolResult> {
  const f = filters(input), page = paging(input, 20);
  if (!isFilters(f)) return f;
  if (!isPaging(page)) return page;
  const limited: Paging = { page: page.page, limit: Math.min(page.limit ?? 20, 50) }, query = text(input.query);
  const { store, service } = await ctx.analysis(), inScope = scope.assets.filter(a => passes(a, f)), byId = new Map(inScope.map(a => [a.id, a]));
  const ids = (a: Asset): Row => ({ ...(library ? { assetId: a.id } : {}), ...(scope.agentId(a.id) ? { agentId: scope.agentId(a.id) } : {}), ...(scope.folder?.(a) ? { folderPath: scope.folder(a) } : {}) });
  const indexed = new Set((await store.rows<IndexRow>('search_index')).map(r => r.id));
  const pending = query ? inScope.filter(a => !indexed.has(a.id)).map(a => ({ ...ids(a), filename: a.name, type: a.type, processingStatus: a.processing_status ?? 'ready', ...capabilities(a) })) : [];
  const budget: Budget = { left: IMAGE_BUDGET, blocks: [] }, wantPreviews = input.previews !== false;
  let results: Row[], meta: Row;
  if (query) {
    const response = await service.search(store as ProjectStore, { query, ...(scope.projectId ? { projectId: scope.projectId } : {}), mode: 'general', options: { threshold: 'medium', limit: 10000, ...(f.assetType ? { assetType: f.assetType as Asset['type'] } : {}) } });
    const hits = response.results.filter(r => byId.has(r.assetId)), cut = slice(hits, limited);
    results = [];
    for (const hit of cut.rows) {
      const a = byId.get(hit.assetId)!, label = ids(a);
      const row: Row = { ...label, filename: a.name, type: a.type, duration: duration(a), recordedAt: a.recorded_at, ...(a.location ? { location: a.location } : {}),
        matchType: hit.source === 'filename' ? 'filename' : hit.embeddingType, text: hit.chunkText, ...(hit.startTime !== undefined ? { startTime: r3(hit.startTime), endTime: r3(hit.endTime!) } : {}), similarity: r3(hit.similarity) };
      if (wantPreviews) { const at = hit.startTime !== undefined ? (hit.startTime + hit.endTime!) / 2 : a.type === 'image' ? 0 : undefined;
        const p = await previews(store, a, label, at === undefined ? null : [{ t: at, selection: 'match' }], budget); if (p.length) row.previews = p.slice(0, 1); }
      results.push(row);
    }
    meta = cut.meta;
  } else {
    const sorted = [...inScope].sort((a, b) => b.created_at.localeCompare(a.created_at)), cut = slice(sorted, limited);
    results = [];
    for (const a of cut.rows) {
      const label = ids(a), row: Row = { ...label, ...await fields(store, a), ...(a.location ? { location: a.location } : {}) };
      if (wantPreviews) { const p = await previews(store, a, label, null, budget); if (p.length) row.previews = p.slice(0, 1); }
      results.push(row);
    }
    meta = cut.meta;
  }
  return withImages({ success: true, ...(query ? { query } : {}), results, count: results.length, pending, metadata: meta, ...(input.showResults === true ? { showResults: true } : {}) }, budget);
}
async function searchProjectAssets(input: Row, ctx: ToolContext): Promise<ToolResult> {
  const runtime = ctx.runtime(), projectId = runtime?.projectId;
  if (!runtime || !projectId) return NO_PROJECT;
  try {
    const { store } = await ctx.analysis(), lib = await store.library(), links = live(lib, projectId), agent = new Map(links.map(l => [l.assetId, l.agent_id]));
    const result = await search(input, ctx, { assets: lib.assets.filter(a => agent.has(a.id)), agentId: id => agent.get(id), projectId }, false);
    return ctx.runtime() === runtime ? result : NO_PROJECT;
  } catch (e) { return thrown(e); }
}
const bare = (input: Row) => ['query', 'assetType', 'dateFrom', 'dateTo', 'location', 'page', 'folder'].every(k => input[k] === undefined || input[k] === '');
async function searchUserLibrary(input: Row, ctx: ToolContext): Promise<ToolResult> {
  try {
    const { store } = await ctx.analysis(), lib = await store.library(), paths = folderPaths(lib.folders);
    const projectId = ctx.runtime()?.projectId, agent = new Map(projectId ? live(lib, projectId).map(l => [l.assetId, l.agent_id]) : []);
    const folderOf = (a: Asset) => a.folderId ? paths.get(a.folderId) : undefined;
    const count = (id: string | null) => lib.assets.filter(a => a.folderId === id).length;
    if (bare(input)) {
      // Bare call: the folder tree (paths with their own asset counts) and the latest uploads (contracts §3h item 49).
      const recent = [...lib.assets].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, Math.min(int(input.limit, 10), 50));
      const rows: Row[] = [];
      for (const a of recent) rows.push({ assetId: a.id, ...(agent.has(a.id) ? { agentId: agent.get(a.id) } : {}), ...(folderOf(a) ? { folderPath: folderOf(a) } : {}), ...await fields(store, a), uploadedAt: a.created_at });
      return { success: true, totalAssets: lib.assets.length, unfiledCount: count(null), folders: lib.folders.map(f => ({ path: paths.get(f.id)!, count: count(f.id) })).sort((a, b) => a.path.localeCompare(b.path)), recentUploads: rows };
    }
    const name = text(input.folder);
    let assets = lib.assets, folder: Row = {};
    if (name) {
      const found = findFolder(lib.folders, paths, name);
      if ('success' in found) return found;
      const tree = subtree(lib.folders, found.id);
      // With no query, the folder's own assets and its subfolders; a query searches the whole subtree.
      assets = text(input.query) ? lib.assets.filter(a => a.folderId && tree.has(a.folderId)) : lib.assets.filter(a => a.folderId === found.id);
      folder = { folder: paths.get(found.id), ...(text(input.query) ? {} : { subfolders: lib.folders.filter(f => f.parentId === found.id).map(f => ({ path: paths.get(f.id)!, count: count(f.id) })).sort((a, b) => a.path.localeCompare(b.path)) }) };
    }
    const result = await search(input, ctx, { assets, agentId: id => agent.get(id), folder: folderOf }, true);
    return result.success ? { ...folder, ...result } : result;
  } catch (e) { return thrown(e); }
}

// ---- addAssetToProject
async function addAssetToProject(input: Row, ctx: ToolContext): Promise<ToolResult> {
  const runtime = ctx.runtime(), projectId = runtime?.projectId;
  if (!runtime || !projectId) return NO_PROJECT;
  const ids = Array.isArray(input.assetIds) ? input.assetIds.map(String) : text(input.assetId) ? [text(input.assetId)!] : [];
  if (!ids.length) return invalid(MESSAGES.noIds);
  try {
    const { store } = await ctx.analysis(), lib = await store.library(), byId = new Map(lib.assets.map(a => [a.id, a])), links = live(lib, projectId);
    const linked = new Map(links.map(l => [l.assetId, l])), byAgent = new Map(links.map(l => [l.agent_id, l]));
    const offered = new Set((await templateMedia(store, projectId, lib, new Set())).map(a => a.id));
    // Every id is checked before anything is linked: a refused call links nothing (reading: Xapp's batch rule is not stored).
    const targets: { id: string; asset: Asset }[] = [];
    for (const id of [...new Set(ids)]) {
      const own = byAgent.get(id), stored = id.startsWith(TPL) ? id.slice(TPL.length) : own?.assetId ?? id;
      if (id.startsWith(TPL) && !offered.has(stored)) return fail('TEMPLATE_ASSET_NOT_IN_PROJECT', MESSAGES.templateMissing(id));
      const asset = byId.get(stored);
      if (!asset) return fail('SOURCE_ASSET_UNAVAILABLE', MESSAGES.notFound(id));
      if (asset.processing_status === 'failed' || asset.last_error_code === 'OBJECT_MISSING') return fail('SOURCE_ASSET_UNAVAILABLE', MESSAGES.unavailable(id));
      targets.push({ id, asset });
    }
    const assets: Row[] = [];
    for (const { id, asset } of targets) {
      const before = linked.get(asset.id), link = before ?? await store.attach(projectId, asset.id);
      assets.push({ assetId: id, agentId: link.agent_id, type: asset.type, filename: asset.name, alreadyInProject: !!before });
    }
    if (ctx.runtime() === runtime) await runtime.reloadAssets(); // the new agent ids resolve for addMedia at once
    const added = assets.filter(a => !a.alreadyInProject).length;
    return { success: true, agentIds: assets.map(a => a.agentId), assets, message: `${added ? `Added ${added} ${added === 1 ? 'asset' : 'assets'} to the project` : 'Already in the project'}. Place them on the timeline with addMedia.` };
  } catch (e) { return { ...thrown(e), operationMayHaveRun: true }; }
}

export const group: ToolGroup = {
  handlers: { viewProjectAssets, searchProjectAssets, searchUserLibrary, addAssetToProject },
  noProject: new Set(['searchUserLibrary']),
};
