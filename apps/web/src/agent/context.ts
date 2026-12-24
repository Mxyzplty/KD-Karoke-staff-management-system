// SPDX-License-Identifier: AGPL-3.0-only
// The `context` tool (agent tool results §2 `context`): layout L (light overview), C (content with `types`) and S (details
// without content). `readContext` is synchronous: layout L reads the document only; C and S also read the stored rows the
// caller hands in (`Loaded`). `contextTool` is the tool call: it loads those rows for the in-scope media items, then projects.
// Layout L repeats parity/g01.ts `contextL` (that module reads files, so the web bundle cannot import it).
import type { ProjectDocument, RecordData, Asset } from '../store/model';
import type { ProjectStore } from '../store/database';
import type { RhythmRow, TranscriptRow } from '../analysis/service';
import type { Rhythm, VisualAnalysis } from '../analysis/types';
import { importTranscript, placement, speechSections, transcriptDetail } from '../analysis/read';
import { sourceUnavailable, stillAdding, processingNote } from '../analysis/details';
import { wordsOf } from '../captions/model';
import { maskViews } from '../masks/tools';
import { masksOf } from '../masks/model';
import { itemFamily } from '../text/style';
import { agentEffects, effectsBlock } from '../timeline/effects';
import { cellsOf } from '../timeline/layouts';
import { isCaption, itemsOn, span, stack } from '../timeline/model';
import { keyframesBlock, prop, rateOf, remapKeyframes, staticValue } from '../timeline/properties';
import { groupSummary, trackSummary } from '../timeline/tracks';
import { layerEntries } from '../editor/geometry';
import type { ToolResult } from './protocol';

type Rec = Record<string, unknown>;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const TYPES = ['video', 'image', 'audio', 'text', 'caption', 'shape', 'motionGraphic', 'layout'];
const DETAIL = ['transcript', 'transcript_words', 'effects', 'keyframes', 'masks'];
const VISUAL = new Set(['video', 'image', 'motionGraphic', 'layout']);
export const TEXT_COLLAPSE = 80;
export const CAPTION_GAP_S = 1.5;
/** A visual item starting within this many s of the running end is a CUT (results §2 narrative). */
export const CUT_TOLERANCE_S = 0.05;
export const SUMMARY_CHARS = 80;
/** Caption style keys that move to the track's `sharedStyle` when every listed caption has the same value. */
export const SHARED_STYLE_KEYS = ['renderMode', 'fontFamily', 'fontSize', 'color', 'backgroundColor', 'textAlign', 'textTransform', 'fontWeight', 'fontStyle'];

// Fixed hints. Xapp's exact sentences are not stored (results §2 `context`: "<fixed hint>"), so these are Cutframe wording.
export const HINTS = {
  tracks: 'Tracks are keyed by persistent track id and listed top to bottom (layerIndex 0 draws on top). Empty tracks are included.',
  textOverflow: `More than ${TEXT_COLLAPSE} text items are in scope, so text tracks show only their item count. Pass startSeconds and endSeconds to list a shorter window.`,
  captionNote: 'Caption tracks show only their time ranges. Pass types: "caption" (optionally with startSeconds and endSeconds) to list the caption items.',
  note: 'include "content" without types returns this light overview. Pass types (for example "video,audio") with include "content" to list item content.',
  coords: 'Positions and sizes are canvas px: x from the left edge, y from the top edge. layerIndex 0 draws on top. Times are timeline seconds.',
  keyframeNote: 'Keyframe times are absolute timeline seconds (not relative to the item start).',
  transcriptNote: 'Transcript times are timeline seconds. Speech sections mark pauses longer than 1 s. For word times use include "transcript_words" with startSeconds and endSeconds.',
  excluded: 'Effects parameters, crop, advanced text styling and full transforms are left out here. viewItemDetails has them.',
};
export const WORDS_ERROR = 'transcript_words requires startSeconds and endSeconds. Use include: "transcript" for sentence-level across the full timeline.';

