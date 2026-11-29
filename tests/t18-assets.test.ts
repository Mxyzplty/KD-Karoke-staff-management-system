// SPDX-License-Identifier: AGPL-3.0-only
// T18 asset and library group (apps/web/src/agent/tools/assets.ts), test writer TB. Oracles:
// - agent tool results §2 viewProjectAssets (top-level fields count / footageCount / stockCount / attachedCount /
//   availableTemplateCount / hint / page / limit (null when not given) / total / hasMore / nextPage / sortBy / order, defaults
//   recordedAt asc; the Asset table: agentId, origin, attached, type, filename, contentType, duration "<s>s", dimensions "WxH"
//   (null for audio), capabilities {analysis, transcript, search} only when a step is not ready, stockProvider + tags for stock;
//   template media not yet in the project listed with an assetId instead of an agentId; previews ≤ 5 per video);
// - contracts §2 addAssetToProject / searchProjectAssets / searchUserLibrary and §3h items 47–49, 52 (agentIds ready for addMedia;
//   template-bundled media attached too; the bare searchUserLibrary call is an overview with folder counts and recent uploads, 10
//   by default; `folder` takes a path or a unique name, unknown names list the real paths; results carry folderPath);
// - T18 ticket: asset capabilities {analysis, transcript, search, beats} × {ready, pending, never, failed} from processing steps
//   (beats is not in the current capabilities helper: not asserted);
// - results §4 rule 2 (code-less Xapp failures for unknown asset ids: Cutframe adds a code).
// Texts the docs leave open are U3's (assets.ts MESSAGES / HINT) and are compared through those exports.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tpl = vi.hoisted(() => ({ templates: {} as Record<string, unknown> }));
vi.mock('../apps/web/src/templates/library', () => ({ findTemplate: async (_s: unknown, id: string) => tpl.templates[id] }));

import { group, HINT, MESSAGES } from '../apps/web/src/agent/tools/assets';
import type { ToolContext } from '../apps/web/src/agent/tools/types';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const NO_PROJECT = { success: false, code: 'PROJECT_UNAVAILABLE', error: 'No project is open in the connected editor tab. Open a project, then retry.' };

const asset = (id: string, type: string, extra: Record<string, unknown> = {}) => ({
  id, name: `${id}.${type === 'audio' ? 'mp3' : type === 'image' ? 'png' : 'mp4'}`, type, sizeBytes: 1000, mimeType: `${type}/x`, folderId: null,
  created_at: '2026-10-01T00:00:00Z', recorded_at: null, location: null, durationMs: type === 'image' ? null : 45000,
  ...(type === 'video' ? { media: { video: { displayWidth: 1280, displayHeight: 534 } } } : type === 'image' ? { media: { image: { width: 800, height: 600 } } } : {}),
  processing_status: 'ready', processing_steps: { analysis: 'complete', transcription: 'complete', embeddings_description: 'complete', embeddings_transcript: 'complete' }, ...extra,
});
const link = (assetId: string, agent: string, added = '2026-10-02T00:00:00Z') => ({ id: `l-${agent}`, projectId: 'p1', assetId, agent_id: agent, content_type: 'video', added_at: added, deleted_at: null });

type Lib = { assets: Any[]; folders: Any[]; links: Any[] };
let lib: Lib, rowsByTable: Record<string, Record<string, unknown>>, indexRows: { id: string }[], attached: { projectId: string; assetId: string }[];
const service = { search: vi.fn(async (_s: unknown, _req: unknown) => ({ results: [] as Any[] })) };
const runtime = { projectId: 'p1', reloadAssets: vi.fn(async () => undefined) };
const store = {
  library: async () => lib,
  row: async (table: string, id: string) => rowsByTable[table]?.[id],
  rows: async (table: string) => table === 'search_index' ? indexRows : [],
  attach: async (projectId: string, assetId: string) => {
    attached.push({ projectId, assetId });
    const n = lib.links.filter(l => l.agent_id.startsWith(lib.assets.find(a => a.id === assetId)!.type)).length + 1;
    const l = link(assetId, `${lib.assets.find(a => a.id === assetId)!.type}_${n}`, '2026-10-09T00:00:00Z');
    lib.links.push(l); return l;
  },
};
function ctxOf(rt: unknown = runtime): ToolContext {
  return { session: 's1', runtime: () => (rt ?? undefined) as Any, asAgent: (fn => fn()) as ToolContext['asAgent'], markRead: vi.fn(),
    analysis: async () => ({ store: store as Any, service: service as Any }), dryRun: async () => undefined, ui: () => ({ selection: [], playheadMs: 0 }) };
}
const h = (tool: string, input: Record<string, unknown> = {}, ctx = ctxOf()): Promise<Any> => Promise.resolve(group.handlers[tool](input, ctx));

