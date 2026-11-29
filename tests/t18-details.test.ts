// SPDX-License-Identifier: AGPL-3.0-only
// T18 (U7): viewItemDetails include=general (the default), analysis (the §4 entry block, paging, previews, image budget),
// masks and effects (agent tool results §2 viewItemDetails l.1296–1398; T06 notes Q9; T19 notes P7), the read callbacks of
// T18a R3, and the soft BEATS_TEMPLATE_AUDIO (error codes l.48, l.282). Expected values are written from the spec; the masks /
// effects blocks are the shared per-item blocks (masksBlock, effectsBlock). Hints are Cutframe wording: compared to HINTS.
// The transcript, keyframes, beats and resolve rows stay in tests/t19-c4-details.test.ts. Synthetic data only.
import { describe, expect, it, vi } from 'vitest';
import { BEATS, ENTRY_LIMIT, HINTS, IMAGE_BUDGET, MESSAGES, viewItemDetails } from '../apps/web/src/analysis/details';
import type { DetailsContext } from '../apps/web/src/analysis/details';
import type { RhythmRow } from '../apps/web/src/analysis/service';
import type { Rhythm, VisualAnalysis } from '../apps/web/src/analysis/types';
import { masksBlock } from '../apps/web/src/masks/tools';
import { effectsBlock } from '../apps/web/src/timeline/effects';
import { createEditor } from '../apps/web/src/timeline/harness';
import type { Asset, ProjectDocument } from '../apps/web/src/store/model';
import { build, fixture, itemOf, mkItem, mkTrack, video } from './t03-fixtures';

// The project's bound template (BEATS_TEMPLATE_AUDIO: template-origin media, error codes l.282); pattern from tests/t18-assets.test.ts.
const tpl = vi.hoisted(() => ({ templates: {} as Record<string, unknown> }));
vi.mock('../apps/web/src/templates/library', () => ({ findTemplate: async (_s: unknown, id: string) => tpl.templates[id] }));
tpl.templates = { T1: { id: 'T1', examples: [], assets: { fonts: [], audio: [{ name: 'Theme', ref: 'asset:asset-tpl' }], images: [] } } };

type Rec = Record<string, any>;
const DONE = { analysis: 'complete', transcription: 'complete', embeddings_description: 'complete', embeddings_transcript: 'complete' };
const asset = (id: string, type: 'video' | 'audio' | 'image', durationMs: number | null, extra: Rec = {}) =>
  ({ id, name: `${id}.mp4`, type, durationMs, recorded_at: null, processing_status: 'ready', processing_steps: { ...DONE }, last_error_code: null, ...extra }) as unknown as Asset;
const seg = (start: number, end: number, description = `seg ${start}`) => ({ start, end, description });
const analysisOf = (segments: { start: number; end: number; description: string }[], summary = 'A market walk.'): VisualAnalysis =>
  ({ width: 1280, height: 534, aspectRatio: 1280 / 534, tags: [], summary, segments });
const RHYTHM: Rhythm = { bpm: 120, averageBpm: 120, beats: [[0.5, 0.9], [1, 0.4], [1.5, 0.9]], downbeats: [[0.5, 0.9]], silences: [] };
const rhythmRow = (a: Asset, rhythm: Rhythm | null): RhythmRow => ({ id: a.id, analysis: rhythm ? { stored: rhythm, tab: { bpm: rhythm.bpm, beats: rhythm.beats, onsets: [], silences: [], firstBeat: 0.5, tempoType: 'constant' } } : null, created_at: '' });

