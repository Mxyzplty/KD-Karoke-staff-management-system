// SPDX-License-Identifier: AGPL-3.0-only
// T19 C4 / C11, T18: viewItemDetails (agent tool results §2 viewItemDetails; error codes §10): the details object's
// always-present fields and status flags, include=general (the default; shapes: T06 shapeDetails, captions: T09
// captionDetails), analysis (the §4 entry block with source previews as `content` blocks), transcript, keyframes, masks
// (T12), effects, and the beats-only result. Async because beats are computed on first read (AnalysisService.rhythm).
// C5: `snapToBeats`, the cut-to-beat hook on the same reads.
import { masksBlock } from '../masks/tools';
import { effectsBlock } from '../timeline/effects';
import { hasSource } from '../timeline/items';
import { cellsOf } from '../timeline/layouts';
import { isCaption, item as itemOf, sourceLength, span } from '../timeline/model';
import { keyframesBlock, prop, rateOf, remapKeyframes, specOf, staticValue } from '../timeline/properties';
import { MORE_DATA, shapeDetails } from '../timeline/shape-tools';
import { captionDetails } from '../captions/details';
import { CLEARED_SHADOW } from '../text/looks';
import { itemFamily } from '../text/style';
import { findTemplate } from '../templates/library';
import { refKind } from '../templates/model';
import { readBeats, snapCuts } from './helpers';
import { SOURCE, currentAsset, importTranscript, placement, transcription } from './read';
import type { AnalysisRow, AnalysisService, RhythmRow, TranscriptRow } from './service';
import type { Pair, Rhythm } from './types';
import type { ThumbnailRow } from '../media/prepare';
import type { ProjectStore } from '../store/database';
import type { Asset, ProjectDocument, ProjectRecord, RecordData } from '../store/model';

type Result = { success: boolean; [k: string]: unknown };
type Reason = { success: false; code: string; error: string };
export type DetailsContext = {
  doc: ProjectDocument;
  /** By stored id or, for this project's live links, by agent id (Runtime.assets). */
  asset: (id: string) => Asset | undefined;
  /** The project's agent id for a stored asset id; undefined when the asset is not (or no longer) in the project. */
  agentId: (assetId: string) => string | undefined;
  store: Pick<ProjectStore, 'row' | 'putRow' | 'media'>;
  service: Pick<AnalysisService, 'rhythm'>;
  /** The open project, for its bound template's media (BEATS_TEMPLATE_AUDIO). Absent = no template media. */
  projectId?: string;
};
/** Xapp's code-less messages (Cutframe adds INVALID_TOOL_INPUT); `strength` is Cutframe wording. */
export const MESSAGES = {
  noIds: 'Provide itemId/itemIds or assetId/assetIds',
  range: 'beatsFrom and beatsTo must define a finite, increasing time range.',
  subdivisions: 'subdivisionsPerBeat must be 2, 3, or 4.',
  strength: 'minStrength must be a number from 0 to 1.',
  paging: 'Invalid page or limit',
  pageNeedsLimit: 'page requires limit',
};
/** Fixed hints (Cutframe wording; Xapp's sentences are not stored). Shapes keep T06's MORE_DATA. */
export const HINTS = {
  moreData: 'More data: include "analysis", "transcript", "keyframes", "masks", "effects" or "beats".',
  previewNote: 'These are frames of the source file: timeline masks, overlays and effects are not in them. captureFrame shows the composed picture.',
  noAnalysis: (type: string) => `There is no AI analysis for ${type} items.`,
  noPreview: 'No stored source frame for this moment.',
};
/** Entries per page (default and cap) and source images per call across a batch (results §2 viewItemDetails §4). */
export const ENTRY_LIMIT = 10, IMAGE_BUDGET = 10;
/** The stored source-preview frames' long side (media/work THUMB_MAX). */
export const PREVIEW_SIZE = 320;
const an = (word: string) => `${/^[aeiou]/i.test(word) ? 'an' : 'a'} ${word}`;
export const BEATS = {
  notAudioItem: (x: string, type: string) => `'${x}' is ${an(type)} item. Beat data exists only for music audio.`,
  notAudioAsset: (x: string, type: string) => `'${x}' is ${an(type)}. Beat data comes from music audio; inspect the music track instead.`,
  notMusic: (x: string) => `'${x}' is not tagged as music (its analysis treats it as speech or sound), so it has no beat data.`,
  processing: (x: string) => `'${x}' is still being analyzed. Beat data for music appears when processing finishes; check again shortly.`,
  failed: (x: string) => `Beat analysis failed for '${x}'. Its other analysis is unaffected; place cuts from its waveform timing or choose another music track.`,
  remap: 'Timeline rhythm is unavailable for a time-remapped clip; inspect its source asset for source-clock rhythm.',
  template: (x: string) => `'${x}' is template audio, and its template did not include beat analysis, so no beat data is available for it.`,
};
export const sourceUnavailable = (x: string) => `The exact source for '${x}' is unavailable in this project.`;
/** Xapp's exact text (RC 10.4 D08). */
export const notFound = (x: string) => `'${x}' is not a current timeline item or project asset. Timeline item IDs change when clips are deleted, split or replaced; call context() for current item IDs, or use the asset ID from viewProjectAssets (such as video_1).`;
export const templateMissing = (x: string) => `'${x}' is a template asset that is not in this project. Add it with addAssetToProject, then inspect the agent ID it returns.`;
export const stillAdding = (x: string) => `'${x}' is still being added (Preparing this clip), so there is no source to read yet. Keep the clip in place; it fills in when the upload finishes.`;
export const processingNote = (x: string) => `'${x}' is still being processed; its analysis and transcript appear when processing finishes.`;