beforeEach(() => {
  lib = {
    assets: [
      asset('vid1', 'video', { recorded_at: '2026-09-03T10:00:00Z' }),
      asset('aud1', 'audio', { recorded_at: '2026-09-01T10:00:00Z', durationMs: 40008, processing_steps: { analysis: 'complete', transcription: 'skipped', embeddings_description: 'complete', embeddings_transcript: 'skipped' } }),
      asset('stk1', 'video', { name: 'Video', durationMs: 10000, source: { kind: 'stock', provider: 'pexels', providerId: '9', attribution: 'Video by A on Pexels', licence: 'Pexels License' } }),
      asset('img1', 'image', { processing_status: 'processing', processing_steps: {} }),
      asset('libonly', 'video', { created_at: '2026-10-05T00:00:00Z' }),
      asset('tplA', 'image', { created_at: '2026-09-20T00:00:00Z' }),
      asset('broken', 'video', { processing_status: 'failed' }),
    ],
    folders: [], links: [link('vid1', 'video_1'), link('aud1', 'audio_1'), link('stk1', 'video_2'), link('img1', 'image_1')],
  };
  rowsByTable = { analyses: { vid1: { analysis: { summary: 'A city street at dusk.', segments: [] } } }, projects: { p1: { id: 'p1', template_id: 'T1' } } };
  indexRows = [{ id: 'vid1' }, { id: 'aud1' }, { id: 'stk1' }];
  attached = [];
  tpl.templates = { T1: { id: 'T1', examples: [{ name: 'Look', ref: 'asset:tplA' }, { name: 'Preset', ref: 'preset:x' }], assets: { fonts: [], audio: [], images: [{ name: 'Logo', ref: 'asset:tplA' }] } } };
  service.search.mockClear(); runtime.reloadAssets.mockClear();
});