/** The stored rows layouts C and S read, keyed by stored asset id (an item's `metadata.assetId`). */
export type Loaded = {
  assets?: Map<string, Asset>; analyses?: Map<string, VisualAnalysis>; transcripts?: Map<string, TranscriptRow>; rhythms?: Map<string, RhythmRow>;
  /** The project's agent id for a stored asset id; undefined when the asset is not (or no longer) in the project. */
  agentId?: (assetId: string) => string | undefined;
};
export type ContextDeps = { doc: ProjectDocument; asset: (id: string) => Asset | undefined; agentId?: (assetId: string) => string | undefined; store: Pick<ProjectStore, 'row'> };
export type ScopeRead = (scope: 'keyframes' | 'effects' | 'masks', itemId: string) => void;

/** CSV string or array → trimmed, non-empty words. */
const words = (v: unknown): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).map(w => String(w).trim()).filter(Boolean);
const itemType = (i: RecordData): string => isCaption(i) ? 'caption' : String(i.type);
const canonicalType = (t: string) => TYPES.find(k => k.toLowerCase() === t.toLowerCase()) ?? t.toLowerCase();
const captionRanges = (items: { start: number; end: number }[]) => items.reduce<{ start: number; end: number }[]>((out, i) => {
  const last = out[out.length - 1];
  if (last && i.start - last.end <= CAPTION_GAP_S + 1e-9) last.end = Math.max(last.end, i.end); else out.push({ start: i.start, end: i.end });
  return out;
}, []);
const assetIdOf = (i: RecordData) => typeof i.metadata?.assetId === 'string' ? i.metadata.assetId as string : undefined;
const cut = (s: string, n: number) => s.length > n ? `${s.slice(0, n)}...` : s;

type Query = { include: Set<string>; types?: Set<string>; windowed: boolean; start?: number; end?: number; layout: 'L' | 'C' | 'S'; details: string[] };
function parse(input: Rec): Query | ToolResult {
  const include = new Set(words(input.include).map(w => w.toLowerCase()).map(w => w === 'basic' ? 'content' : w));
  const typeList = words(input.types).map(canonicalType), types = typeList.length ? new Set(typeList) : undefined;
  const start = input.startSeconds, end = input.endSeconds, windowed = typeof start === 'number' && typeof end === 'number';
  // Lane G ruling (results §4 l.1610): a handler failure with Xapp's text, not a schema refusal; the code is ours.
  if (include.has('transcript_words') && !windowed) return { success: false, code: 'TIME_TARGET_REQUIRED', error: WORDS_ERROR };
  const content = include.has('content'), details = DETAIL.filter(w => include.has(w));
  const layout = include.has('timing') || (!content && !details.length) || (content && !types) ? 'L' : content ? 'C' : 'S';
  return { include, types, windowed, start: windowed ? start as number : undefined, end: windowed ? end as number : undefined, layout, details };
}
const scope = (doc: ProjectDocument, q: Query) => {
  const inWindow = (i: RecordData) => !q.windowed || (i.display.from / 1000 < q.end! && i.display.to / 1000 > q.start!);
  const order = [...stack(doc)].reverse();
  const scoped = new Map(order.map(id => [id, itemsOn(doc, id).filter(inWindow)]));
  const listed = new Map(order.map(id => [id, scoped.get(id)!.filter(i => !q.types || q.types.has(itemType(i)))]));
  return { order, scoped, listed };
};

/** `context` → `{success:true, data}` in layout L, C or S, or the documented refusal. Sync: C and S read only `loaded`. */
export function readContext(doc: ProjectDocument, input: Rec = {}, loaded: Loaded = {}): ToolResult {
  const q = parse(input);
  if ('success' in q) return q;
  return q.layout === 'L' ? light(doc, q, loaded) : rich(doc, q, loaded).result;
}

/** The tool call: loads the stored rows for the in-scope media items (layouts C and S), projects, and on success reports
 *  every item id in the result for each of keyframes / effects / masks in `include` (results §2 header, T18a R3). */
