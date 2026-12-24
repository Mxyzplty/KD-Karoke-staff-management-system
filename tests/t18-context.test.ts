// SPDX-License-Identifier: AGPL-3.0-only
// T18 (U7): `context` layouts C and S (agent tool results §2 `context` l.419–540; contracts §2 `context`, §3i item 59; results §4 table row
// "context: a mode without its required parameter"), the layout fields for layouts (T07 notes l.86), masks (T12 notes l.316) and
// transcripts (T19 P6), and T18a request R3: every item whose keyframes / effects / masks block is returned marks that scope read, tested
// through the executor's stale-read gate. Layout L is tests/t18a-context.test.ts (unchanged). Expected values are written from the spec;
// the detail objects are the per-item blocks viewItemDetails already returns (keyframesBlock, effectsBlock, maskViews, transcriptDetail),
// which results l.509–513 says they are. Hint strings are Cutframe wording: compared by reference to HINTS.
import { describe, expect, it } from 'vitest';
import { contextTool, HINTS, readContext } from '../apps/web/src/agent/context';
import type { Loaded } from '../apps/web/src/agent/context';
import { Executor } from '../apps/web/src/agent/executor';
import type { Call } from '../apps/web/src/agent/executor';
import { maskViews } from '../apps/web/src/masks/tools';
import { effectsBlock } from '../apps/web/src/timeline/effects';
import { createEditor } from '../apps/web/src/timeline/harness';
import { keyframesBlock } from '../apps/web/src/timeline/properties';
import type { RhythmRow, TranscriptRow } from '../apps/web/src/analysis/service';
import type { Rhythm, Transcript, VisualAnalysis } from '../apps/web/src/analysis/types';
import type { Asset, ProjectDocument } from '../apps/web/src/store/model';
import { build, fixture, itemOf, mkItem, mkTrack, video } from './t03-fixtures';

type Rec = Record<string, any>;
const data = (doc: ProjectDocument, input: Rec = {}, loaded?: Loaded) => {
  const r = readContext(doc, input, loaded);
  if (!r.success) throw Error(`context failed: ${JSON.stringify(r)}`);
  return r.data as Rec;
};
const itemsOf = (d: Rec) => Object.values(d.tracks as Rec).flatMap((t: Rec) => t.items ?? []) as Rec[];
const itemC = (d: Rec, id: string) => itemsOf(d).find(i => i.id === id)!;

/** v1 with keyframed opacity, a grayscale effect (keyframed amount) and a rectangle path mask; v2 plain; a1 audio. */
function rich() {
  const e = createEditor(fixture());
  expect(e.call('writeKeyframes', { itemId: 'v1', payload: { opacity: { replace: [{ time: 1, value: 1 }, { time: 3, value: 0.5 }] } } })).toMatchObject({ success: true });
  expect(e.call('writeEffects', { itemId: 'v1', add: [{ effectId: 'grayscale' }] })).toMatchObject({ success: true });
  expect(e.call('writeKeyframes', { itemId: 'v1', effectId: 'grayscale_1', payload: { amount: { replace: [{ time: 0, value: 0 }, { time: 2, value: 100 }] } } })).toMatchObject({ success: true });
  expect(e.call('createMask', { itemId: 'v1', timelineSeconds: 0, shape: 'rectangle', bounds: { width: 10, height: 10 } })).toMatchObject({ success: true });
  return e;
}

// ---- Stored rows (keyed by the stored asset id, item.metadata.assetId).
const asset = (id: string, type: string, name: string, durationMs: number | null): Asset =>
  ({ id, name, type, durationMs, processing_status: 'ready', last_error_code: null, recorded_at: null } as unknown as Asset);
const ANALYSIS: VisualAnalysis = { width: 1920, height: 1080, aspectRatio: 16 / 9, tags: [], summary: 'A walk through a market.',
  segments: [{ start: 0, end: 1, description: 'Seg zero market gate' }, { start: 2.5, end: 3.5, description: 'Seg one fruit stall' }, { start: 4.5, end: 5.5, description: 'Seg two fish counter' }, { start: 8, end: 9, description: 'Seg three exit' }] };