describe('t18 assets: viewProjectAssets (results §2)', () => {
  it('top-level fields and their defaults; limit null when not given; hint is the fixed sentence', async () => {
    const r = await h('viewProjectAssets', { previews: false });
    expect(r).toMatchObject({ success: true, count: 5, footageCount: 4, stockCount: 1, attachedCount: 4, availableTemplateCount: 1, hint: HINT,
      page: 1, limit: null, total: 5, hasMore: false, nextPage: null, sortBy: 'recordedAt', order: 'asc' });
    expect(r.assets).toHaveLength(5);
  });
  it('Asset rows: agentId, origin, attached, duration "<s>s", dimensions, summary, recordedAt; stock rows carry stockProvider and tags', async () => {
    const r = await h('viewProjectAssets', { previews: false }), by = (id: string) => r.assets.find((a: Any) => a.agentId === id || a.assetId === id);
    expect(by('video_1')).toEqual({ agentId: 'video_1', origin: 'library', attached: true, type: 'video', filename: 'vid1.mp4', contentType: 'footage', duration: '45s', dimensions: '1280x534',
      uploadStatus: 'complete', processingStatus: 'ready', summary: 'A city street at dusk.', recordedAt: '2026-09-03T10:00:00Z' });
    expect(by('audio_1')).toMatchObject({ duration: '40.008s', dimensions: null });
    expect(by('video_2')).toMatchObject({ origin: 'stock', contentType: 'stock', filename: 'Video', stockProvider: 'pexels', tags: [] });
    expect(by('video_2')).not.toHaveProperty('recordedAt');
    expect(by('image_1')).toMatchObject({ dimensions: '800x600' });
  });
  it('capabilities only when a step is not ready (transcript "never" for a skipped step; pending while processing)', async () => {
    const r = await h('viewProjectAssets', { previews: false }), by = (id: string) => r.assets.find((a: Any) => a.agentId === id);
    expect(by('video_1')).not.toHaveProperty('capabilities');
    expect(by('audio_1').capabilities).toEqual({ analysis: 'ready', transcript: 'never', search: 'ready' });
    expect(by('image_1').capabilities).toEqual({ analysis: 'pending', transcript: 'pending', search: 'pending' });
    for (const a of r.assets) if (a.capabilities) for (const v of Object.values(a.capabilities)) expect(['ready', 'pending', 'never', 'failed', 'unavailable']).toContain(v);
  });
  it('template media not yet in the project: listed by assetId tpl_<id>, attached false, no agentId', async () => {
    const r = await h('viewProjectAssets', { previews: false });
    const t = r.assets.find((a: Any) => a.assetId === 'tpl_tplA');
    expect(t).toMatchObject({ assetId: 'tpl_tplA', attached: false, type: 'image' });
    expect(t).not.toHaveProperty('agentId');
    expect(r.assets.filter((a: Any) => a.assetId?.startsWith('tpl_'))).toHaveLength(1); // two refs to one asset, preset refs skipped
  });
  it('paging: page > 1 without limit is refused; limit pages with hasMore / nextPage', async () => {
    expect(await h('viewProjectAssets', { page: 2 })).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: MESSAGES.pageNeedsLimit });
    const p1 = await h('viewProjectAssets', { previews: false, limit: 2 }), p3 = await h('viewProjectAssets', { previews: false, limit: 2, page: 3 });
    expect(p1).toMatchObject({ count: 2, page: 1, limit: 2, total: 5, hasMore: true, nextPage: 2 });
    expect(p3).toMatchObject({ count: 1, page: 3, hasMore: false, nextPage: null });
  });
  it('sortBy duration desc echoes the sort; missing values sort last', async () => {
    const r = await h('viewProjectAssets', { previews: false, sortBy: 'duration', order: 'desc' });
    expect(r).toMatchObject({ sortBy: 'duration', order: 'desc' });
    expect(r.assets.map((a: Any) => a.duration)).toEqual(['45s', '40.008s', '10s', null, null]);
  });
  it('previews: stored frames as image blocks, ≤ 5 per video, none for audio; _completeSourcePreviewContent and inlineImageCount', async () => {
    const jpeg = (t: number) => ({ t, blob: new Blob([new Uint8Array([t])], { type: 'image/jpeg' }) });
    rowsByTable.thumbnails = { vid1: { frames: Array.from({ length: 8 }, (_, i) => jpeg(i)), poster: jpeg(0).blob }, aud1: { frames: [jpeg(0)], poster: jpeg(0).blob } };
    const r = await h('viewProjectAssets', {});
    const v = r.assets.find((a: Any) => a.agentId === 'video_1');
    expect(v.previews.length).toBeLessThanOrEqual(5);
    expect(v.previews.length).toBeGreaterThan(0);
    expect(r.assets.find((a: Any) => a.agentId === 'audio_1')).not.toHaveProperty('previews');
    const images = r.content.filter((b: Any) => b.type === 'image');
    expect(r._completeSourcePreviewContent).toBe(true);
    expect(r.inlineImageCount).toBe(images.length);
    expect(r.content[0].type).toBe('text');
    expect(JSON.stringify(r)).not.toContain('r2_key');
  });
  it('no project: NO_PROJECT', async () => {
    expect(await h('viewProjectAssets', {}, ctxOf(null))).toEqual(NO_PROJECT);
  });
});