export async function contextTool(ctx: ContextDeps, input: Rec = {}, onScopeRead: ScopeRead = () => {}): Promise<ToolResult> {
  const q = parse(input);
  if ('success' in q) return q;
  const loaded = await load(ctx, q);
  if (q.layout === 'L') return light(ctx.doc, q, loaded);
  const { result, shown } = rich(ctx.doc, q, loaded);
  if (result.success) for (const s of ['keyframes', 'effects', 'masks'] as const) if (q.include.has(s)) shown.forEach(id => onScopeRead(s, id));
  return result;
}
async function load(ctx: ContextDeps, q: Query): Promise<Loaded> {
  const out: Required<Omit<Loaded, 'agentId'>> & Loaded = { assets: new Map(), analyses: new Map(), transcripts: new Map(), rhythms: new Map(), agentId: ctx.agentId };
  const transcripts = q.layout === 'C' || q.include.has('transcript') || q.include.has('transcript_words'), rows = q.layout !== 'S';
  const listed = [...scope(ctx.doc, q).listed.values()].flat().filter(i => ['video', 'image', 'audio'].includes(i.type));
  const ids = new Map(listed.flatMap(i => { const a = assetIdOf(i); return a ? [[a, i.type] as const] : []; }));
  for (const [id, type] of ids) {
    const index = ctx.asset(id), stored = index ? await ctx.store.row<Asset>('assets', index.id) ?? index : undefined;
    if (!stored) continue;
    out.assets.set(id, stored);
    if (rows && type !== 'audio') { const a = await ctx.store.row<{ analysis: VisualAnalysis }>('analyses', stored.id); if (a?.analysis) out.analyses.set(id, a.analysis); }
    if (transcripts && type !== 'image') { const t = await ctx.store.row<TranscriptRow>('transcripts', stored.id); if (t) out.transcripts.set(id, t); }
    if (rows && type === 'audio') { const r = await ctx.store.row<RhythmRow>('rhythms', stored.id); if (r) out.rhythms.set(id, r); }
  }
  return out;
}

// ---- Layout L
function light(doc: ProjectDocument, q: Query, loaded: Loaded = {}): ToolResult {
  const { order, scoped, listed } = scope(doc, q), types = q.types, content = q.include.has('content');
  const textCount = [...listed.values()].flat().filter(i => itemType(i) === 'text').length, textOverflow = textCount > TEXT_COLLAPSE;
  let captionsCollapsed = false;
  const tracks: Rec = {};
  for (const id of order) {
    const row = trackRow(doc, id), all = scoped.get(id)!, kept = listed.get(id)!, s = row.kind;
    const items = kept.map(i => ({ id: i.id, start: r3(i.display.from / 1000), end: r3(i.display.to / 1000), ...lightExtras(i, loaded) }));
    if (types && all.length && !kept.length) Object.assign(row, { itemCount: all.length, filtered: true });
    else if (s === 'caption' && items.length && !types?.has('caption')) { Object.assign(row, { itemCount: items.length, collapsed: true, ranges: captionRanges(items) }); captionsCollapsed = true; }
    else if (textOverflow && kept.length && kept.every(i => itemType(i) === 'text')) Object.assign(row, { type: 'text', itemCount: kept.length, collapsed: true });
    else {
      row.items = items;
      const dropped = all.filter(i => !kept.includes(i));
      if (dropped.length) Object.assign(row, { filteredItemCount: dropped.length, filteredTypes: [...new Set(dropped.map(itemType))] });
    }
    tracks[id] = row;
  }
  const data: Rec = { _tracks: HINTS.tracks, ...frame(doc), tracks, layerOrder: layerOrder(doc), groups: groups(doc) };
  if (textOverflow) data._textOverflow = HINTS.textOverflow;
  if (captionsCollapsed) data._captionNote = HINTS.captionNote;
  if (content && !types) data._note = HINTS.note;
  const m = markers(doc);
  if (m.length) data.markers = m;
  return { success: true, data };
}
/** TrackL item extras from the loaded rows (results §2 l.458–461): `label` (video: the visible segment lines, else the
 *  summary; image: the summary; cut to 50 chars + "...") and audio `rhythm`. `audioClass` is not served: Cutframe stores no
 *  class tags. Nothing is added without rows, so the document-only read stays as it was. */