const word = (w: string, start: number, end: number) => ({ word: w, start, end, confidence: 1, speaker: 0 });
const TRANSCRIPT: Transcript = { language: 'en', languages: ['en'], total_duration: 8, segments: [
  { id: 0, start: 0.5, end: 1.5, text: 'Hello there.', speaker: 0, words: [word('Hello', 0.5, 0.9), word('there.', 1, 1.5)] },
  { id: 1, start: 3, end: 4, text: 'Second line.', speaker: 0, words: [word('Second', 3, 3.4), word('line.', 3.5, 4)] },
  { id: 2, start: 6, end: 7, text: 'Cut off later.', speaker: 0, words: [word('Cut', 6, 6.3), word('off', 6.4, 6.6), word('later.', 6.7, 7)] },
] } as unknown as Transcript;
const RHYTHM: Rhythm = { bpm: 120, averageBpm: 120, beats: [[0.5, 1], [1, 0.5]], downbeats: [[0.5, 1]], silences: [] };
const loaded = (): Loaded => ({
  assets: new Map([['asset-vid1', asset('asset-vid1', 'video', 'market-walk-with-a-very-long-file-name.mp4', 10000)], ['asset-aud1', asset('asset-aud1', 'audio', 'voice.wav', 8000)]]),
  analyses: new Map([['asset-vid1', ANALYSIS]]),
  transcripts: new Map([['asset-aud1', { id: 'asset-aud1', status: 'complete', transcript: TRANSCRIPT, created_at: '' } as TranscriptRow]]),
  rhythms: new Map([['asset-aud1', { id: 'asset-aud1', analysis: { stored: RHYTHM, tab: { bpm: 120, beats: RHYTHM.beats, onsets: [], silences: [], firstBeat: 0.5, tempoType: 'constant' } }, created_at: '' } as RhythmRow]]),
});

describe('t18 context: layout choice (results l.423–429; contracts §3i item 59; results §4 "a mode without its required parameter")', () => {
  it('content with types → layout C (no _tracks, has _coords, narrative, excludedDetails)', () => {
    const d = data(fixture(), { include: 'content', types: 'video' });
    expect(d).not.toHaveProperty('_tracks');
    expect(d._coords).toBe(HINTS.coords);
    expect(Array.isArray(d.narrative)).toBe(true);
    expect(d.excludedDetails).toEqual({ note: HINTS.excluded });
  });
  it('basic is an alias of content; include as an array works; types are case-insensitive', () => {
    const c = data(fixture(), { include: 'content', types: 'video' });
    expect(data(fixture(), { include: ['basic'], types: 'VIDEO' })).toEqual(c);
  });
  it('transcript / effects / keyframes / masks without content → layout S (items[], no tracks)', () => {
    for (const include of ['effects', 'keyframes', 'masks', 'transcript']) {
      const d = data(rich().doc, { include });
      expect(d, include).toHaveProperty('items'); expect(d, include).not.toHaveProperty('tracks'); expect(d._coords, include).toBe(HINTS.coords);
    }
  });
  it('timing forces layout L even with content, types and detail words', () => {
    const d = data(fixture(), { include: 'content,keyframes,timing', types: 'video' });
    expect(d._tracks).toBe(HINTS.tracks);
  });
  it('mode without its parameter (1): content without types falls back to the light overview with _note (Xapp success, results §4)', () => {
    const d = data(fixture(), { include: 'content' });
    expect(d._tracks).toBe(HINTS.tracks); expect(d._note).toBe(HINTS.note);
    expect(d).not.toHaveProperty('narrative');
  });
  // Lane G ruling: a handler failure (code-less in Xapp, results §4 l.1610), never INVALID_TOOL_INPUT; exact text waits on lane R F2.
  it('mode without its parameter (2): transcript_words without both bounds is a handler failure with our code and an error (results l.517, l.1610)', () => {
    for (const input of [{ include: 'transcript_words' }, { include: 'transcript_words', startSeconds: 1 }, { include: 'content,transcript_words', types: 'audio', endSeconds: 2 }]) {
      const r = readContext(fixture(), input) as { success: boolean; code?: string; error?: unknown };
      expect(r.success, JSON.stringify(input)).toBe(false);
      expect(['TIME_TARGET_REQUIRED', 'MISSING_PARAM']).toContain(r.code);
      expect(typeof r.error).toBe('string');
    }
  });
  it('the type list includes layout and caption (contracts §3i item 59)', () => {
    expect(itemsOf(data(fixture(), { include: 'content', types: 'caption' })).map(i => i.id)).toEqual(['c1', 'c2', 'c3']);
    expect(readContext(fixture(), { include: 'content', types: 'layout' })).toMatchObject({ success: true });
  });
});