const r3 = (n: number) => Math.round(n * 1000) / 1000;
const r6 = (n: number) => Math.round(n * 1e6) / 1e6;
const fail = (code: string, error: string): Reason => ({ success: false, code, error });
const invalid = (error: string) => fail('INVALID_TOOL_INPUT', error);
const words = (v: unknown) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(w => String(w).trim().toLowerCase()).filter(Boolean);
const list = (one: unknown, many: unknown): string[] => Array.isArray(many) ? many.map(String) : typeof one === 'string' && one ? [one] : [];
const itemType = (i: RecordData): string => isCaption(i) ? 'caption' : String(i.type);
const busy = (a: Asset) => a.processing_status === 'uploading' || a.processing_status === 'processing';

type Target = { id: string; item?: RecordData; asset?: Asset };
/** A timeline item first, then a project asset (agent or stored id with a live link), with the asset's current row. */
async function resolve(ctx: DetailsContext, id: string): Promise<Target | Reason> {
  const i = itemOf(ctx.doc, id);
  if (i) return { id, item: i, asset: await currentAsset(ctx.store, typeof i.metadata?.assetId === 'string' ? ctx.asset(i.metadata.assetId) : undefined) };
  const a = ctx.asset(id);
  if (a && ctx.agentId(a.id) !== undefined) return { id, asset: await currentAsset(ctx.store, a) };
  return id.startsWith('tpl_') ? fail('TEMPLATE_ASSET_NOT_IN_PROJECT', templateMissing(id)) : fail('ITEM_NOT_FOUND', notFound(id));
}
const isReason = (t: Target | Reason): t is Reason => 'success' in t;

/** Status flags, only when abnormal (results §2 table "status flags"). */
function flags(ctx: DetailsContext, { id, item, asset }: Target): Record<string, unknown> {
  const media = item ? typeof item.metadata?.assetId === 'string' : true;
  if (!media) return {};
  if (!asset || asset.last_error_code === 'OBJECT_MISSING') return { assetUnavailable: true, warning: 'SOURCE_ASSET_UNAVAILABLE', warningMessage: sourceUnavailable(id) };
  if (asset.processing_status === 'uploading') return { assetStillAdding: true, warning: 'SOURCE_STILL_ADDING', warningMessage: stillAdding(id) };
  const out: Record<string, unknown> = item && ctx.agentId(asset.id) === undefined ? { assetRemovedFromProject: true, warning: 'SOURCE_ASSET_UNAVAILABLE', warningMessage: sourceUnavailable(id) } : {};
  return asset.processing_status === 'processing' ? { ...out, assetProcessing: true, status: 'PROCESSING', note: processingNote(id) } : out;
}

/** The one capabilities rule [RC 10.2 A1, C l.11401; RC 11.5 Q9], shared with the asset tools (viewProjectAssets, the
 *  searches, recentUploads). A step maps complete → ready, skipped → never, processing → pending, failed → failed,
 *  credit_limit → blocked, anything else → pending (our `unavailable` step, no local models, included: Xapp has no
 *  unavailable capability). A key with no stored data and no step takes the fallback; `beats` has none and we store no
 *  rhythm step, so it shows only with a rhythms row; `metadata` is our probe step while not ready. Dropped when empty or
 *  all ready. */
const STEP: Record<string, string> = { complete: 'ready', skipped: 'never', processing: 'pending', failed: 'failed', credit_limit: 'blocked' };
export async function assetCapabilities(store: Pick<ProjectStore, 'row'>, a: Asset): Promise<Record<string, unknown>> {
  const steps: Record<string, string | undefined> = a.processing_steps ?? {}, image = a.type === 'image';
  const ready = !a.processing_status || a.processing_status === 'ready';
  const has = async (table: 'analyses' | 'transcripts' | 'rhythms') => !!await store.row(table, a.id).catch(() => undefined);
  if (!Object.keys(steps).length) return ready || a.processing_status === 'failed' ? {} : { capabilities: { analysis: 'pending', ...(image ? {} : { transcript: 'pending' }), search: 'pending' } };
  const map = (s?: string) => s === undefined ? undefined : STEP[s] ?? 'pending';
  const fallback = steps.processing === 'credit_limit' ? 'blocked' : a.processing_status === 'failed' ? 'failed' : ready ? undefined : 'pending';
  const probe = map(steps.probe);
  const c: Record<string, string | undefined> = {
    analysis: await has('analyses') ? 'ready' : map(steps.analysis) ?? fallback,
    ...(image ? {} : { transcript: await has('transcripts') ? 'ready' : map(steps.transcription) ?? fallback }),
    search: steps.embeddings_description === 'complete' || steps.embeddings_transcript === 'complete' ? 'ready' : map(steps.embeddings_description) ?? map(steps.embeddings_transcript) ?? fallback,
    beats: await has('rhythms') ? 'ready' : undefined,
    metadata: probe === 'ready' ? undefined : probe,
  };
  const kept = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined));
  return !Object.keys(kept).length || Object.values(kept).every(v => v === 'ready') ? {} : { capabilities: kept };
}