export const LABEL_CHARS = 50;
function lightExtras(i: RecordData, loaded: Loaded): Rec {
  const id = assetIdOf(i);
  if (!id || isCaption(i)) return {};
  const analysis = loaded.analyses?.get(id), rhythm = loaded.rhythms?.get(id)?.analysis?.stored;
  if (i.type === 'audio') return rhythm ? { rhythm: itemRhythm(i, rhythm) } : {};
  const lines = i.type === 'video' ? visibleSegments(i, analysis).map(s => s.line).join(' ') : '', label = lines || analysis?.summary;
  return label ? { label: cut(label, LABEL_CHARS) } : {};
}
const frame = (doc: ProjectDocument) => ({ duration: r3(doc.duration / 1000), fps: doc.fps, canvasSize: { width: doc.size.width, height: doc.size.height } });
const layerOrder = (doc: ProjectDocument) => layerEntries(doc).map(e => ({ id: e.id, type: e.type }));
function groups(doc: ProjectDocument): Rec {
  const out: Rec = {};
  for (const id of Object.keys(doc.groups)) { const g = groupSummary(doc, id); out[id] = { name: g.name, hidden: g.hidden, locked: g.locked, trackIds: g.trackIds, bounds: g.bounds }; }
  return out;
}
const markers = (doc: ProjectDocument) => doc.markers.filter(m => m.timeMs >= 0).sort((a, b) => a.timeMs - b.timeMs).map(m => ({ time: r3(m.timeMs / 1000), ...(m.label ? { label: m.label } : {}) }));
function trackRow(doc: ProjectDocument, id: string): Rec {
  const s = trackSummary(doc, id);
  return { name: s.name, kind: s.kind, order: s.order, layerIndex: s.layerIndex, ...(s.layer ? { layer: s.layer } : {}), muted: s.muted, solo: s.solo, locked: s.locked, hidden: s.hidden, volume: s.volume, type: s.kind };
}

// ---- Layouts C and S
type Built = { result: ToolResult; shown: string[] };
function rich(doc: ProjectDocument, q: Query, loaded: Loaded): Built {
  const { order, scoped, listed } = scope(doc, q), all = [...listed.values()].flat().sort((a, b) => a.display.from - b.display.from);
  const head: Rec = { _coords: HINTS.coords, ...frame(doc), layerOrder: layerOrder(doc), groups: groups(doc) };
  const m = markers(doc);
  if (q.layout === 'S') {
    if (m.length && q.include.has('markers')) head.markers = m;
    if (q.include.has('transcript') && !q.include.has('transcript_words')) head._transcriptNote = HINTS.transcriptNote;
    if (q.include.has('keyframes')) head._keyframeNote = HINTS.keyframeNote;
    const items = all.flatMap(i => { const d = detailsOf(doc, i, q, loaded, false); return Object.keys(d).length ? [{ id: i.id, type: itemType(i), ...d }] : []; });
    return { result: { success: true, data: { ...head, items } }, shown: items.map(i => i.id) };
  }
  if (m.length) head.markers = m;
  const content = new Map(all.map(i => [i, contentOf(doc, i, q, loaded)]));
  head.narrative = narrative(doc, all, content);
  if (q.include.has('keyframes')) head._keyframeNote = HINTS.keyframeNote;
  const tracks: Rec = {};
  for (const id of order) {
    const row = trackRow(doc, id), every = scoped.get(id)!, kept = listed.get(id)!;
    if (q.types && every.length && !kept.length) { tracks[id] = { ...row, itemCount: every.length, filtered: true }; continue; }
    if (kept.length) row.type = itemType(kept[0]);
    const captions = kept.filter(isCaption), shared = sharedStyle(captions);
    if (shared) row.sharedStyle = shared;
    row.items = kept.map(i => itemC(doc, i, q, loaded, content.get(i)!, shared));
    const dropped = every.filter(i => !kept.includes(i));
    if (dropped.length) Object.assign(row, { filteredItemCount: dropped.length, filteredTypes: [...new Set(dropped.map(itemType))] });
    tracks[id] = row;
  }
  return { result: { success: true, data: { ...head, tracks, excludedDetails: { note: HINTS.excluded } } }, shown: all.map(i => i.id) };
}