describe('t18 context layout C (results l.465–504)', () => {
  it('key order: _coords, duration, fps, canvasSize, layerOrder, groups, markers?, narrative, _keyframeNote?, tracks, excludedDetails', () => {
    const doc = fixture();
    expect(Object.keys(data(doc, { include: 'content', types: 'video' }))).toEqual(['_coords', 'duration', 'fps', 'canvasSize', 'layerOrder', 'groups', 'narrative', 'tracks', 'excludedDetails']);
    const marked = { ...rich().doc, markers: [{ id: 'm1', timeMs: 500, label: 'Intro' }] } as ProjectDocument;
    const d = data(marked, { include: 'content,keyframes', types: 'video' });
    expect(Object.keys(d)).toEqual(['_coords', 'duration', 'fps', 'canvasSize', 'layerOrder', 'groups', 'markers', 'narrative', '_keyframeNote', 'tracks', 'excludedDetails']);
    expect(d.markers).toEqual([{ time: 0.5, label: 'Intro' }]); expect(d._keyframeNote).toBe(HINTS.keyframeNote);
  });
  it('shared values: duration (s), fps, canvasSize, layerOrder bottom-to-top, groups as in layout L', () => {
    const doc = fixture(), c = data(doc, { include: 'content', types: 'video' }), l = data(doc);
    for (const k of ['duration', 'fps', 'canvasSize', 'layerOrder', 'groups']) expect(c[k], k).toEqual(l[k]);
  });
  it('tracks: top-to-bottom, empty tracks kept, TrackL fields; type = the first listed item\'s type; items [] when nothing in scope', () => {
    const d = data(fixture(), { include: 'content', types: 'video,audio,text,caption' });
    expect(Object.keys(d.tracks)).toEqual(['C1', 'O1', 'V2', 'V1', 'A1']);
    expect(d.tracks.V1).toMatchObject({ name: 'V1', kind: 'video', order: 1, layerIndex: 3, muted: false, solo: false, locked: false, hidden: false, volume: 1, type: 'video' });
    expect(d.tracks.O1.type).toBe('text');
    expect(d.tracks.V2.items).toEqual([]);
    expect(d.tracks.V1.items.map((i: Rec) => i.id)).toEqual(['v1', 'v2', 'v3']);
  });
  it('types filter: a track that loses every item is {…, itemCount, filtered:true} without items', () => {
    const d = data(fixture(), { include: 'content', types: 'video' });
    expect(d.tracks.A1).toMatchObject({ itemCount: 1, filtered: true }); expect(d.tracks.A1).not.toHaveProperty('items');
  });
  it('time window: only items overlapping it (touching an edge does not count)', () => {
    const d = data(fixture(), { include: 'content', types: 'video', startSeconds: 4, endSeconds: 5 });
    expect(d.tracks.V1.items.map((i: Rec) => i.id)).toEqual(['v2']);
  });
  it('ItemC: id, start, end (s); source_trim for a trimmed item; srcDur from the source length', () => {
    const v2 = itemC(data(fixture(), { include: 'content', types: 'video' }), 'v2');
    expect(v2).toMatchObject({ id: 'v2', start: 4, end: 8, source_trim: { start: 2, end: 6 }, srcDur: 10 });
    expect(Object.keys(v2).slice(0, 3)).toEqual(['id', 'start', 'end']);
  });
  it('ItemC: pos and size for visual items, none for audio and captions', () => {
    const d = data(fixture(), { include: 'content', types: 'video,audio,caption' });
    expect(itemC(d, 'v1')).toHaveProperty('pos'); expect(itemC(d, 'v1')).toHaveProperty('size');
    for (const id of ['a1', 'c1']) { expect(itemC(d, id), id).not.toHaveProperty('pos'); expect(itemC(d, id), id).not.toHaveProperty('size'); }
  });
  it('ItemC flags and summaries: hasKf + keyframes {kf:{prop:count}}, hasEffects + effects [{id:"<effectId>_<n>", enabled}], hasMasks + masks {path:n}', () => {
    const v1 = itemC(data(rich().doc, { include: 'content', types: 'video' }), 'v1');
    expect(v1).toMatchObject({ hasKf: true, keyframes: { kf: { opacity: 2 } }, hasEffects: true, effects: [{ id: 'grayscale_1', enabled: true }], hasMasks: true, masks: { path: 1 } });
    const v2 = itemC(data(rich().doc, { include: 'content', types: 'video' }), 'v2');
    for (const k of ['hasKf', 'keyframes', 'hasEffects', 'effects', 'hasMasks', 'masks']) expect(v2, k).not.toHaveProperty(k);
  });
  it('detail objects only for the included categories: keyframesDetail, effectsDetail, masksDetail are the per-item blocks', () => {
    const e = rich(), v1 = itemOf(e.doc, 'v1');
    const d = itemC(data(e.doc, { include: 'content,keyframes,effects,masks', types: 'video' }), 'v1');
    expect(d.keyframesDetail).toEqual(keyframesBlock(v1).keyframes);
    expect(d.effectsDetail).toEqual(effectsBlock(v1).effects);
    expect(d.masksDetail).toEqual(maskViews(e.doc, v1));
    expect(d.effectsDetail[0]).toMatchObject({ effectId: 'grayscale_1', effectType: 'grayscale', enabled: true, order: 0 });
    const plain = itemC(data(e.doc, { include: 'content', types: 'video' }), 'v1');
    for (const k of ['keyframesDetail', 'effectsDetail', 'masksDetail', 'transcriptDetail']) expect(plain, k).not.toHaveProperty(k);
    expect(itemC(data(e.doc, { include: 'content,keyframes', types: 'video' }), 'v2')).not.toHaveProperty('keyframesDetail'); // no data
  });
  it('content: text {text, fontFamily "Arial", fontWeight (string), fontSize 16, color "#000000"}; textAlign / backgroundColor only when set', () => {
    const t1 = itemC(data(fixture(), { include: 'content', types: 'text' }), 't1');
    expect(t1.content).toMatchObject({ text: 'Hello', fontFamily: 'Arial', fontSize: 16, color: '#000000' });
    expect(typeof t1.content.fontWeight).toBe('string');
    expect(t1.content).not.toHaveProperty('textAlign'); expect(t1.content).not.toHaveProperty('backgroundColor');
  });
  it('content: captions {text, wordCount, …}; style keys identical on every caption move to the track\'s sharedStyle', () => {
    const cap = (id: string, from: number, text: string) => mkItem(id, 'C1', from, from + 1000, { type: 'caption', details: { text, words: text.split(' ').map((w, k) => ({ text: w, startMs: from + k * 100, endMs: from + k * 100 + 90 })) } });
    const d = data(build({ tracks: [mkTrack('C1', 'caption')], items: [cap('c1', 0, 'one two'), cap('c3', 1000, 'three')] }), { include: 'content', types: 'caption' });
    expect(itemC(d, 'c1').content).toMatchObject({ text: 'one two', wordCount: 2 });
    expect(d.tracks.C1.sharedStyle).toMatchObject({ renderMode: 'default', fontSize: 65, color: '#ffffff' });
    const c3 = itemC(d, 'c3');
    expect(c3.content).toMatchObject({ text: 'three', wordCount: 1 });
    for (const k of Object.keys(d.tracks.C1.sharedStyle)) expect(c3.content, k).not.toHaveProperty(k);
  });
  it('content: audio {audioType default "sound_effect", volume}; image {description}; video {summary "Video item" fallback, hasAudio}', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio'), mkTrack('V1', 'video')], items: [
      mkItem('a1', 'A1', 0, 2000, { type: 'audio', metadata: { assetId: 'asset-aud1' } }), mkItem('i1', 'V1', 0, 1000, { type: 'image', metadata: { assetId: 'asset-img1' } }), video('v1', 'V1', 1000, 3000)] });
    const d = data(doc, { include: 'content', types: 'audio,image,video' });
    expect(itemC(d, 'a1').content).toMatchObject({ audioType: 'sound_effect', volume: 1 });
    expect(itemC(d, 'i1').content).toHaveProperty('description');
    expect(itemC(d, 'v1').content).toMatchObject({ summary: 'Video item' });
    expect(typeof itemC(d, 'v1').content.hasAudio).toBe('boolean');
  });
  it('content: a shape {shapeType, fill, stroke, dimensions, transform, pointCount}; pos = transform position, size = dimensions × scale', () => {
    const e = createEditor(build({ tracks: [mkTrack('O1', 'overlay')] }));
    const r: Rec = e.call('addShape', { shape: 'rectangle', bounds: { width: 320, height: 240, x: 130, y: 1440 }, fillColor: '#3b82f6', trackId: 'O1' });
    expect(r).toMatchObject({ success: true });
    const s = itemsOf(data(e.doc, { include: 'content', types: 'shape' }))[0];
    expect(Object.keys(s.content)).toEqual(['shapeType', 'fill', 'stroke', 'dimensions', 'transform', 'pointCount']);
    expect(s.content).toMatchObject({ shapeType: 'rectangle', fill: { color: '#3b82f6' }, dimensions: { width: 320, height: 240 } });
    expect(s.pos).toEqual({ x: s.content.transform.positionX, y: s.content.transform.positionY });
    expect(s.size).toEqual({ w: 320 * s.content.transform.scale, h: 240 * s.content.transform.scale });
  });
  it('layouts (T07 notes l.86): ItemC layoutType + cells[{index, id, hasContent, …}] (trim in s); content {summary "<type> (<n> cells)", layoutType, cellCount, cells}', () => {
    const e = createEditor(build({ tracks: [mkTrack('O1', 'overlay')] }));
    const r: Rec = e.call('addLayout', { layoutType: 'split-vertical', trackId: 'O1' });
    if (!r.success) throw Error(`addLayout failed: ${JSON.stringify(r)}`);
    const l = itemsOf(data(e.doc, { include: 'content', types: 'layout' })).find(i => i.layoutType)!;
    expect(l).toBeDefined();
    expect(Array.isArray(l.cells)).toBe(true);
    for (const c of l.cells) { expect(typeof c.index).toBe('number'); expect(typeof c.hasContent).toBe('boolean'); expect(c).toHaveProperty('id'); }
    expect(l.content).toMatchObject({ layoutType: l.layoutType, cellCount: l.cells.length, summary: `${l.layoutType} (${l.cells.length} cells)` });
    expect(l.content.cells).toHaveLength(l.cells.length);
  });
});