describe('t18 assets: addAssetToProject (contracts §3h item 52; results §4 rule 2)', () => {
  it('a library asset: linked, agent id ready for addMedia, reloadAssets called', async () => {
    const r = await h('addAssetToProject', { assetId: 'libonly' });
    expect(r).toMatchObject({ success: true, agentIds: ['video_3'], assets: [{ assetId: 'libonly', agentId: 'video_3', type: 'video', filename: 'libonly.mp4', alreadyInProject: false }] });
    expect(r.message).toContain('addMedia');
    expect(attached).toEqual([{ projectId: 'p1', assetId: 'libonly' }]);
    expect(runtime.reloadAssets).toHaveBeenCalled();
  });
  it('template media tpl_<id> is attached too; an id that is not template media is TEMPLATE_ASSET_NOT_IN_PROJECT', async () => {
    const r = await h('addAssetToProject', { assetIds: ['tpl_tplA'] });
    expect(r).toMatchObject({ success: true, assets: [{ assetId: 'tpl_tplA', type: 'image', alreadyInProject: false }] });
    expect(r.agentIds[0]).toMatch(/^image_\d+$/);
    expect(await h('addAssetToProject', { assetId: 'tpl_libonly' })).toEqual({ success: false, code: 'TEMPLATE_ASSET_NOT_IN_PROJECT', error: MESSAGES.templateMissing('tpl_libonly') });
  });
  it('already in the project (by asset id or agent id): alreadyInProject true, no new link', async () => {
    const r = await h('addAssetToProject', { assetIds: ['vid1', 'audio_1'] });
    expect(r).toMatchObject({ success: true, agentIds: ['video_1', 'audio_1'] });
    expect(r.assets.every((a: Any) => a.alreadyInProject)).toBe(true);
    expect(attached).toEqual([]);
  });
  it('unknown or failed ids refuse the whole call before anything is linked', async () => {
    expect(await h('addAssetToProject', { assetIds: ['libonly', 'ghost'] })).toEqual({ success: false, code: 'SOURCE_ASSET_UNAVAILABLE', error: MESSAGES.notFound('ghost') });
    expect(await h('addAssetToProject', { assetId: 'broken' })).toEqual({ success: false, code: 'SOURCE_ASSET_UNAVAILABLE', error: MESSAGES.unavailable('broken') });
    expect(attached).toEqual([]);
  });
  it('no id: INVALID_TOOL_INPUT; no project: NO_PROJECT', async () => {
    expect(await h('addAssetToProject', {})).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: MESSAGES.noIds });
    expect(await h('addAssetToProject', { assetId: 'libonly' }, ctxOf(null))).toEqual(NO_PROJECT);
  });
});

describe('t18 assets: searchProjectAssets (contracts §2, §3h item 48)', () => {
  it('a query goes to the engine at medium threshold with the project id; hits carry agentId, matchType and similarity; pending lists unindexed assets', async () => {
    service.search.mockResolvedValueOnce({ results: [{ assetId: 'vid1', source: 'embedding', embeddingType: 'transcript', chunkText: 'hello there', startTime: 1, endTime: 3, similarity: 0.81234 }, { assetId: 'libonly', source: 'filename', chunkText: 'x', similarity: 0.5 }] });
    const r = await h('searchProjectAssets', { query: 'hello', previews: false });
    expect(service.search.mock.calls[0][1]).toMatchObject({ query: 'hello', projectId: 'p1', mode: 'general', options: { threshold: 'medium' } });
    expect(r).toMatchObject({ success: true, query: 'hello', count: 1, metadata: { page: 1, limit: 20, total: 1, hasMore: false, nextPage: null } });
    expect(r.results[0]).toMatchObject({ agentId: 'video_1', filename: 'vid1.mp4', matchType: 'transcript', text: 'hello there', startTime: 1, endTime: 3, similarity: 0.812 });
    expect(r.results[0]).not.toHaveProperty('assetId');
    expect(r.pending.map((p: Any) => p.agentId)).toEqual(['image_1']); // in scope, no search_index row
  });
  it('limit is capped at 50; bad dates are INVALID_TOOL_INPUT', async () => {
    expect((await h('searchProjectAssets', { previews: false, limit: 500 })).metadata.limit).toBe(50);
    expect(await h('searchProjectAssets', { dateFrom: 'yesterday' })).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: MESSAGES.badDate('dateFrom') });
  });
  it('no query: one row per project asset passing the filters; no pending', async () => {
    const r = await h('searchProjectAssets', { previews: false, assetType: 'video' });
    expect(r.results.map((x: Any) => x.agentId).sort()).toEqual(['video_1', 'video_2']);
    expect(r.pending).toEqual([]);
    expect(service.search).not.toHaveBeenCalled();
  });
  it('no project: NO_PROJECT', async () => { expect(await h('searchProjectAssets', { query: 'x' }, ctxOf(null))).toEqual(NO_PROJECT); });
});