type Rec = Record<string, unknown>;
type Block = { type: 'text'; text: string } | { type: 'image'; mimeType: string; base64: string };
/** Paging, timestamps and previews of the entry block; one image budget for the whole call. */
type Options = { page: number; limit: number; timestamps?: number[]; previews: boolean; budget: { left: number } };
/** Each target's entries (in order) with their preview images, for the `content` blocks. */
type Shown = { agentId: string; entries: { entry: Rec; image?: Block }[] };
type Reads = { keyframes: string[]; masks: string[]; effects: string[] };
const isMedia = (t: Target) => !!t.asset && (!t.item || ['video', 'audio', 'image'].includes(t.item.type));
const visual = (t: Target) => isMedia(t) && (t.item ? t.item.type : t.asset!.type) !== 'audio';
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function details(ctx: DetailsContext, t: Target, include: Set<string>, reads: Reads, o: Options, shown: Shown[]) {
  const { id, item, asset } = t, length = r3((asset?.durationMs ?? 0) / 1000);
  const d: Record<string, unknown> = item
    ? { id, type: itemType(item), startTime: r3(item.display.from / 1000), endTime: r3(item.display.to / 1000), duration: r3(span(item) / 1000), layer: item.trackId,
      hasKeyframes: keyframesBlock(item).keyframes !== null, hasMasks: !!item.masks?.length, hasEffects: !!item.effects?.length }
    : { id, type: asset!.type, startTime: 0, endTime: length, duration: length, layer: `${asset!.type}_track_available`, hasKeyframes: false, hasMasks: false, hasEffects: false };
  if (asset?.recorded_at) d.recordedAt = asset.recorded_at;
  // RC 11.5 Q9: capabilities only on the project-asset fallback, never on a timeline item.
  Object.assign(d, flags(ctx, t), item || !asset ? {} : await assetCapabilities(ctx.store, asset));
  const analysisRow = visual(t) ? await ctx.store.row<AnalysisRow>('analyses', asset!.id) : undefined;
  if (include.has('general')) Object.assign(d, await general(ctx, t, analysisRow));
  // The entry block: video / image with general or analysis (§4); other types get the short analysis object with analysis.
  if (visual(t) && (include.has('general') || include.has('analysis'))) d.analysis = await entryBlock(ctx, t, analysisRow, o, shown);
  else if (include.has('analysis')) d.analysis = shortAnalysis(t);
  if (include.has('transcript') && asset && asset.type !== 'image' && (!item || item.type === 'video' || item.type === 'audio')) {
    const transcript = importTranscript((await ctx.store.row<TranscriptRow>('transcripts', asset.id))?.transcript);
    // Item: item start + source − trim start, playback rate not applied (results §2).
    const out = transcript && transcription(transcript, item ? placement(item.display.from, item.trim ?? { from: 0, to: span(item) * rateOf(item) }, 1) : SOURCE);
    if (out) d.transcription = out;
  }
  if (include.has('keyframes')) {
    Object.assign(d, item ? keyframesBlock(item) : { keyframes: null, keyframesNote: 'No keyframes on this item' });
    if (item) reads.keyframes.push(id);
  }
  if (include.has('masks')) {
    Object.assign(d, item ? masksBlock(ctx.doc, item) : { masks: null, masksNote: 'No masks on this item' });
    if (item) reads.masks.push(id);
  }
  if (include.has('effects')) {
    Object.assign(d, item ? effectsBlock(item) : { effects: null, effectsNote: 'No effects on this item' });
    if (item) reads.effects.push(id);
  }
  return d;
}