describe('t18 context layout C narrative (results l.468–472)', () => {
  it('line 1 "Timeline: <dur>s, <W>x<H>, <n> tracks" (+ text count); audio lines; visual lines OPENS / CUT → / (gap) →', () => {
    const doc = fixture(), d = data(doc, { include: 'content', types: 'video,audio,text' });
    expect(d.narrative[0]).toBe(`Timeline: 12s, ${doc.size.width}x${doc.size.height}, 5 tracks (1 text items in tracks only)`);
    expect(d.narrative).toContain('Audio: a1 sound_effect (0s-5s, vol 1)');
    expect(d.narrative).toContain('0s: OPENS v1 (4s) — Video item');
    expect(d.narrative).toContain('4s: CUT → v2 (4s) — Video item');
    expect(d.narrative).toContain('10s: (2s gap) → v3 (2s) — Video item');
  });
  it('OVERLAPS → when a visual item starts before the running end; no text-count suffix without text items', () => {
    const doc = build({ tracks: [mkTrack('V1', 'video'), mkTrack('V2', 'video')], items: [video('v1', 'V1', 0, 4000), video('w1', 'V2', 2000, 5000)] });
    const d = data(doc, { include: 'content', types: 'video' });
    expect(d.narrative[0]).toBe(`Timeline: 5s, ${doc.size.width}x${doc.size.height}, 2 tracks`);
    expect(d.narrative).toContain('2s: OVERLAPS → w1 (3s) — Video item');
  });
  it('a Pacing line only with more than 5 visual items', () => {
    const many = (n: number) => build({ tracks: [mkTrack('V1', 'video')], items: Array.from({ length: n }, (_, k) => video(`v${k}`, 'V1', k * 1000, k * 1000 + 1000)) });
    expect(data(many(5), { include: 'content', types: 'video' }).narrative.some((l: string) => l.startsWith('Pacing:'))).toBe(false);
    expect(data(many(6), { include: 'content', types: 'video' }).narrative.at(-1)).toMatch(/^Pacing: \d+ visual cuts, avg 1s \(range 1s-1s\)$/);
  });
  it('summaries are cut to 80 characters + "..."', () => {
    const long = 'x'.repeat(120), l = loaded();
    l.analyses!.set('asset-vid1', { ...ANALYSIS, summary: long, segments: [] });
    const line = data(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 2000)] }), { include: 'content', types: 'video' }, l).narrative.find((s: string) => s.includes('OPENS'))!;
    expect(line.endsWith(` — ${'x'.repeat(80)}...`)).toBe(true);
  });
});