describe('t18 assets: searchUserLibrary (contracts §3h item 49)', () => {
  beforeEach(() => {
    lib.folders = [{ id: 'f1', name: 'Trips', parentId: null }, { id: 'f2', name: 'Bali', parentId: 'f1' }, { id: 'f3', name: 'Bali', parentId: 'f4' }, { id: 'f4', name: 'Work', parentId: null }];
    lib.assets.find(a => a.id === 'libonly')!.folderId = 'f2';
    lib.assets.find(a => a.id === 'vid1')!.folderId = 'f4';
  });
  it('bare call: totals, folder tree with own counts, recent uploads (newest first, 10 by default) with assetId, agentId when linked, folderPath', async () => {
    const r = await h('searchUserLibrary', {});
    expect(r).toMatchObject({ success: true, totalAssets: 7, unfiledCount: 5 });
    expect(r.folders).toEqual([{ path: 'Trips', count: 0 }, { path: 'Trips/Bali', count: 1 }, { path: 'Work', count: 1 }, { path: 'Work/Bali', count: 0 }]);
    expect(r.recentUploads[0]).toMatchObject({ assetId: 'libonly', folderPath: 'Trips/Bali' });
    expect(r.recentUploads[0]).not.toHaveProperty('agentId');
    expect(r.recentUploads.find((u: Any) => u.assetId === 'vid1')).toMatchObject({ agentId: 'video_1', folderPath: 'Work' });
    expect((await h('searchUserLibrary', { limit: 2 })).recentUploads).toHaveLength(2);
  });
  it('folder by full path or unique name; an ambiguous name and an unknown name are refused with the real paths', async () => {
    const byPath = await h('searchUserLibrary', { folder: 'Trips/Bali', previews: false });
    expect(byPath).toMatchObject({ success: true, folder: 'Trips/Bali', subfolders: [] });
    expect(byPath.results.map((x: Any) => x.assetId)).toEqual(['libonly']);
    expect((await h('searchUserLibrary', { folder: 'Work', previews: false })).folder).toBe('Work');
    expect(await h('searchUserLibrary', { folder: 'Bali' })).toEqual({ success: false, code: 'FOLDER_AMBIGUOUS', error: MESSAGES.folderAmbiguous('Bali'), folders: ['Trips/Bali', 'Work/Bali'] });
    expect(await h('searchUserLibrary', { folder: 'Nope' })).toEqual({ success: false, code: 'FOLDER_NOT_FOUND', error: MESSAGES.folderUnknown('Nope'), folders: ['Trips', 'Trips/Bali', 'Work', 'Work/Bali'] });
    expect((await h('searchUserLibrary', { folder: 'Trips', previews: false })).subfolders).toEqual([{ path: 'Trips/Bali', count: 1 }]);
  });
  it('a query searches the library (no project id); library rows carry assetId; answers with no project open', async () => {
    expect(group.noProject?.has('searchUserLibrary')).toBe(true);
    service.search.mockResolvedValueOnce({ results: [{ assetId: 'libonly', source: 'embedding', embeddingType: 'summary', chunkText: 'beach', similarity: 0.7 }] });
    const r = await h('searchUserLibrary', { query: 'beach', previews: false }, ctxOf(null));
    expect(service.search.mock.calls[0][1]).not.toHaveProperty('projectId');
    expect(r.results[0]).toMatchObject({ assetId: 'libonly', folderPath: 'Trips/Bali', matchType: 'summary' });
    expect(r.results[0]).not.toHaveProperty('agentId');
  });
});