// ---- include=general (results §2 viewItemDetails table "include=general")
async function general(ctx: DetailsContext, t: Target, analysisRow: AnalysisRow | undefined): Promise<Rec> {
  const { item, asset } = t;
  if (item?.type === 'shape') return shapeDetails(ctx.doc, item);
  const out: Rec = { source: isMedia(t) ? sourceOf(asset!, analysisRow) : {} };
  if (item?.trim && !isCaption(item)) out.trim = { start: r3(item.trim.from / 1000), end: r3(item.trim.to / 1000) };
  if (isMedia(t) && asset!.type === 'audio') {
    const r = (await ctx.store.row<RhythmRow>('rhythms', asset!.id))?.analysis?.stored; // stored beats only: general never computes them
    if (r) out.rhythm = !item ? readBeats(r) : remapKeyframes(item).length ? { bpm: null, firstDownbeat: null } : itemBeats(item, r, { divisions: 4 });
  }
  const authored = typeof item?.metadata?.summary === 'string' && item.metadata.summary ? item.metadata.summary as string : undefined;
  if (analysisRow?.analysis.summary) out.summary = analysisRow.analysis.summary;
  else if (authored) Object.assign(out, { summary: authored, ...(item!.type !== 'motionGraphic' ? { summarySource: 'authored' } : {}) });
  out.moreDataAvailable = HINTS.moreData;
  if (!item) return out;
  const original = sourceLength(item) ?? asset?.durationMs ?? span(item);
  out.timelineMetadata = { metadata: item.metadata ?? {}, isMain: false, playbackRate: rateOf(item), display: { from: r3(item.display.from / 1000), to: r3(item.display.to / 1000) }, originalDuration: r3(original / 1000) };
  out.properties = properties(item);
  out.fullDetails = item.type === 'text' && !isCaption(item) ? { text: String(item.details?.text ?? ''), fontFamily: itemFamily(item) } : {};
  if (item.type === 'layout') Object.assign(out, { layoutType: item.details?.layoutType, cells: cellsOf(item).map((c, index) => {
    const a = c.source?.assetId, agent = a ? ctx.agentId(a) ?? a : undefined;
    return { index, id: c.id, bounds: c.bounds, hasContent: !!c.source?.url, ...(c.source ? { sourceType: c.source.type } : {}), ...(agent ? { assetId: agent } : {}),
      ...(c.source ? { url: a ? ctx.asset(a)?.name ?? a : c.source.url } : {}), fillMode: c.fillMode, panX: c.panX, panY: c.panY, zoom: c.zoom,
      ...(c.source?.type === 'video' ? { volume: c.volume } : {}), ...(c.source?.trim ? { trim: { from: r3(c.source.trim.from / 1000), to: r3(c.source.trim.to / 1000) } } : {}) };
  }) });
  if (item.details?.element) out.element = item.details.element;
  return { ...out, ...captionDetails(ctx.doc, item) };
}
/** `source`: file name, length in **ms** (results §2, stored 45000) and the picture size. */
/** Resolution from the probed media, else the analysis' frame size, else the proxy. */
function sourceOf(a: Asset, row?: AnalysisRow): Rec {
  const v = a.media?.video, im = a.media?.image, an = row?.analysis;
  const resolution = v ? { width: v.displayWidth, height: v.displayHeight } : im ? { width: im.width, height: im.height }
    : an?.width && an.height ? { width: an.width, height: an.height } : a.proxy ? { width: a.proxy.width, height: a.proxy.height } : undefined;
  return { filename: a.name, duration: a.durationMs ?? 0, ...(resolution && a.type !== 'audio' ? { resolution } : {}) };
}
/** Non-default values only (results §2 `properties`); names as Xapp's (rotation → rotate). */
const PROPERTY_NAMES: [string, string][] = [['opacity', 'opacity'], ['rotation', 'rotate'], ['flipX', 'flipX'], ['flipY', 'flipY'], ['volume', 'volume'], ['blur', 'blur'],
  ['brightness', 'brightness'], ['borderColor', 'borderColor'], ['borderWidth', 'borderWidth'], ['borderRadius', 'borderRadius'], ['boxShadow', 'boxShadow']];
function properties(i: RecordData): Rec {
  const type = String(i.type), v = (k: string) => staticValue(i, k), props: Rec = {};
  const x = Number(v('positionX') ?? 0), y = Number(v('positionY') ?? 0), scale = Number(v('scale') ?? 1);
  if (specOf(type, 'positionX') && (x !== 0 || y !== 0)) props.position = { x, y };
  if (specOf(type, 'width') && (Number(v('width')) || Number(v('height')))) props.size = { width: r3(Number(v('width')) * scale), height: r3(Number(v('height')) * scale) };
  if (specOf(type, 'scale') && scale !== 1) props.scale = scale;
  for (const [k, name] of PROPERTY_NAMES) if (specOf(type, k) && !same(v(k), specOf(type, k)!.default)) props[name] = v(k);
  if (rateOf(i) !== 1) props.playbackRate = rateOf(i);
  if (i.crop) props.crop = i.crop;
  if (type === 'text' && !isCaption(i)) {
    const s = (k: string) => prop(i, k)?.defaultValue ?? i.details?.[k], display = i.details?.fontFamilyDisplay, face = i.details?.fontFamily;
    Object.assign(props, { content: String(i.details?.text ?? ''), font: { family: display || face || '', ...(display && face && display !== face ? { face } : {}), size: s('fontSize'), weight: String(s('fontWeight') ?? 'normal') } });
    if (s('color') !== undefined) props.color = s('color');
    if (i.details?.look) props.look = i.details.look;
    // Not registry keys on a text (text/properties.ts). The colour: when stored, not transparent, and not #000000 on a border without a width
    // (a value above 0 or keyframes). The shadow: when stored and not the cleared one.
    const stroke = v('borderColor'), shadow = v('boxShadow'), wide = Number(v('borderWidth') ?? 0) > 0 || !!prop(i, 'borderWidth')?.keyframes?.length;
    if (stroke !== undefined && stroke !== 'transparent' && (stroke !== '#000000' || wide)) props.borderColor = stroke;
    if (shadow !== undefined && !same(shadow, CLEARED_SHADOW)) props.boxShadow = shadow;
  }
  return props;
}