describe('t18 context with stored analysis (Loaded): summaries, transcripts, rhythm', () => {
  it('video summary = the per-segment lines inside the trim window; the file-name fallback when there is no analysis', () => {
    const doc = fixture(), v2 = itemC(data(doc, { include: 'content', types: 'video' }, loaded()), 'v2'); // trim 2–6 s of the source
    expect(v2.content.summary).toContain('Seg one fruit stall'); expect(v2.content.summary).toContain('Seg two fish counter');
    expect(v2.content.summary).not.toContain('Seg zero'); expect(v2.content.summary).not.toContain('Seg three');
    expect(v2.content.summary).toMatch(/^\[\d+\.\ds-\d+\.\ds\] /);
    const l = loaded(); l.analyses = new Map();
    expect(itemC(data(doc, { include: 'content', types: 'video' }, l), 'v2').content.summary).toBe('Video: market-walk-with-a-very-long-f') // file name cut to 30 characters;
  });
  it('an uploading asset: content carries assetStillAdding, SOURCE_STILL_ADDING and the message with the progress phrase', () => {
    const l = loaded(); l.assets!.set('asset-vid1', { ...l.assets!.get('asset-vid1')!, processing_status: 'uploading' });
    const v1 = itemC(data(fixture(), { include: 'content', types: 'video' }, l), 'v1');
    expect(v1.content).toMatchObject({ assetStillAdding: true, warning: 'SOURCE_STILL_ADDING',
      warningMessage: "'v1' is still being added (Preparing this clip), so there is no source to read yet. Keep the clip in place; it fills in when the upload finishes." });
    for (const k of ['assetStillAdding', 'warning', 'warningMessage']) expect(v1, k).not.toHaveProperty(k);
  });
  it('layout C + transcript: a transcriptDetail on the audio item; transcript text with the trimmed markers', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio')], items: [mkItem('a1', 'A1', 0, 5000, { type: 'audio', trim: { from: 0, to: 5000 }, metadata: { assetId: 'asset-aud1' } })] });
    const a1 = itemC(data(doc, { include: 'content,transcript', types: 'audio' }, loaded()), 'a1');
    const t = a1.transcriptDetail;
    expect(t).toBeDefined();
    if (t.segments) { // speech sections absent: the full detail
      expect(t).toMatchObject({ id: 'a1', type: 'audio', timelineStart: 0, timelineEnd: 5 });
      expect(t.segments.map((s: Rec) => s.text)).toEqual(['Hello there.', 'Second line.']);
      expect(t.transcript).toBe('Hello there. Second line. [later transcript trimmed]');
    } else { expect(t).toHaveProperty('speechSections'); expect(t).not.toHaveProperty('transcript'); } // results l.510: segments and text dropped
  });
  it('layout S + transcript: items[] {id, type, transcript}; _transcriptNote; times mapped through trim and rate onto the timeline', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio')], items: [mkItem('a1', 'A1', 10000, 12000, { type: 'audio', trim: { from: 2000, to: 6000 }, playbackRate: 2, metadata: { assetId: 'asset-aud1' } })] });
    const d = data(doc, { include: 'transcript' }, loaded());
    expect(d._transcriptNote).toBe(HINTS.transcriptNote);
    expect(d.items).toHaveLength(1);
    const t = d.items[0];
    expect(t).toMatchObject({ id: 'a1', type: 'audio' });
    expect(t.transcript).toMatchObject({ id: 'a1', type: 'audio', timelineStart: 10, timelineEnd: 12 });
    // source 3–4 s → timeline 10 + (3 − 2) / 2 = 10.5 … 11
    expect(t.transcript.segments).toEqual([expect.objectContaining({ text: 'Second line.', start: 10.5, end: 11 })]);
    expect(t.transcript.transcript).toBe('[earlier transcript trimmed] Second line. [later transcript trimmed]');
    expect(t.transcript.segments[0]).not.toHaveProperty('words');
  });
  it('layout S + transcript_words with a window: word times inside the window; no _transcriptNote', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio')], items: [mkItem('a1', 'A1', 0, 8000, { type: 'audio', trim: { from: 0, to: 8000 }, metadata: { assetId: 'asset-aud1' } })] });
    const d = data(doc, { include: 'transcript_words', startSeconds: 0, endSeconds: 2 }, loaded());
    expect(d).not.toHaveProperty('_transcriptNote');
    expect(d.items[0].transcript.segments).toEqual([{ text: 'Hello there.', start: 0.5, end: 1.5, speaker: 0, words: [{ word: 'Hello', start: 0.5, end: 0.9 }, { word: 'there.', start: 1, end: 1.5 }] }]);
  });
  it('layout S: no transcript for an audio item at volume 0', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio')], items: [mkItem('a1', 'A1', 0, 8000, { type: 'audio', properties: { volume: { defaultValue: 0, keyframes: [] } }, trim: { from: 0, to: 8000 }, metadata: { assetId: 'asset-aud1' } })] });
    expect(data(doc, { include: 'transcript' }, loaded()).items).toEqual([]);
  });
  it('audio rhythm: content.rhythm and the layout L item rhythm {bpm, firstDownbeat (timeline s)}', () => {
    const doc = build({ tracks: [mkTrack('A1', 'audio')], items: [mkItem('a1', 'A1', 1000, 6000, { type: 'audio', trim: { from: 0, to: 5000 }, metadata: { assetId: 'asset-aud1' } })] });
    expect(itemC(data(doc, { include: 'content', types: 'audio' }, loaded()), 'a1').content.rhythm).toEqual({ bpm: 120, firstDownbeat: 1.5 });
    expect(itemC(data(doc, {}, loaded()), 'a1').rhythm).toEqual({ bpm: 120, firstDownbeat: 1.5 });
  });
  it('layout L label: the analysis text cut to 50 characters + "..." (non-text items only)', () => {
    const l = loaded(); l.analyses!.set('asset-vid1', { ...ANALYSIS, summary: 'y'.repeat(70), segments: [] });
    const v1 = itemC(data(build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 2000)] }), {}, l), 'v1');
    expect(v1.label).toBe(`${'y'.repeat(50)}...`);
  });
  it('contextTool loads the rows from the store for in-scope media items and returns what readContext returns with them', async () => {
    const l = loaded(), rows: Record<string, Map<string, unknown>> = { assets: l.assets!, analyses: new Map([...l.analyses!].map(([k, v]) => [k, { id: k, analysis: v }])), transcripts: l.transcripts!, rhythms: l.rhythms! };
    const asked: string[] = [];
    const store = { row: async (table: string, id: string) => { asked.push(`${table}:${id}`); return rows[table]?.get(id); } };
    const doc = fixture(), input = { include: 'content', types: 'video,audio' };
    const r = await contextTool({ doc, asset: (id: string) => l.assets!.get(id), store } as any, input);
    expect(r).toMatchObject({ success: true });
    expect(itemC(r.data as Rec, 'v2').content.summary).toContain('Seg one fruit stall');
    expect(asked.some(a => a.endsWith(':asset-vid1'))).toBe(true);
    expect(asked.every(a => !a.endsWith(':asset-img1'))).toBe(true); // not in scope
  });
});