/** Template-origin audio (an `asset:` ref of the bound template T1) and a catalogue sound reached without a template. */
const TEMPLATE = asset('asset-tpl', 'audio', 4000), SOUND = asset('asset-snd', 'audio', 4000, { source: { kind: 'stock', provider: 'cutframe' } });
// [stored asset, agent id]
const ASSETS = (): [Asset, string][] => [
  [asset('asset-vid1', 'video', 45000), 'video_1'], [asset('asset-vid2', 'video', 30000), 'video_2'], [asset('asset-vid3', 'video', 30000), 'video_3'],
  [asset('asset-aud1', 'audio', 8000), 'audio_1'], [asset('asset-aud2', 'audio', 8000), 'audio_2'], [asset('asset-img1', 'image', null), 'image_1'], [TEMPLATE, 'audio_3'], [SOUND, 'audio_4'],
];
const ROWS = (): Record<string, Record<string, unknown>> => ({
  projects: { p1: { id: 'p1', template_id: 'T1' } },
  analyses: {
    'asset-vid1': { id: 'asset-vid1', analysis: analysisOf([seg(0, 6), seg(6, 12), seg(12, 20), seg(30, 40)]), created_at: '' },
    // 12 segments for paging
    'asset-vid2': { id: 'asset-vid2', analysis: analysisOf(Array.from({ length: 12 }, (_, i) => seg(2 * i, 2 * i + 2))), created_at: '' },
    'asset-vid3': { id: 'asset-vid3', analysis: analysisOf(Array.from({ length: 5 }, (_, i) => seg(2 * i, 2 * i + 2))), created_at: '' },
    'asset-img1': { id: 'asset-img1', analysis: analysisOf([], 'A still of a stall.'), created_at: '' },
  },
});
type Setup = { doc?: ProjectDocument; rows?: Record<string, Record<string, unknown>>; rhythm?: (a: Asset) => RhythmRow };
function setup({ doc = fixture(), rows = ROWS(), rhythm = a => rhythmRow(a, a.id === 'asset-aud1' ? RHYTHM : null) }: Setup = {}) {
  const byId = new Map<string, Asset>(), agent = new Map<string, string>();
  for (const [a, ag] of ASSETS()) { byId.set(a.id, a); byId.set(ag, a); agent.set(a.id, ag); }
  const service = { rhythm: vi.fn(async (_store: unknown, a: Asset) => rhythm(a)) };
  const store = { row: async (s: string, id: string) => s === 'rhythms' ? (byId.get(id) ? rhythm(byId.get(id)!) : undefined) : rows[s]?.[id], putRow: async () => {}, media: {} };
  return { doc, projectId: 'p1', asset: (id: string) => byId.get(id), agentId: (id: string) => agent.get(id), store, service } as unknown as DetailsContext;
}
type Reads = { keyframes: string[]; masks: string[]; effects: string[] };
async function view(input: Rec, s: Setup = {}) {
  const reads: Reads = { keyframes: [], masks: [], effects: [] }, ctx = setup(s);
  const r = await viewItemDetails(ctx, input, id => reads.keyframes.push(id), id => reads.masks.push(id), id => reads.effects.push(id)) as Rec;
  return { r, reads, ctx };
}
const data = async (input: Rec, s: Setup = {}) => {
  const { r } = await view(input, s);
  if (!r.success) throw Error(`viewItemDetails failed: ${JSON.stringify(r)}`);
  return r.data as Rec;
};
/** v1 with keyframed opacity, a grayscale effect and a rectangle path mask (the same edits as t18-context). */
function rich() {
  const e = createEditor(fixture());
  expect(e.call('writeKeyframes', { itemId: 'v1', payload: { opacity: { replace: [{ time: 1, value: 1 }, { time: 3, value: 0.5 }] } } })).toMatchObject({ success: true });
  expect(e.call('writeEffects', { itemId: 'v1', add: [{ effectId: 'grayscale' }] })).toMatchObject({ success: true });
  expect(e.call('createMask', { itemId: 'v1', timelineSeconds: 0, shape: 'rectangle', bounds: { width: 10, height: 10 } })).toMatchObject({ success: true });
  return e.doc as ProjectDocument;
}
const one = (items: Rec[], tracks = [mkTrack('A1', 'audio'), mkTrack('V1', 'video'), mkTrack('O1', 'overlay')]) => build({ tracks, items });