// ---- include=analysis
/** Audio and other types (results §2 "Audio and other types"). Cutframe analyses pictures only, so audio has at most the
 *  user's own summary. */
function shortAnalysis({ item, asset }: Target): Rec {
  const type = item ? itemType(item) : asset!.type, authored = typeof item?.metadata?.summary === 'string' && item.metadata.summary ? item.metadata.summary : undefined;
  return authored ? { summary: authored, type, ...(item!.type !== 'motionGraphic' ? { summarySource: 'authored' } : {}) } : { type, note: HINTS.noAnalysis(type) };
}
function options(input: Rec): Omit<Options, 'budget'> | Reason {
  const int = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
  if ((input.page !== undefined && !int(input.page)) || (input.limit !== undefined && !int(input.limit))) return invalid(MESSAGES.paging);
  const page = (input.page as number | undefined) ?? 1;
  if (page > 1 && input.limit === undefined) return invalid(MESSAGES.pageNeedsLimit);
  const timestamps = Array.isArray(input.timestamps) ? input.timestamps.filter((s): s is number => typeof s === 'number' && Number.isFinite(s)).slice(0, 10) : undefined;
  return { page, limit: Math.min(ENTRY_LIMIT, (input.limit as number | undefined) ?? ENTRY_LIMIT), timestamps, previews: input.previews !== false };
}
/** The §4 entry block (source seconds) and its preview images. For an item, only the visible source part: entries outside
 *  it are dropped, a thumbnail moves to the nearest visible moment (`selection: "timeline"`) and gets `timeline_s`. */