describe('t18 context layout S (results l.506–507)', () => {
  it('key order: _coords, duration, fps, canvasSize, layerOrder, groups, markers? (only with markers in include), _keyframeNote?, items', () => {
    const doc = { ...rich().doc, markers: [{ id: 'm1', timeMs: 500 }] } as ProjectDocument;
    expect(Object.keys(data(doc, { include: 'effects' }))).toEqual(['_coords', 'duration', 'fps', 'canvasSize', 'layerOrder', 'groups', 'items']);
    expect(Object.keys(data(doc, { include: 'keyframes,markers' }))).toEqual(['_coords', 'duration', 'fps', 'canvasSize', 'layerOrder', 'groups', 'markers', '_keyframeNote', 'items']);
  });
  it('items[] = only items with data for a requested category, {id, type, …detail}, sorted by start', () => {
    const e = rich(); expect(e.call('writeEffects', { itemId: 'v3', add: [{ effectId: 'sepia' }] })).toMatchObject({ success: true });
    const d = data(e.doc, { include: 'effects' });
    expect(d.items.map((i: Rec) => i.id)).toEqual(['v1', 'v3']);
    expect(d.items[0]).toEqual({ id: 'v1', type: 'video', effects: effectsBlock(itemOf(e.doc, 'v1')).effects });
  });
  it('keyframes and masks details are the per-item blocks; several categories on one row', () => {
    const e = rich(), v1 = itemOf(e.doc, 'v1');
    const d = data(e.doc, { include: 'keyframes,masks' });
    expect(d.items).toEqual([{ id: 'v1', type: 'video', keyframes: keyframesBlock(v1).keyframes, masks: maskViews(e.doc, v1) }]);
  });
  it('the time window applies (an item outside it is not listed)', () => {
    expect(data(rich().doc, { include: 'effects', startSeconds: 5, endSeconds: 6 }).items).toEqual([]);
  });
  it('reading does not change the document', () => {
    const e = rich(), before = JSON.stringify(e.doc);
    data(e.doc, { include: 'content,keyframes,effects,masks', types: 'video' }); data(e.doc, { include: 'effects,masks,keyframes' });
    expect(JSON.stringify(e.doc)).toBe(before);
  });
});