describe('t18 viewItemDetails: every include word is served (T19 P7, T06 Q9 lifted)', () => {
  it('no include, "", general, analysis, masks, effects, "masks,effects" → success with the details object', async () => {
    for (const include of [undefined, '', 'general', 'analysis', 'masks', 'effects', 'masks,effects', ['general', 'effects'], 'bogus'])
      expect((await view({ itemId: 'v1', include })).r, JSON.stringify(include)).toMatchObject({ success: true, data: { id: 'v1', type: 'video' } });
  });
  it('the always-present fields (item): id, type, start/end/duration (s), layer, has* flags', async () => {
    const d = await data({ itemId: 'v2' });
    expect(d).toMatchObject({ id: 'v2', type: 'video', startTime: 4, endTime: 8, duration: 4, layer: 'V1', hasKeyframes: false, hasMasks: false, hasEffects: false });
    expect(await data({ itemId: 'v1', include: 'masks' }, { doc: rich() })).toMatchObject({ hasKeyframes: true, hasMasks: true, hasEffects: true });
  });
  it('the always-present fields (asset): 0 / source length / source length, layer "<type>_track_available", flags false', async () => {
    expect(await data({ assetId: 'video_1' })).toMatchObject({ id: 'video_1', type: 'video', startTime: 0, endTime: 45, duration: 45, layer: 'video_track_available', hasKeyframes: false, hasMasks: false, hasEffects: false });
  });
  it('batch with general → "Batch: ok/n items", one result per id', async () => {
    const { r } = await view({ itemIds: ['v1', 'a1', 'nope'] });
    expect(r).toMatchObject({ success: true, message: 'Batch: 2/3 items' });
    expect(r.data.results.map((x: Rec) => [x.id, x.success])).toEqual([['v1', true], ['a1', true], ['nope', false]]);
  });
});

describe('t18 viewItemDetails include=general (results l.1322–1336)', () => {
  const trimmed = () => one([video('v9', 'V1', 0, 2000, 2800, 45000, { metadata: { assetId: 'asset-vid1' } })]);
  it('source {filename, duration in ms, resolution}; trim {start, end} in source s', async () => {
    const d = await data({ itemId: 'v9', previews: false }, { doc: trimmed() });
    expect(d.source).toMatchObject({ duration: 45000 }); expect(typeof d.source.filename).toBe('string');
    expect(d.source.resolution).toEqual({ width: 1280, height: 534 });
    expect(d.trim).toEqual({ start: 2.8, end: 4.8 });
  });
  it('summary from the stored analysis; moreDataAvailable is the fixed hint', async () => {
    const d = await data({ itemId: 'v9', previews: false }, { doc: trimmed() });
    expect(d.summary).toBe('A market walk.'); expect(d).not.toHaveProperty('summarySource');
    expect(d.moreDataAvailable).toBe(HINTS.moreData);
  });
  it('timelineMetadata {metadata (raw), isMain, playbackRate, display (s), originalDuration (s)}: items only', async () => {
    const d = await data({ itemId: 'v9', previews: false }, { doc: trimmed() });
    expect(d.timelineMetadata).toMatchObject({ metadata: { assetId: 'asset-vid1' }, playbackRate: 1, display: { from: 0, to: 2 }, originalDuration: 45 });
    expect(typeof d.timelineMetadata.isMain).toBe('boolean');
    const a = await data({ assetId: 'video_1', previews: false });
    for (const k of ['timelineMetadata', 'properties', 'fullDetails', 'trim']) expect(a, k).not.toHaveProperty(k);
    expect(a.source).toMatchObject({ duration: 45000 });
  });
  it('properties: non-default values only; fullDetails {} for media, {text, fontFamily} for text', async () => {
    const doc = one([video('v9', 'V1', 0, 2000, 0, 45000, { metadata: { assetId: 'asset-vid1' }, properties: { opacity: { defaultValue: 0.5, keyframes: [] } } })]);
    const d = await data({ itemId: 'v9', previews: false }, { doc });
    expect(d.properties.opacity).toBe(0.5);
    for (const k of ['volume', 'playbackRate', 'flipX', 'flipY', 'rotate', 'blur']) expect(d.properties, k).not.toHaveProperty(k);
    expect(d.fullDetails).toEqual({});
    const plain = await data({ itemId: 'v1', previews: false });
    expect(plain.properties).not.toHaveProperty('opacity');
    const t = await data({ itemId: 't1' });
    expect(t.fullDetails).toMatchObject({ text: 'Hello' }); expect(t.fullDetails).toHaveProperty('fontFamily');
    expect(t.source).toEqual({});
  });
  it('rhythm {bpm, firstDownbeat} on general when the source has beat data; none otherwise', async () => {
    const doc = one([mkItem('a9', 'A1', 0, 4000, { type: 'audio', trim: { from: 0, to: 4000 }, metadata: { assetId: 'asset-aud1' } }),
      mkItem('a8', 'A1', 4000, 8000, { type: 'audio', trim: { from: 0, to: 4000 }, metadata: { assetId: 'asset-aud2' } })]);
    expect((await data({ itemId: 'a9' }, { doc })).rhythm).toEqual({ bpm: 120, firstDownbeat: 0.5 });
    expect(await data({ itemId: 'a8' }, { doc })).not.toHaveProperty('rhythm');
  });
  it('video / image: the entry block is there with general alone; audio and text have none', async () => {
    const d = await data({ itemId: 'v9', previews: false }, { doc: trimmed() });
    expect(d.analysis).toMatchObject({ timeCoordinates: 'source_seconds' }); expect(Array.isArray(d.analysis.entries)).toBe(true);
    expect(await data({ itemId: 'a1' })).not.toHaveProperty('analysis');
    expect(await data({ itemId: 't1' })).not.toHaveProperty('analysis');
  });
});