/** ItemC (results §2 layout C). */
function itemC(doc: ProjectDocument, i: RecordData, q: Query, loaded: Loaded, content: Rec, shared: Rec | undefined): Rec {
  const type = itemType(i), out: Rec = { id: i.id, start: r3(i.display.from / 1000), end: r3(i.display.to / 1000) };
  if (i.trim && type !== 'caption') out.source_trim = { start: r3(i.trim.from / 1000), end: r3(i.trim.to / 1000) };
  const id = assetIdOf(i), asset = id ? loaded.assets?.get(id) : undefined, src = asset?.durationMs ?? (typeof i.sourceDuration === 'number' && i.sourceDuration > 0 ? i.sourceDuration : null);
  if (src) out.srcDur = r3(src / 1000);
  if (type !== 'audio' && type !== 'caption') {
    const v = (k: string) => Number(staticValue(i, k) ?? 0), scale = Number(staticValue(i, 'scale') ?? 1);
    out.pos = { x: v('positionX'), y: v('positionY') };
    const w = v('width') || (type === 'motionGraphic' ? doc.size.width : 0), h = v('height') || (type === 'motionGraphic' ? doc.size.height : 0);
    out.size = { w: r3(w * scale), h: r3(h * scale) };
  }
  const kf = keyframesBlock(i).keyframes;
  if (kf) Object.assign(out, { hasKf: true, keyframes: { kf: Object.fromEntries(Object.entries(kf).map(([k, p]) => [k, p.keyframeCount])) } });
  const masks = type === 'video' || type === 'image' ? masksOf(i) : [];
  if (masks.length) {
    const smart = masks.filter(mk => mk.source === 'smart' || mk.raster).length, path = masks.length - smart;
    Object.assign(out, { hasMasks: true, masks: { ...(path ? { path } : {}), ...(smart ? { smart } : {}) } });
  }
  const fx = agentEffects(i);
  if (fx.length) Object.assign(out, { hasEffects: true, effects: fx.map(e => ({ id: e.agentId, enabled: e.entry.enabled !== false })) });
  out.content = shared ? Object.fromEntries(Object.entries(content).filter(([k]) => !(k in shared))) : content;
  if (i.type === 'layout') {
    out.layoutType = i.details?.layoutType;
    out.cells = cellsOf(i).map((c, index) => {
      const a = c.source?.assetId, agent = a ? loaded.agentId?.(a) ?? a : undefined;
      return { index, id: c.id, hasContent: !!c.source?.url, ...(c.source ? { sourceType: c.source.type } : {}), ...(agent ? { assetId: agent } : {}), fillMode: c.fillMode,
        ...(c.source?.type === 'video' ? { volume: c.volume } : {}), ...(c.source?.trim ? { trim: { from: r3(c.source.trim.from / 1000), to: r3(c.source.trim.to / 1000) } } : {}) };
    });
  }
  const d = detailsOf(doc, i, q, loaded, true);
  if (d.transcript) out.transcriptDetail = d.transcript;
  if (d.effects) out.effectsDetail = d.effects;
  if (d.keyframes) out.keyframesDetail = d.keyframes;
  if (d.masks) out.masksDetail = d.masks;
  return out;
}

/** The requested detail objects an item has data for (results §2 "Detail objects"). In layout C with sentence-level
 *  `transcript` and speech sections, the transcript detail keeps only `speechSections`. */
function detailsOf(doc: ProjectDocument, i: RecordData, q: Query, loaded: Loaded, inC: boolean): Rec {
  const out: Rec = { }, words = q.include.has('transcript_words');
  if ((words || q.include.has('transcript')) && (i.type === 'video' || i.type === 'audio') && Number(staticValue(i, 'volume') ?? 1) !== 0) {
    const t = transcriptOf(i, loaded);
    const d = t && transcriptDetail({ id: i.id, type: i.type, startMs: i.display.from, endMs: i.display.to }, t, placementOf(i), { words, from: q.start, to: q.end });
    if (d) out.transcript = inC && !words && d.speechSections ? { id: d.id, type: d.type, timelineStart: d.timelineStart, timelineEnd: d.timelineEnd, speechSections: d.speechSections } : d;
  }
  if (q.include.has('effects')) { const e = effectsBlock(i).effects; if (e) out.effects = e; }
  if (q.include.has('keyframes')) { const k = keyframesBlock(i).keyframes; if (k) out.keyframes = k; }
  if (q.include.has('masks')) { const mk = maskViews(doc, i); if (mk) out.masks = mk; }
  return out;
}
const placementOf = (i: RecordData) => placement(i.display.from, i.trim ?? { from: 0, to: span(i) * rateOf(i) }, rateOf(i));
const transcriptOf = (i: RecordData, loaded: Loaded) => { const id = assetIdOf(i), row = id ? loaded.transcripts?.get(id) : undefined; return row ? importTranscript(row.transcript) : null; };