describe('t18 context through the executor: MCP additions and the read marks (T18a request R3)', () => {
  let seq = 0;
  const call = (toolName: string, input: Rec = {}): Call => ({ type: 'call', callId: `c${++seq}`, executionKey: `mcp:tc:c${seq}`, toolName, input, session: 's' });
  const storage = () => { const m = new Map<string, string>(); return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } }; };
  const rig = () => { const e = rich(); const ex = new Executor({ storage: storage(), current: () => e.runtime, ui: () => ({ selection: ['v1'], playheadMs: 1234.4 }) }); return { e, ex }; };
  const KF = { itemId: 'v1', payload: { opacity: { add: [{ time: 2, value: 0.7 }] } } };
  const FX = { itemId: 'v1', effects: { grayscale_1: { enabled: false } } };
  const MASK = { itemId: 'v1', maskIndex: 0, properties: { feather: 5 } };

  it('layout C and S carry selectedItems and playheadSeconds (results l.515: any layout)', async () => {
    const { ex } = rig();
    for (const input of [{ include: 'content', types: 'video' }, { include: 'effects' }])
      expect((await ex.execute(call('context', input))).data, JSON.stringify(input)).toMatchObject({ selectedItems: ['v1'], playheadSeconds: 1.234 });
  });
  for (const [scope, tool, input, include] of [['keyframes', 'writeKeyframes', KF, 'keyframes'], ['effects', 'writeEffects', FX, 'effects'], ['masks', 'editMaskProperties', MASK, 'masks']] as const) {
    it(`${scope}: before the read the write gets STALE_READ_REFRESHED (scope ${scope}); after context include ${include} (layout S) it passes`, async () => {
      const { ex } = rig();
      await ex.execute(call('context')); // the timeline scope
      expect(await ex.execute(call(tool, input))).toMatchObject({ success: false, code: 'STALE_READ_REFRESHED', scope, agentId: 'v1' });
      const { ex: fresh } = rig();
      expect(await fresh.execute(call('context', { include }))).toMatchObject({ success: true });
      expect(await fresh.execute(call(tool, input))).toMatchObject({ success: true });
    });
    it(`${scope}: layout C with ${include} marks every listed item read too`, async () => {
      const { ex } = rig();
      expect(await ex.execute(call('context', { include: `content,${include}`, types: 'video' }))).toMatchObject({ success: true });
      expect(await ex.execute(call(tool, input))).toMatchObject({ success: true });
    });
    it(`${scope}: context without ${include}, or with a window that leaves v1 out, does not mark it`, async () => {
      for (const read of [{ include: 'content', types: 'video' }, { include, startSeconds: 5, endSeconds: 6 }]) {
        const { ex } = rig();
        await ex.execute(call('context', read));
        expect(await ex.execute(call(tool, input)), JSON.stringify(read)).toMatchObject({ code: 'STALE_READ_REFRESHED', scope });
      }
    });
  }
});