describe('t18 viewItemDetails include=analysis: the entry block (results §4 l.1364–1370)', () => {
  it('asset: summary, source_seconds, paging fields and one segments entry per segment (midpoint thumbnails)', async () => {
    const a = (await data({ assetId: 'video_1', include: 'analysis', previews: false })).analysis;
    expect(a).toMatchObject({ summary: 'A market walk.', timeCoordinates: 'source_seconds', page: 1, limit: ENTRY_LIMIT, total: 4, count: 4, hasMore: false, nextPage: null });
    expect(a.entries.map((e: Rec) => [e.kind, e.index, e.start_time, e.end_time, e.description])).toEqual([
      ['segments', 0, 0, 6, 'seg 0'], ['segments', 1, 6, 12, 'seg 6'], ['segments', 2, 12, 20, 'seg 12'], ['segments', 3, 30, 40, 'seg 30']]);
    expect(a.entries.map((e: Rec) => e.thumbnail)).toEqual([3, 9, 16, 35].map(t => expect.objectContaining({ timestamp_s: t, selection: 'midpoint' })));
    expect(a.entries.every((e: Rec) => e.previewStatus === 'disabled')).toBe(true);
  });
  it('item: only moments visible on the timeline; thumbnails moved to a visible frame with timeline_s', async () => {
    const doc = one([video('v9', 'V1', 0, 2000, 2800, 45000, { metadata: { assetId: 'asset-vid1' } })]);
    const a = (await data({ itemId: 'v9', include: 'analysis', previews: false }, { doc })).analysis;
    expect(a.entries).toHaveLength(1);
    expect(a.entries[0]).toMatchObject({ kind: 'segments', index: 0, start_time: 0, end_time: 6, thumbnail: { timestamp_s: 3, selection: 'timeline' }, timeline_s: 0.2 });
  });
  it('paging: limit defaults to 10 and is capped at 10; page 2 holds the rest', async () => {
    const p1 = (await data({ assetId: 'video_2', include: 'analysis', previews: false })).analysis;
    expect(p1).toMatchObject({ page: 1, limit: 10, total: 12, count: 10, hasMore: true, nextPage: 2 });
    expect((await data({ assetId: 'video_2', include: 'analysis', previews: false, limit: 50 })).analysis).toMatchObject({ limit: 10, count: 10 });
    const p2 = (await data({ assetId: 'video_2', include: 'analysis', previews: false, page: 2, limit: 10 })).analysis;
    expect(p2).toMatchObject({ page: 2, total: 12, count: 2, hasMore: false, nextPage: null });
    expect(p2.entries.map((e: Rec) => e.index)).toEqual([10, 11]);
    expect((await data({ assetId: 'video_2', include: 'analysis', previews: false, limit: 5 })).analysis).toMatchObject({ limit: 5, count: 5, nextPage: 2 });
  });
  it('paging errors (code-less in Xapp; Cutframe adds INVALID_TOOL_INPUT): "page requires limit", "Invalid page or limit"', async () => {
    expect(MESSAGES.pageNeedsLimit).toBe('page requires limit'); expect(MESSAGES.paging).toBe('Invalid page or limit');
    expect((await view({ assetId: 'video_2', include: 'analysis', page: 2 })).r).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: 'page requires limit' });
    for (const bad of [{ page: 0, limit: 5 }, { page: -1, limit: 5 }, { limit: 0 }, { page: 1.5, limit: 5 }, { limit: 'x' }])
      expect((await view({ assetId: 'video_2', include: 'analysis', ...bad })).r, JSON.stringify(bad)).toEqual({ success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid page or limit' });
  });
  it('timestamps: one timestamp entry per requested value inside the source (selection requested)', async () => {
    const a = (await data({ assetId: 'video_1', include: 'analysis', previews: false, timestamps: [1.5, 99] })).analysis;
    const ts = a.entries.filter((e: Rec) => e.kind === 'timestamp');
    expect(ts).toHaveLength(1); expect(ts[0].thumbnail).toMatchObject({ timestamp_s: 1.5, selection: 'requested' });
  });
  it('image asset without segments: one thumbnails entry at 0 s', async () => {
    const a = (await data({ assetId: 'image_1', include: 'analysis', previews: false })).analysis;
    expect(a.summary).toBe('A still of a stall.');
    expect(a.entries).toHaveLength(1); expect(a.entries[0]).toMatchObject({ kind: 'thumbnails', thumbnail: { timestamp_s: 0 } });
  });
  it('audio / text with analysis: the short analysis object, not the entry block', async () => {
    for (const id of ['a1', 't1']) {
      const d = await data({ itemId: id, include: 'analysis' });
      expect(d.analysis, id).toBeTypeOf('object'); expect(d.analysis, id).not.toHaveProperty('entries'); expect(d.analysis, id).not.toHaveProperty('timeCoordinates');
    }
  });
  it('previews: the image budget is 10 per call across a batch; the rest are omitted_batch_budget', async () => {
    const frames = Array.from({ length: 60 }, (_, i) => ({ t: i * 500, blob: new Blob([new Uint8Array([0xff, 0xd8, i])], { type: 'image/jpeg' }) }));
    const rows = ROWS(); rows.thumbnails = Object.fromEntries(['asset-vid2', 'asset-vid3'].map(id => [id, { id, width: 320, height: 180, poster: frames[0].blob, frames }]));
    const { r } = await view({ assetIds: ['video_2', 'video_3'], include: 'analysis' }, { rows });
    expect(IMAGE_BUDGET).toBe(10);
    const entries = r.data.results.flatMap((x: Rec) => x.data.analysis.entries) as Rec[];
    expect(entries).toHaveLength(15); // 10 (page 1 of video_2) + 5
    const shown = entries.filter(e => e.previewStatus === 'ready' || e.previewStatus === 'ready_local');
    expect(shown.length).toBeLessThanOrEqual(10); expect(shown.length).toBeGreaterThan(0);
    expect(entries.filter(e => e.previewStatus === 'omitted_batch_budget').length).toBe(15 - shown.length - entries.filter(e => ['deferred', 'unavailable'].includes(e.previewStatus)).length);
  });
});