// ---- Per-type content (results §2 "Per-type content")
function contentOf(doc: ProjectDocument, i: RecordData, q: Query, loaded: Loaded): Rec {
  const type = itemType(i), id = assetIdOf(i), asset = id ? loaded.assets?.get(id) : undefined, analysis = id ? loaded.analyses?.get(id) : undefined;
  const transcriptAsked = q.include.has('transcript') || q.include.has('transcript_words');
  let out: Rec;
  switch (type) {
    case 'video': {
      const visible = visibleSegments(i, analysis), hasAudio = asset?.media ? !!asset.media.audio : true;
      const summary = visible.length ? visible.map(s => s.line).join(' ') : analysis?.summary || (asset ? `Video: ${asset.name.slice(0, 30)}` : 'Video item');
      out = { summary, hasAudio, ...(hasAudio ? { volume: Number(staticValue(i, 'volume') ?? 1) } : {}), ...(remapKeyframes(i).length ? { timeRemapped: true } : {}) };
      Object.assign(out, speech(i, loaded, transcriptAsked));
      if (transcriptAsked && visible.length) out.segments = segmentsWithNotes(i, analysis!, visible);
      break;
    }
    case 'audio': {
      const authored = typeof i.metadata?.summary === 'string' && i.metadata.summary ? i.metadata.summary as string : undefined, row = id ? loaded.transcripts?.get(id) : undefined;
      out = { audioType: audioType(authored, row), volume: Number(staticValue(i, 'volume') ?? 1), ...(authored ? { summary: authored, summarySource: 'authored' } : {}) };
      const rhythm = id ? loaded.rhythms?.get(id)?.analysis?.stored : undefined;
      if (rhythm) out.rhythm = itemRhythm(i, rhythm);
      Object.assign(out, speech(i, loaded, transcriptAsked));
      break;
    }
    case 'image': out = { description: analysis?.summary || (asset ? `Image: ${asset.name.slice(0, 30)}` : 'Image item') }; break;
    case 'text': {
      const s = (k: string) => styleValue(i, k), align = s('textAlign'), bg = s('backgroundColor');
      out = { text: String(i.details?.text ?? ''), fontFamily: itemFamily(i) || 'Arial', fontWeight: String(s('fontWeight') ?? 'normal'), fontSize: Number(s('fontSize') ?? 16), color: String(s('color') ?? '#000000'),
        ...(i.details?.fontFamilyDisplay ? { fontFamilyDisplay: i.details.fontFamilyDisplay } : {}), ...(align && align !== 'left' ? { textAlign: align } : {}), ...(bg && bg !== 'transparent' ? { backgroundColor: bg } : {}) };
      break;
    }
    case 'caption': {
      const family = itemFamily(i);
      out = { text: String(i.details?.text ?? ''), renderMode: typeof i.details?.renderMode === 'string' ? i.details.renderMode : 'default', wordCount: wordsOf(i).length,
        ...(family ? { fontFamily: family } : {}), fontSize: Number(styleValue(i, 'fontSize') ?? 65), color: String(styleValue(i, 'color') ?? '#ffffff') };
      break;
    }
    case 'shape': {
      const v = (k: string) => staticValue(i, k), shapeType = String(i.metadata?.shapeType ?? i.details?.shapeType ?? 'custom');
      out = { shapeType, fill: { color: v('fillColor'), opacity: v('fillOpacity') }, stroke: { color: v('strokeColor'), width: v('strokeWidth'), opacity: v('strokeOpacity') },
        dimensions: { width: v('width'), height: v('height') }, transform: { opacity: v('opacity'), scale: v('scale'), rotation: v('rotation'), positionX: v('positionX'), positionY: v('positionY') },
        pointCount: shapeType === 'custom' && Array.isArray(i.details?.points) ? i.details.points.length : 0 };
      break;
    }
    case 'motionGraphic': {
      const summary = typeof i.metadata?.summary === 'string' ? i.metadata.summary : undefined, length = typeof i.sourceDuration === 'number' && i.sourceDuration > 0 ? i.sourceDuration : span(i);
      // Cutframe note (results §2): seconds everywhere, so `duration` is a number in s (Xapp: the string "<n>ms").
      out = { ...(i.metadata?.preset ? { preset: i.metadata.preset } : {}), ...(summary ? { summary } : {}), format: 'code', duration: r3(length / 1000), rawSizes: { codeLength: String(i.details?.code ?? '').length } };
      break;
    }
    case 'layout': {
      const cells = cellsOf(i);
      out = { summary: `${i.details?.layoutType} (${cells.length} cells)`, layoutType: i.details?.layoutType, cellCount: cells.length,
        // Cutframe note: trimFrom / trimTo in s (Xapp: ms here).
        cells: cells.map((c, index) => ({ index, hasContent: !!c.source?.url, ...(c.source ? { sourceType: c.source.type } : {}), fillMode: c.fillMode,
          ...(c.source?.type === 'video' ? { volume: c.volume } : {}), ...(c.source?.trim ? { trimFrom: r3(c.source.trim.from / 1000), trimTo: r3(c.source.trim.to / 1000) } : {}) })) };
      break;
    }
    default: out = {};
  }
  return { ...out, ...overlay(i, asset, loaded) };
}
/** A style value as stored: the property's static value, else the details field. */
const styleValue = (i: RecordData, k: string) => prop(i, k)?.defaultValue ?? i.details?.[k];
/** Asset status overlays (results §2): still adding, unavailable (missing or removed from the project), processing. */
function overlay(i: RecordData, asset: Asset | undefined, loaded: Loaded): Rec {
  const id = assetIdOf(i);
  if (!id || !['video', 'image', 'audio'].includes(i.type) || !loaded.assets) return {};
  if (!asset || asset.last_error_code === 'OBJECT_MISSING' || (loaded.agentId && loaded.agentId(asset.id) === undefined)) return { warning: 'SOURCE_ASSET_UNAVAILABLE', warningMessage: sourceUnavailable(i.id) };
  if (asset.processing_status === 'uploading') return { assetStillAdding: true, warning: 'SOURCE_STILL_ADDING', warningMessage: stillAdding(i.id) };
  return asset.processing_status === 'processing' ? { status: 'PROCESSING', note: processingNote(i.id) } : {};
}
/** Analysis segments inside the trim window, in timeline s ("[a.as-b.bs] description"). */
function visibleSegments(i: RecordData, analysis?: VisualAnalysis) {
  if (!analysis?.segments?.length) return [];
  const p = placementOf(i), f1 = (n: number) => (Math.round(n * 10) / 10).toFixed(1);
  return analysis.segments.filter(s => s.start < p.to && s.end > p.from).map(s => {
    const a = p.at(Math.max(s.start, p.from)), b = p.at(Math.min(s.end, p.to));
    return { a, b, description: s.description, line: `[${f1(a)}s-${f1(b)}s] ${s.description}` };
  });
}
function segmentsWithNotes(i: RecordData, analysis: VisualAnalysis, visible: ReturnType<typeof visibleSegments>): Rec[] {
  const p = placementOf(i), before = analysis.segments.filter(s => s.end <= p.from).length, after = analysis.segments.filter(s => s.start >= p.to).length;
  const t = (n: number) => `${r3(n).toFixed(3)}s`;
  return [...(before ? [{ note: `${before} source segment(s) before the trim are not on the timeline` }] : []),
    ...visible.map(s => ({ timespan: `${t(s.a)} - ${t(s.b)}`, description: s.description })),
    ...(after ? [{ note: `${after} source segment(s) after the trim are not on the timeline` }] : [])];
}
/** `speechSections` always (when there is speech), and with a transcript category the full `transcript` text when there
 *  are no sections. */