async function entryBlock(ctx: DetailsContext, t: Target, row: AnalysisRow | undefined, o: Options, shown: Shown[]): Promise<Rec> {
  const { item, asset } = t, a = asset!, duration = (a.durationMs ?? 0) / 1000, c = item ? clock(item) : undefined;
  const lo = c?.lo ?? 0, hi = c?.hi ?? (a.type === 'image' ? Infinity : duration);
  const at = (s: number, selection: string) => c ? { timestamp_s: r3(Math.min(Math.max(s, lo), Math.max(lo, hi - 0.001))), selection: 'timeline' } : { timestamp_s: r3(s), selection };
  const placed = (e: Rec, thumb: { timestamp_s: number; selection: string }) => ({ ...e, thumbnail: thumb, ...(c && a.type !== 'image' ? { timeline_s: r3(c.tl(thumb.timestamp_s)) } : {}) });
  const segments = row?.analysis.segments ?? [];
  let all: Rec[];
  if (o.timestamps?.length) all = o.timestamps.filter(s => s >= 0 && s <= duration && (!c || (s >= lo - 0.05 && s < hi + 0.05)))
    .map((s, index) => placed({ kind: 'timestamp', index, ...(segments.find(g => s >= g.start && s < g.end) ? { description: segments.find(g => s >= g.start && s < g.end)!.description } : {}) }, c ? at(s, 'requested') : { timestamp_s: r3(s), selection: 'requested' }));
  else if (segments.length) all = segments.map((g, index) => ({ g, index })).filter(({ g }) => g.start < hi && g.end > lo)
    .map(({ g, index }) => placed({ kind: 'segments', index, start_time: r3(g.start), end_time: r3(g.end), description: g.description }, at((g.start + g.end) / 2, 'midpoint')));
  else {
    const thumbs = a.type === 'image' ? undefined : await ctx.store.row<ThumbnailRow>('thumbnails', a.id);
    const times = a.type === 'image' ? [0] : (thumbs?.frames ?? []).map(f => f.t).filter(s => s >= lo && s < hi);
    all = times.map((s, index) => placed({ kind: 'thumbnails', index }, a.type === 'image' ? { timestamp_s: 0, selection: 'image' } : at(s, 'fallback')));
  }
  const from = (o.page - 1) * o.limit, entries = all.slice(from, from + o.limit), more = from + o.limit < all.length;
  const block: Rec = { ...(row?.analysis.summary ? { summary: row.analysis.summary } : {}), timeCoordinates: 'source_seconds', page: o.page, limit: o.limit, total: all.length, count: entries.length,
    hasMore: more, nextPage: more ? o.page + 1 : null, entries };
  const out: Shown = { agentId: ctx.agentId(a.id) ?? a.id, entries: [] };
  const thumbs = o.previews && entries.length ? await ctx.store.row<ThumbnailRow>('thumbnails', a.id) : undefined;
  const frames = thumbs ? thumbs.frames.length ? thumbs.frames : [{ t: 0, blob: thumbs.poster }] : [];
  for (const e of entries) {
    const want = (e.thumbnail as { timestamp_s: number }).timestamp_s;
    if (!o.previews) { e.previewStatus = 'disabled'; out.entries.push({ entry: e }); continue; }
    const frame = frames.reduce<typeof frames[number] | undefined>((best, f) => !best || Math.abs(f.t - want) < Math.abs(best.t - want) ? f : best, undefined);
    if (!frame) { Object.assign(e, { previewStatus: 'unavailable', previewCode: 'PREVIEW_UNAVAILABLE', previewReason: HINTS.noPreview }); out.entries.push({ entry: e }); continue; }
    if (o.budget.left <= 0) { e.previewStatus = 'omitted_batch_budget'; out.entries.push({ entry: e }); continue; }
    o.budget.left--;
    // The stored frames are a fixed set (media/prepare): the nearest one is shown, and its time is given when it differs.
    Object.assign(e, { previewStatus: 'ready', ...(Math.abs(frame.t - want) > 0.05 ? { previewTimestamp_s: r3(frame.t) } : {}) });
    out.entries.push({ entry: e, image: { type: 'image', mimeType: frame.blob.type || 'image/jpeg', base64: await base64(frame.blob) } });
  }
  shown.push(out);
  return block;
}
async function base64(blob: Blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
/** The `_orderedContent` form (results §2 viewItemDetails §4) as MCP `content` blocks: the result JSON without `entries`
 *  plus the preview fields, then per entry its JSON (with the source asset id) and its image. Exported for other tools
 *  that return source previews. */
export function orderedContent(result: Rec, shown: Shown[]): Block[] {
  const strip = (v: unknown): unknown => Array.isArray(v) ? v.map(strip) : v && typeof v === 'object'
    ? Object.fromEntries(Object.entries(v).filter(([k, x]) => !(k === 'entries' && Array.isArray(x))).map(([k, x]) => [k, strip(x)])) : v;
  // The first block is {success, data, previewKind, previewSize, note} (RC 10.4): the internal content flag stays out.
  const { _completeSourcePreviewContent: _, ...shownResult } = result;
  const head = { ...(strip(shownResult) as Rec), previewKind: 'source', previewSize: PREVIEW_SIZE, note: HINTS.previewNote };
  return [{ type: 'text', text: JSON.stringify(head) }, ...shown.flatMap(s => s.entries.flatMap(({ entry, image }) => [{ type: 'text' as const, text: JSON.stringify({ ...entry, assetId: s.agentId }) }, ...(image ? [image] : [])]))];
}

type BeatOptions = { window?: [number, number]; minStrength?: number; divisions: 2 | 3 | 4 };
function beatOptions(input: Record<string, unknown>): BeatOptions | Reason {
  const { beatsFrom: from, beatsTo: to, minStrength: s } = input;
  let window: [number, number] | undefined;
  if (from !== undefined || to !== undefined) {
    if (typeof from !== 'number' || typeof to !== 'number' || !Number.isFinite(from) || !Number.isFinite(to) || from >= to) return invalid(MESSAGES.range);
    window = [from, to];
  }
  const divisions = input.subdivisionsPerBeat === undefined ? 4 : Number(input.subdivisionsPerBeat);
  if (divisions !== 2 && divisions !== 3 && divisions !== 4) return invalid(MESSAGES.subdivisions);
  if (s !== undefined && (typeof s !== 'number' || !Number.isFinite(s) || s < 0 || s > 1)) return invalid(MESSAGES.strength);
  return { window, minStrength: s as number | undefined, divisions };
}
type Full = Extract<ReturnType<typeof readBeats>, { beats: unknown }>;
/** An item's clocks: source s → timeline s, timeline s → source s, and its visible source window [lo, hi) in s. */
function clock(item: RecordData) {
  const rate = rateOf(item), trimFrom = item.trim?.from ?? 0, trimTo = item.trim?.to ?? trimFrom + span(item) * rate;
  return { rate, lo: trimFrom / 1000, hi: trimTo / 1000,
    tl: (s: number) => r6((item.display.from + (s * 1000 - trimFrom) / rate) / 1000), src: (t: number) => (trimFrom + (t * 1000 - item.display.from) * rate) / 1000 };
}
/** An item's beats in timeline s: mapped through trim and rate, hidden source parts dropped, bpm scaled by the rate. */
function itemBeats(item: RecordData, r: Rhythm, o: BeatOptions) {
  const { rate, tl, src, lo, hi } = clock(item), down = r.downbeats.find(([t]) => t >= lo && t < hi);
  const base = { bpm: r.bpm === null ? null : r6(r.bpm * rate), firstDownbeat: down ? tl(down[0]) : null };
  if (!o.window) return base;
  const from = Math.max(lo, src(o.window[0])), to = Math.min(hi, src(o.window[1])), pair = ([t, s]: Pair): Pair => [tl(t), s];
  if (!(from < to)) return { ...base, beats: [], downbeats: [], subdivisions: { divisionsPerBeat: o.divisions, method: 'interpolated' as const, timestamps: [] } };
  const b = readBeats(r, { from, to, minStrength: o.minStrength, divisionsPerBeat: o.divisions }) as Full;
  return { ...base, beats: b.beats.map(pair), downbeats: b.downbeats.map(pair), subdivisions: { ...b.subdivisions, timestamps: b.subdivisions.timestamps.map(tl) } };
}
/** Why a target has no beats; `soft` = the source simply has none (a success with `noBeats`), else a failure. */
type NoBeats = { reason: Reason; soft: boolean };
type BeatsOutcome = { beats: Record<string, unknown> } | NoBeats;
const soft = (code: string, error: string): NoBeats => ({ reason: fail(code, error), soft: true });
const hard = (code: string, error: string): NoBeats => ({ reason: fail(code, error), soft: false });
/** The source rhythm behind a target, or why there is none. */
async function rhythmOf(ctx: DetailsContext, { id, item, asset }: Target): Promise<{ rhythm: Rhythm } | NoBeats> {
  if (item && item.type !== 'audio') return soft('BEATS_NOT_AUDIO', BEATS.notAudioItem(id, itemType(item)));
  if (!item && asset!.type !== 'audio') return soft('BEATS_NOT_AUDIO', BEATS.notAudioAsset(id, asset!.type));
  if (!asset || asset.last_error_code === 'OBJECT_MISSING') return hard('SOURCE_ASSET_UNAVAILABLE', sourceUnavailable(id));
  if (busy(asset)) return hard('BEATS_PROCESSING', BEATS.processing(id));
  if (!hasSource(asset)) return hard('BEATS_FAILED', BEATS.failed(id)); // preparation failed: never classified as music
  let row: RhythmRow;
  try { row = await ctx.service.rhythm(ctx.store, asset); } catch (e) {
    const err = e as { code?: string; message?: string };
    if (err?.code === 'ANALYSIS_UNAVAILABLE') return hard(err.code, err.message ?? '');
    if (err?.code === 'WORKSPACE_FILE_MISSING' || err?.code === 'OBJECT_MISSING') return hard('SOURCE_ASSET_UNAVAILABLE', sourceUnavailable(id));
    return hard('BEATS_FAILED', BEATS.failed(id));
  }
  return row.analysis ? { rhythm: row.analysis.stored } : (await isTemplateMedia(ctx, asset)) ? soft('BEATS_TEMPLATE_AUDIO', BEATS.template(id)) : soft('BEATS_NOT_MUSIC', BEATS.notMusic(id));
}
/** Template-origin media (lane G on error codes l.282: media that came from a creative template): the library asset ids
 *  of the project's bound template's `asset:` refs (examples, audio, images), the media viewProjectAssets offers as
 *  `tpl_` ids. A catalogue `sound:` not reached through a template is ordinary audio. Shared with viewProjectAssets. */
export async function templateAssetIds(store: Pick<ProjectStore, 'row'>, projectId: string | undefined): Promise<Set<string>> {
  const record = projectId ? await store.row<ProjectRecord>('projects', projectId) : undefined;
  const template = record?.template_id ? await findTemplate(store as ProjectStore, record.template_id) : undefined;
  if (!template) return new Set();
  return new Set([...template.examples, ...template.assets.audio, ...template.assets.images].filter(r => refKind(r.ref) === 'asset').map(r => r.ref.slice(6)));
}
const isTemplateMedia = async (ctx: DetailsContext, a: Asset) => (await templateAssetIds(ctx.store, ctx.projectId)).has(a.id);
async function beatsOf(ctx: DetailsContext, t: Target, o: BeatOptions): Promise<BeatsOutcome> {
  const found = await rhythmOf(ctx, t);
  if (!('rhythm' in found)) return found;
  const r = found.rhythm, { item } = t;
  if (!item) return { beats: readBeats(r, o.window ? { from: o.window[0], to: o.window[1], minStrength: o.minStrength, divisionsPerBeat: o.divisions } : {}) };
  if (remapKeyframes(item).length) return o.window ? hard('RHYTHM_TIME_REMAP_UNSUPPORTED', BEATS.remap) : { beats: { bpm: null, firstDownbeat: null } };
  return { beats: itemBeats(item, r, o) };
}

/** C5, the cut-to-beat snap hook (tickets T19 helpers; for T13 and agent-side code): snaps `cuts` to the nearest beat or
 *  subdivision of the target's music within `tolerance` and returns the moves (`snapCuts`). Item: cuts, tolerance and
 *  moves in timeline s, only beats in the visible part of the source; asset: source s. Same reasons as the beats read. */
export async function snapToBeats(ctx: DetailsContext, input: { id: string; cuts: number[]; tolerance: number; subdivisionsPerBeat?: 2 | 3 | 4 }): Promise<Result> {
  const t = await resolve(ctx, input.id);
  if (isReason(t)) return t;
  const found = await rhythmOf(ctx, t);
  if (!('rhythm' in found)) return found.reason;
  try {
    if (!t.item) return { success: true, data: { moves: snapCuts(input.cuts, found.rhythm, input.tolerance, input.subdivisionsPerBeat) } };
    if (remapKeyframes(t.item).length) return fail('RHYTHM_TIME_REMAP_UNSUPPORTED', BEATS.remap);
    const { rate, tl, src, lo, hi } = clock(t.item), visible: Rhythm = { ...found.rhythm, beats: found.rhythm.beats.filter(([s]) => s >= lo && s < hi) };
    const moves = snapCuts(input.cuts.map(src), visible, input.tolerance * rate, input.subdivisionsPerBeat)
      .map(m => ({ index: m.index, from: input.cuts[m.index], to: tl(m.to), delta: r6(tl(m.to) - input.cuts[m.index]) }));
    return { success: true, data: { moves } };
  } catch (e) {
    const err = e as { code?: string; message?: string };
    return fail(err?.code ?? 'INVALID_ANALYSIS_INPUT', err?.message ?? String(e));
  }
}
async function beats(ctx: DetailsContext, ids: string[], input: Record<string, unknown>): Promise<Result> {
  const o = beatOptions(input);
  if ('success' in o) return o;
  const out = new Map<string, BeatsOutcome>();
  // One source at a time: each may decode a whole file.
  for (const id of ids) { const t = await resolve(ctx, id); out.set(id, isReason(t) ? { reason: t, soft: false } : await beatsOf(ctx, t, o)); }
  if (ids.length === 1) {
    const r = out.get(ids[0])!;
    return 'beats' in r ? { success: true, data: { beats: r.beats } } : r.soft ? { success: true, data: { beats: null, noBeats: r.reason.error } } : r.reason;
  }
  const beatsBySource: Record<string, unknown> = {}, unavailable: Record<string, Reason> = {};
  for (const [id, r] of out) if ('beats' in r) beatsBySource[id] = r.beats; else unavailable[id] = r.reason;
  const hardReason = [...out.values()].some(r => 'reason' in r && !r.soft);
  if (!Object.keys(beatsBySource).length && hardReason) return { success: false, code: 'BEATS_UNAVAILABLE', error: Object.values(unavailable).map(r => r.error).join(' '), unavailable };
  return { success: true, data: { beatsBySource, ...(Object.keys(unavailable).length ? { unavailable } : {}) } };
}

const KNOWN = new Set(['general', 'analysis', 'transcript', 'keyframes', 'masks', 'effects']);
/** viewItemDetails. `onKeyframesRead` / `onMasksRead` / `onEffectsRead` are called for each returned target whose
 *  `keyframes` / `masks` / `effects` block was included (T18a R3). Source previews go out as the result's `content`. */
export async function viewItemDetails(ctx: DetailsContext, input: Record<string, unknown> = {}, onKeyframesRead: (itemId: string) => void = () => {},
  onMasksRead: (itemId: string) => void = () => {}, onEffectsRead: (itemId: string) => void = () => {}): Promise<Result> {
  const ids = [...new Set([...list(input.itemId, input.itemIds), ...list(input.assetId, input.assetIds)])];
  if (!ids.length) return invalid(MESSAGES.noIds);
  const include = new Set(words(input.include));
  if (include.has('beats')) return beats(ctx, ids, input); // beats-only; other include values are ignored
  if (![...include].some(w => KNOWN.has(w))) include.add('general');
  const opts = options(input);
  if ('success' in opts) return opts;
  const o: Options = { ...opts, budget: { left: IMAGE_BUDGET } }, reads: Reads = { keyframes: [], masks: [], effects: [] }, shown: Shown[] = [], results: Result[] = [];
  for (const id of ids) { const t = await resolve(ctx, id); results.push(isReason(t) ? { id, ...t } : { id, success: true, data: await details(ctx, t, include, reads, o, shown) }); }
  reads.keyframes.forEach(onKeyframesRead);
  reads.masks.forEach(onMasksRead);
  reads.effects.forEach(onEffectsRead);
  let out: Result;
  if (ids.length === 1) { const { id: _, ...only } = results[0]; out = only.success ? { success: true, data: only.data } : only as Result; }
  else out = { success: true, message: `Batch: ${results.filter(r => r.success).length}/${ids.length} items`, data: { results } };
  if (out.success && shown.some(s => s.entries.some(e => e.image))) { out._completeSourcePreviewContent = true; out.content = orderedContent(out, shown); }
  return out;
}