describe('t18 viewItemDetails include=masks and include=effects (results l.1346–1360)', () => {
  it('masks: the shared masks block; none → masks null + "No masks on this item"', async () => {
    const doc = rich(), d = await data({ itemId: 'v1', include: 'masks' }, { doc });
    expect({ masks: d.masks, ...(d.masksNote ? { masksNote: d.masksNote } : {}) }).toEqual(masksBlock(doc, itemOf(doc, 'v1')!));
    expect(d.masks.items).toHaveLength(1); expect(d.masks.items[0]).toMatchObject({ index: 0, type: 'path', enabled: true });
    expect(await data({ itemId: 'v2', include: 'masks' }, { doc })).toMatchObject({ masks: null, masksNote: 'No masks on this item' });
  });
  it('effects: the shared effects block with "<type>_<n>" ids; none → effects null + "No effects on this item"', async () => {
    const doc = rich(), d = await data({ itemId: 'v1', include: 'effects' }, { doc });
    const block = effectsBlock(itemOf(doc, 'v1')!);
    expect({ effects: d.effects, effectsNote: d.effectsNote }).toEqual(block);
    expect(d.effects[0]).toMatchObject({ effectId: 'grayscale_1', effectType: 'grayscale', enabled: true, order: 0 });
    expect(d.effectsNote).toBe('Only non-default parameters shown. Use getEffectDetails() for full schemas.');
    expect(await data({ itemId: 'v2', include: 'effects' }, { doc })).toMatchObject({ effects: null, effectsNote: 'No effects on this item' });
  });
  it('masks and effects are not in the general output', async () => {
    const d = await data({ itemId: 'v1', previews: false }, { doc: rich() });
    for (const k of ['masks', 'masksNote', 'effects', 'effectsNote', 'keyframes']) expect(d, k).not.toHaveProperty(k);
  });
});