function speech(i: RecordData, loaded: Loaded, transcriptAsked: boolean): Rec {
  const t = transcriptOf(i, loaded), d = t && transcriptDetail({ id: i.id, type: i.type, startMs: i.display.from, endMs: i.display.to }, t, placementOf(i));
  if (!d) return {};
  const sections = speechSections(d.segments);
  return sections ? { speechSections: sections } : transcriptAsked ? { transcript: d.transcript } : {};
}
/** Cutframe reading of "guessed from the summary wording": the authored summary's words, else the transcript row (music
 *  flag → background_music, speech → voiceover); default sound_effect. */
function audioType(summary: string | undefined, row: TranscriptRow | undefined): string {
  if (summary && /\b(music|song|beat|instrumental|melody|soundtrack)/i.test(summary)) return 'background_music';
  if (summary && /\b(voice|speech|speak|narrat|talk|dialog|interview)/i.test(summary)) return 'voiceover';
  if (summary) return 'sound_effect';
  if (row?.music) return 'background_music';
  return row?.transcript && importTranscript(row.transcript)?.segments.length ? 'voiceover' : 'sound_effect';
}
/** An audio item's `{bpm, firstDownbeat}` on the timeline (bpm scaled by the rate; null when none is visible). */
function itemRhythm(i: RecordData, r: Rhythm) {
  const rate = rateOf(i), p = placementOf(i), down = r.downbeats.find(([t]) => t >= p.from && t < p.to);
  return { bpm: r.bpm === null ? null : r3(r.bpm * rate), firstDownbeat: down ? r3(p.at(down[0])) : null };
}
/** The caption style keys every listed caption shares (results §2 `sharedStyle`); undefined when none. */
function sharedStyle(captions: RecordData[]): Rec | undefined {
  if (!captions.length) return undefined;
  const value = (i: RecordData, k: string) => k === 'renderMode' ? (typeof i.details?.renderMode === 'string' ? i.details.renderMode : 'default')
    : k === 'fontFamily' ? itemFamily(i) || undefined : k === 'fontSize' ? Number(styleValue(i, k) ?? 65) : k === 'color' ? String(styleValue(i, k) ?? '#ffffff') : styleValue(i, k);
  const out: Rec = {};
  for (const k of SHARED_STYLE_KEYS) {
    const first = value(captions[0], k);
    if (first !== undefined && captions.every(c => JSON.stringify(value(c, k)) === JSON.stringify(first))) out[k] = first;
  }
  return Object.keys(out).length ? out : undefined;
}

/** The narrative lines (results §2 layout C): header, audio lines, visual lines, pacing. */
function narrative(doc: ProjectDocument, items: RecordData[], content: Map<RecordData, Rec>): string[] {
  const text = items.filter(i => itemType(i) === 'text').length;
  const out = [`Timeline: ${r3(doc.duration / 1000)}s, ${doc.size.width}x${doc.size.height}, ${doc.tracks.length} tracks${text ? ` (${text} text items in tracks only)` : ''}`];
  for (const i of items.filter(i => i.type === 'audio')) {
    const c = content.get(i)!;
    out.push(`Audio: ${i.id} ${c.audioType} (${r3(i.display.from / 1000)}s-${r3(i.display.to / 1000)}s, vol ${c.volume})`);
  }
  const visual = items.filter(i => VISUAL.has(i.type));
  let end = -Infinity;
  visual.forEach((i, n) => {
    const at = i.display.from / 1000, c = content.get(i)!, summary = String(c.summary ?? c.description ?? '');
    const how = n === 0 ? 'OPENS' : Math.abs(at - end) <= CUT_TOLERANCE_S ? 'CUT →' : at < end ? 'OVERLAPS →' : `(${r3(at - end)}s gap) →`;
    out.push(`${r3(at)}s: ${how} ${i.id} (${r3(span(i) / 1000)}s)${summary ? ` — ${cut(summary, SUMMARY_CHARS)}` : ''}`);
    end = Math.max(end, i.display.to / 1000);
  });
  if (visual.length > 5) {
    const lengths = visual.map(i => span(i) / 1000);
    out.push(`Pacing: ${visual.length} visual cuts, avg ${r3(lengths.reduce((a, b) => a + b, 0) / lengths.length)}s (range ${r3(Math.min(...lengths))}s-${r3(Math.max(...lengths))}s)`);
  }
  return out;
}