describe('t18 viewItemDetails read callbacks (T18a R3: the included scopes of the listed items are marked read)', () => {
  it('effects / masks / keyframes callbacks fire for each returned item whose block was included, only then', async () => {
    const doc = rich();
    expect((await view({ itemIds: ['v1', 'v2', 'nope'], include: 'masks,effects' }, { doc })).reads).toEqual({ keyframes: [], masks: ['v1', 'v2'], effects: ['v1', 'v2'] });
    expect((await view({ itemId: 'v1', include: 'keyframes' }, { doc })).reads).toEqual({ keyframes: ['v1'], masks: [], effects: [] });
    expect((await view({ itemId: 'v1', previews: false }, { doc })).reads).toEqual({ keyframes: [], masks: [], effects: [] });
    expect((await view({ itemId: 'nope', include: 'effects' }, { doc })).reads.effects).toEqual([]);
  });
});

describe('t18 viewItemDetails BEATS_TEMPLATE_AUDIO (error codes l.48, l.282; results l.1376)', () => {
  it('template audio with no beat analysis → success {beats: null, noBeats: <template reason>}', async () => {
    expect(BEATS.template('audio_3')).toBe("'audio_3' is template audio, and its template did not include beat analysis, so no beat data is available for it.");
    expect((await view({ assetId: 'audio_3', include: 'beats' })).r).toEqual({ success: true, data: { beats: null, noBeats: BEATS.template('audio_3') } });
    const doc = one([mkItem('a9', 'A1', 0, 4000, { type: 'audio', trim: { from: 0, to: 4000 }, metadata: { assetId: 'asset-tpl' } })]);
    expect((await view({ itemId: 'a9', include: 'beats' }, { doc })).r).toEqual({ success: true, data: { beats: null, noBeats: BEATS.template('a9') } });
  });
  it('a catalogue sound with no beat analysis, not from the template, takes the ordinary path: BEATS_NOT_MUSIC', async () => {
    expect((await view({ assetId: 'audio_4', include: 'beats' })).r).toEqual({ success: true, data: { beats: null, noBeats: BEATS.notMusic('audio_4') } });
  });
  it('the same audio with no template bound to the project is ordinary audio too', async () => {
    const rows = ROWS(); delete rows.projects;
    expect((await view({ assetId: 'audio_3', include: 'beats' }, { rows })).r).toEqual({ success: true, data: { beats: null, noBeats: BEATS.notMusic('audio_3') } });
  });
  it('non-template audio with no beat analysis stays BEATS_NOT_MUSIC; in a batch the template reason sits in unavailable', async () => {
    expect((await view({ assetId: 'audio_2', include: 'beats' })).r).toEqual({ success: true, data: { beats: null, noBeats: BEATS.notMusic('audio_2') } });
    const { r } = await view({ assetIds: ['audio_1', 'audio_3'], include: 'beats' });
    expect(r.success).toBe(true); expect(Object.keys(r.data.beatsBySource)).toEqual(['audio_1']);
    expect(r.data.unavailable.audio_3).toEqual({ success: false, code: 'BEATS_TEMPLATE_AUDIO', error: BEATS.template('audio_3') });
  });
});
