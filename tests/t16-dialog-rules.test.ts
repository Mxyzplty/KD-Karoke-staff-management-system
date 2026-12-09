// SPDX-License-Identifier: AGPL-3.0-only
// T16 W2 export dialog settings model (apps/web/src/export/settings.ts, pipeline.ts exportFilename). Each test names its oracle:
//   "written-spec oracle" = a rule or number stated in findings §7 l.112-118 / part 3 §44.8 / W3-RF-08 / W3-RF-13, quoted in the title
//   "formula oracle"      = a number computed here by hand from the stated formula, not read back from the code
//   "provisional"         = a T16 choice (plan OQ8, D57), not Xapp parity
import { describe, it, expect } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';
import {
  PRESETS, RESOLUTIONS, defaultSettings, applyPreset, setResolution, setBitrate, outputDimensions, estimateMB, estimateLabel, estimateFooter,
  setStart, setEnd, rangeKeyDelta, isWholeRange, rangeFrames, defaultFilename,
} from '../apps/web/src/export/settings';
import type { ExportSettings, PresetId, Resolution } from '../apps/web/src/export/settings';

const canvas = (width: number, height: number) => ({ size: { width, height } }) as Pick<ProjectDocument, 'size'>;
const open = (d = 10) => defaultSettings(d);
const at = (resolution: Resolution, bitrate: number, preset: PresetId = 'custom'): ExportSettings => ({ ...open(), preset, resolution, bitrate });

describe('T16 presets and opening state (written-spec oracle: findings §7 l.112-113)', () => {
  it('the five named presets hold exactly these (id, resolution, Mbps), in dialog order, then Custom', () => {
    expect(PRESETS.slice(0, 5).map(p => [p.id, p.resolution, p.bitrate])).toEqual([
      ['instagram', '1080p', 20], ['youtube-shorts', '1080p', 20], ['high-quality', 'original', 35], ['balanced', 'original', 10], ['small-file', '720p', 5],
    ]);
    expect(PRESETS.map(p => p.id)).toEqual(['instagram', 'youtube-shorts', 'high-quality', 'balanced', 'small-file', 'custom']);
    expect(PRESETS.slice(0, 5).map(p => p.label)).toEqual(['Instagram / TikTok', 'YouTube Shorts', 'High Quality', 'Balanced', 'Small File']);
  });
  it('the resolution list is 4K, 1440p, Original, 1080p, 720p, 480p', () => {
    expect([...RESOLUTIONS]).toEqual(['4k', '1440p', 'original', '1080p', '720p', '480p']);
  });
  it('the dialog opens on instagram, 1080p, 20 Mbps, empty filename, whole range', () => {
    expect(defaultSettings(8)).toEqual({ preset: 'instagram', resolution: '1080p', bitrate: 20, filename: '', start: 0, end: 8 });
  });
  it('choosing a named preset copies its resolution and bitrate and nothing else', () => {
    const s = { ...at('480p', 7), filename: 'x', start: 1, end: 2 };
    expect(applyPreset(s, 'high-quality')).toEqual({ preset: 'high-quality', resolution: 'original', bitrate: 35, filename: 'x', start: 1, end: 2 });
  });
  it('choosing Custom keeps the current values (written-spec oracle: part 3 §44.8, it opened at 1080p 20)', () => {
    expect(applyPreset(open(), 'custom')).toEqual({ ...open(), preset: 'custom' });
    expect(applyPreset(at('720p', 9, 'custom'), 'custom')).toEqual(at('720p', 9, 'custom'));
  });
});

// Hand-written output sizes (formula oracle: long edge 4k 3840, 1440p 2560, 1080p 1920, 720p 1280, 480p 854; other side scaled, even).
// 480p on 9:16: 854 × 1080 / 1920 = 480.375 -> 480.
const SIZE: Record<string, Record<Resolution, [number, number]>> = {
  '1080x1920': { '4k': [2160, 3840], '1440p': [1440, 2560], original: [1080, 1920], '1080p': [1080, 1920], '720p': [720, 1280], '480p': [480, 854] },
  '1920x1080': { '4k': [3840, 2160], '1440p': [2560, 1440], original: [1920, 1080], '1080p': [1920, 1080], '720p': [1280, 720], '480p': [854, 480] },
  '1080x1080': { '4k': [3840, 3840], '1440p': [2560, 2560], original: [1080, 1080], '1080p': [1920, 1920], '720p': [1280, 1280], '480p': [854, 854] },
};
const CAP: Record<Resolution, number> = { '4k': 50, '1440p': 40, original: 40, '1080p': 30, '720p': 15, '480p': 8 }; // findings l.115
const START: [PresetId, number][] = [['instagram', 20], ['youtube-shorts', 20], ['high-quality', 35], ['balanced', 10], ['small-file', 5], ['custom', 20]]; // custom keeps the opening 1080p 20

describe('T16 A2 / A21 rule table (formula oracle: 6 presets × 3 canvases × 6 resolutions = 108 cases; sizes by the long-edge rule, bitrate = min(cap, preset Mbps))', () => {
  for (const [preset, mbps] of START) for (const key of Object.keys(SIZE)) for (const res of RESOLUTIONS) {
    it(`${preset} on ${key}, setResolution ${res}: ${SIZE[key][res].join('×')}, ${Math.min(CAP[res], mbps)} Mbps`, () => {
      const [w, h] = key.split('x').map(Number);
      const s = setResolution(applyPreset(open(), preset), res);
      const out = outputDimensions(canvas(w, h), s.resolution);
      expect([out.width, out.height]).toEqual(SIZE[key][res]);
      expect(s.resolution).toBe(res);
      expect(s.bitrate).toBe(Math.min(CAP[res], mbps));
    });
  }
  it('the case count is 108', () => { expect(START.length * Object.keys(SIZE).length * RESOLUTIONS.length).toBe(108); });
});

describe('T16 A2 named stored cases (written-spec oracle: part 3 §44.8, W3-RF-13)', () => {
  const dims = (w: number, h: number, r: Resolution) => { const o = outputDimensions(canvas(w, h), r); return [o.width, o.height]; };
  it('16:9: Original 1920×1080, 720p 1280×720, 480p 854×480', () => {
    expect(dims(1920, 1080, 'original')).toEqual([1920, 1080]);
    expect(dims(1920, 1080, '720p')).toEqual([1280, 720]);
    expect(dims(1920, 1080, '480p')).toEqual([854, 480]);
  });
  it('1:1: Original 1080×1080, 1080p 1920×1920 (upscale), 720p 1280×1280, 480p 854×854', () => {
    expect(dims(1080, 1080, 'original')).toEqual([1080, 1080]);
    expect(dims(1080, 1080, '1080p')).toEqual([1920, 1920]);
    expect(dims(1080, 1080, '720p')).toEqual([1280, 1280]);
    expect(dims(1080, 1080, '480p')).toEqual([854, 854]);
  });
  it('9:16: Original and 1080p 1080×1920, 720p 720×1280, 480p 480×854', () => {
    expect(dims(1080, 1920, 'original')).toEqual([1080, 1920]);
    expect(dims(1080, 1920, '1080p')).toEqual([1080, 1920]);
    expect(dims(1080, 1920, '720p')).toEqual([720, 1280]);
    expect(dims(1080, 1920, '480p')).toEqual([480, 854]);
  });
});

describe('T16 A7 bitrate clamps (written-spec oracle: findings l.115, W3-RF-08)', () => {
  it('a typed 45 becomes 40 at Original and 30 at 1080p', () => {
    expect(setBitrate(at('original', 20), 45).bitrate).toBe(40);
    expect(setBitrate(at('1080p', 20), 45).bitrate).toBe(30);
  });
  it('a typed 4 becomes 5; 5 and the cap are accepted as typed', () => {
    expect(setBitrate(at('1080p', 20), 4).bitrate).toBe(5);
    expect(setBitrate(at('1080p', 20), 5).bitrate).toBe(5);
    expect(setBitrate(at('1080p', 20), 30).bitrate).toBe(30);
    expect(setBitrate(at('original', 20), 40).bitrate).toBe(40);
  });
  it('per-resolution caps: 720p 15, 480p 8, 1440p 40, 4K 50', () => {
    expect(setBitrate(at('720p', 10), 99).bitrate).toBe(15);
    expect(setBitrate(at('480p', 6), 99).bitrate).toBe(8);
    expect(setBitrate(at('1440p', 10), 99).bitrate).toBe(40);
    expect(setBitrate(at('4k', 10), 99).bitrate).toBe(50);
  });
  it('non-finite input is ignored (state returned unchanged)', () => {
    const s = at('1080p', 20, 'instagram');
    for (const v of [Number.NaN, Infinity, -Infinity]) expect(setBitrate(s, v)).toEqual(s);
  });
  it('typed values round to an integer (formula oracle: 12.4 -> 12, 12.6 -> 13)', () => {
    expect(setBitrate(at('1080p', 20), 12.4).bitrate).toBe(12);
    expect(setBitrate(at('1080p', 20), 12.6).bitrate).toBe(13);
  });
  it('a resolution change lowers the bitrate to the new cap: 35 -> 15 on 720p, 35 -> 8 on 480p', () => {
    expect(setResolution(at('original', 35, 'high-quality'), '720p').bitrate).toBe(15);
    expect(setResolution(at('original', 35, 'high-quality'), '480p').bitrate).toBe(8);
  });
  it('a resolution change never raises the bitrate', () => {
    expect(setResolution(at('480p', 8), '4k').bitrate).toBe(8);
    expect(setResolution(at('720p', 6), 'original').bitrate).toBe(6);
  });
});

describe('T16 A8 size estimate (formula oracle: Mbps × seconds ÷ 8, whole MB; "~N MB", "~N.N GB" from 1000 MB; findings l.117)', () => {
  const span = (bitrate: number, start: number, end: number): ExportSettings => ({ ...at('original', bitrate), start, end });
  it('20 Mbps × 30 s = 75 MB', () => {
    expect(estimateMB(span(20, 0, 30))).toBe(75);
    expect(estimateLabel(span(20, 0, 30))).toBe('~75 MB');
  });
  it('5 Mbps × 13.93 s = 8.7 -> 9 MB', () => {
    expect(estimateMB(span(5, 0, 13.93))).toBe(9);
    expect(estimateLabel(span(5, 0, 13.93))).toBe('~9 MB');
  });
  it('uses the range length, not the timeline: 10 Mbps from 2 s to 10 s = 10 MB', () => {
    expect(estimateMB(span(10, 2, 10))).toBe(10);
  });
  it('999 MB stays in MB; 1000 MB is "~1.0 GB"; 1500 MB is "~1.5 GB"', () => {
    expect(estimateLabel(span(5, 0, 1598.4))).toBe('~999 MB');
    expect(estimateLabel(span(20, 0, 400))).toBe('~1.0 GB');
    expect(estimateLabel(span(40, 0, 300))).toBe('~1.5 GB');
  });
});

describe('T16 W10 s4 the footer as Xapp builds it (lane R s4, RC Part 13.2 at d8ee148: C l.11467 LWe @32411, @39576)', () => {
  const span = (bitrate: number, start: number, end: number): ExportSettings => ({ ...at('original', bitrate), start, end });
  it('the unrounded MB decides: 999.6 MB is "~1000 MB", not "~1.0 GB"', () => {
    expect(estimateLabel(span(8, 0, 999.6))).toBe('~1000 MB'); // 8 Mbps × 999.6 s ÷ 8 = 999.6 MB
  });
  it('the GB decimal comes from the unrounded MB: 1249.6 MB is "~1.2 GB"', () => {
    expect(estimateLabel(span(8, 0, 1249.6))).toBe('~1.2 GB');
  });
  it('no minimum: 5 Mbps × 0.1 s is "~0 MB"', () => {
    expect(estimateLabel(span(5, 0, 0.1))).toBe('~0 MB');
  });
  it('no duration (a timeline of 0): the bitrate, "<bitrate> Mbps", in place of the estimate', () => {
    expect(estimateLabel(defaultSettings(0))).toBe('20 Mbps');
    expect(estimateLabel(span(35, 0, 0))).toBe('35 Mbps');
  });
  it('the footer: the format uppercased, " · ", then the estimate or the bitrate', () => {
    expect(estimateFooter('WebM', span(20, 0, 30))).toBe('WEBM · ~75 MB');
    expect(estimateFooter('MP4', span(20, 0, 30))).toBe('MP4 · ~75 MB');
    expect(estimateFooter('MP4', defaultSettings(0))).toBe('MP4 · 20 Mbps');
  });
});

describe('T16 A8 range frames (written-spec oracle: findings l.118, frames [floor(start × fps), ceil(end × fps) − 1])', () => {
  it('an empty or inverted range throws (provisional: a range has at least one frame)', () => {
    expect(() => rangeFrames(3, 3, 30)).toThrow('empty');
    expect(() => rangeFrames(5, 2, 30)).toThrow('empty');
  });
  it('0–3 s at 30 fps is 90 frames, 0..89', () => {
    const f = rangeFrames(0, 3, 30);
    expect([f.first, f.last, f.last - f.first + 1]).toEqual([0, 89, 90]);
  });
  it('3–8 s at 30 fps: first 90, last 239, 150 frames', () => {
    const f = rangeFrames(3, 8, 30);
    expect([f.first, f.last, f.last - f.first + 1]).toEqual([90, 239, 150]);
  });
  it('float noise: 0.7 s at 30 fps is exactly frame 21 (0.7 × 30 = 21.000000000000004), so a 0.7 s end ends on frame 20', () => {
    expect(rangeFrames(0.7, 3, 30).first).toBe(21);
    expect(rangeFrames(0, 0.7, 30).last).toBe(20);
  });
  it('float noise: 0.3 s at 30 fps is frame 9, so a 0.3 s end ends on frame 8', () => {
    expect(rangeFrames(0.3, 3, 30).first).toBe(9);
    expect(rangeFrames(0, 0.3, 30).last).toBe(8);
  });
  it('a non-integer frame boundary: 0.05 to 0.1 s at 30 fps floors the start to 1 and ceils the end to 3 (last 2)', () => {
    expect(rangeFrames(0.05, 0.1, 30)).toEqual({ first: 1, last: 2 });
  });
});

describe('T16 A8 range slider (written-spec oracle: 100 ms step grid, arrows ±0.1, PageUp / PageDown ±1 s)', () => {
  it('rangeKeyDelta: arrows ±0.1, PageUp +1, PageDown −1, other keys 0', () => {
    expect(['ArrowRight', 'ArrowUp'].map(rangeKeyDelta)).toEqual([0.1, 0.1]);
    expect(['ArrowLeft', 'ArrowDown'].map(rangeKeyDelta)).toEqual([-0.1, -0.1]);
    expect(rangeKeyDelta('PageUp')).toBe(1);
    expect(rangeKeyDelta('PageDown')).toBe(-1);
    expect(['Home', 'a', 'Enter'].map(rangeKeyDelta)).toEqual([0, 0, 0]);
  });
  it('setStart snaps to the 100 ms grid (0.34 -> 0.3, 0.36 -> 0.4)', () => {
    expect(setStart(open(10), 0.34).start).toBe(0.3);
    expect(setStart(open(10), 0.36).start).toBe(0.4);
  });
  it('setStart clamps to 0 below and to one step under the end above', () => {
    expect(setStart(open(10), -3).start).toBe(0);
    expect(setStart({ ...open(10), end: 3 }, 5).start).toBe(2.9);
  });
  it('setEnd clamps to the duration above and to one step over the start below', () => {
    expect(setEnd(open(10), 99, 10).end).toBe(10);
    expect(setEnd({ ...open(10), start: 1 }, 0.5, 10).end).toBe(1.1);
  });
  it('setEnd snaps to the grid (4.04 -> 4)', () => {
    expect(setEnd(open(10), 4.04, 10).end).toBe(4);
  });
  it('non-finite times are ignored', () => {
    const s = { ...open(10), start: 1, end: 5 };
    expect(setStart(s, Number.NaN)).toEqual(s);
    expect(setEnd(s, Infinity, 10)).toEqual(s);
  });
  it('isWholeRange: true for 0..duration, false when either thumb moved', () => {
    expect(isWholeRange(open(10), 10)).toBe(true);
    expect(isWholeRange({ ...open(10), start: 0.1 }, 10)).toBe(false);
    expect(isWholeRange({ ...open(10), end: 9.9 }, 10)).toBe(false);
  });
});

// Landing review P1-1 and P3-7 (lane A, 29 Nov 07:14): the range thumbs on durations with a hundredths digit. A thumb move is one the
// dialog makes (export-dialog.tsx:114-117): a slider value (min 0, max d, step 0.1, so j / 10 for every j with j / 10 <= d), or a key:
// the thumb's own value + rangeKeyDelta(key). d is doc.duration / 1000 (export-dialog.tsx:56). prep's range check (prep.ts:73, with
// TOLERANCE 0.01 at prep.ts:16; neither is exported) is stated as written: startS >= 0, endS > startS, endS * 1000 <= duration ms + 0.01.
const KEYS = ['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown', 'PageUp', 'PageDown'];
const sliderValues = (ms: number) => Array.from({ length: Math.floor(ms / 100) + 1 }, (_, j) => j / 10);
const prepAccepts = (s: ExportSettings, ms: number) => s.start >= 0 && s.end > s.start && s.end * 1000 <= ms + 0.01;
const inRange = (s: ExportSettings, ms: number) => 0 <= s.start && s.start < s.end && s.end <= ms / 1000 && prepAccepts(s, ms);
const startMoves = (s: ExportSettings, values: number[]) =>
  [...values.map(v => setStart(s, v)), ...KEYS.map(k => setStart(s, s.start + rangeKeyDelta(k)))];
const endMoves = (s: ExportSettings, values: number[], d: number) =>
  [...values.map(v => setEnd(s, v, d)), ...KEYS.map(k => setEnd(s, s.end + rangeKeyDelta(k), d))];

describe('T16 range thumbs on hundredths durations (landing review P1-1, P3-7; lane A 29 Nov 07:14; the prep.ts:73 check)', () => {
  it('P1-1: 13.96 s, the start thumb at its maximum, then the end thumb by a drag and by each key: 0 <= start < end <= 13.96 and prep accepts the range', () => {
    const ms = 13960, d = ms / 1000, values = sliderValues(ms), top = values[values.length - 1];
    expect(top).toBe(13.9);
    const s = setStart(defaultSettings(d), top);
    const moves: [string, number][] = [['drag 13.9', top], ...KEYS.map((k): [string, number] => [k, s.end + rangeKeyDelta(k)])];
    const bad = moves.map(([how, t]) => [how, setEnd(s, t, d)] as const).filter(([, e]) => !inRange(e, ms)).map(([how, e]) => [how, e.start, e.end]);
    expect(bad).toEqual([]);
  });
  it('P3-7: every duration 0.20 to 30.00 s in 0.01 s steps; one thumb by each slider value and each key from the opening state, then the other thumb by the slider ends and each key: 0 <= start < end <= d and prep accepts every range', () => {
    let checked = 0;
    const bad: [number, number, number][] = [];
    for (let ms = 200; ms <= 30000; ms += 10) {
      const d = ms / 1000, opening = defaultSettings(d), values = sliderValues(ms), ends = [values[0], values[values.length - 1]];
      const check = (s: ExportSettings) => { checked++; if (!inRange(s, ms)) bad.push([ms, s.start, s.end]); };
      for (const a of startMoves(opening, values)) { check(a); endMoves(a, ends, d).forEach(check); }
      for (const a of endMoves(opening, values, d)) { check(a); startMoves(a, ends).forEach(check); }
    }
    // checked: 2 orders x (slider values + 6 keys) x (1 + 2 slider ends + 6 keys), summed over the 2981 durations: 18 x 469657.
    expect({ checked, durations: new Set(bad.map(b => b[0])).size, moves: bad.length, first: bad[0] ?? null })
      .toEqual({ checked: 8453826, durations: 0, moves: 0, first: null });
  });
});

// A24: scripted field edits. Each step is [edit, expected preset, expected resolution, expected bitrate]; every script starts from the opening state.
type Edit = ['preset', PresetId] | ['res', Resolution] | ['bitrate', number];
type Step = [Edit, PresetId, Resolution, number];
const run = (e: Edit, s: ExportSettings) => e[0] === 'preset' ? applyPreset(s, e[1]) : e[0] === 'res' ? setResolution(s, e[1]) : setBitrate(s, e[1]);
const SCRIPTS: [string, Step[]][] = [
  ['1 bitrate 10 at 1080p -> custom; Original at 10 -> balanced (written-spec oracle: findings l.116)', [
    [['bitrate', 10], 'custom', '1080p', 10], [['res', 'original'], 'balanced', 'original', 10]]],
  ['2 Original then 35 -> high-quality; 720p lowers 35 to 15 -> custom; 5 -> small-file (written-spec oracle: l.115-116)', [
    [['res', 'original'], 'custom', 'original', 20], [['bitrate', 35], 'high-quality', 'original', 35],
    [['res', '720p'], 'custom', '720p', 15], [['bitrate', 5], 'small-file', '720p', 5]]],
  ['3 small-file, 6 -> custom, 5 -> small-file, 480p -> custom (written-spec oracle: l.116)', [
    [['preset', 'small-file'], 'small-file', '720p', 5], [['bitrate', 6], 'custom', '720p', 6],
    [['bitrate', 5], 'small-file', '720p', 5], [['res', '480p'], 'custom', '480p', 5]]],
  ['4 applyPreset custom keeps resolution and bitrate; then Original -> custom; balanced; 35 -> high-quality (written-spec oracle: part 3 §44.8)', [
    [['preset', 'custom'], 'custom', '1080p', 20], [['res', 'original'], 'custom', 'original', 20],
    [['preset', 'balanced'], 'balanced', 'original', 10], [['bitrate', 35], 'high-quality', 'original', 35]]],
  ['5 youtube-shorts survives edits that leave 1080p / 20 (provisional choice: the selected preset wins a tie); 21 -> custom; back to 20 -> instagram (first match)', [
    [['preset', 'youtube-shorts'], 'youtube-shorts', '1080p', 20], [['res', '1080p'], 'youtube-shorts', '1080p', 20],
    [['bitrate', 20], 'youtube-shorts', '1080p', 20], [['bitrate', 21], 'custom', '1080p', 21], [['bitrate', 20], 'instagram', '1080p', 20]]],
  ['6 custom at 1080p / 20, then an edit leaving 1080p -> instagram (first match)', [
    [['preset', 'custom'], 'custom', '1080p', 20], [['res', '1080p'], 'instagram', '1080p', 20]]],
  ['7 high-quality; 4K and 1440p keep 35 -> custom; Original -> high-quality again', [
    [['preset', 'high-quality'], 'high-quality', 'original', 35], [['res', '4k'], 'custom', '4k', 35],
    [['res', '1440p'], 'custom', '1440p', 35], [['res', 'original'], 'high-quality', 'original', 35]]],
  ['8 balanced; typed 45 -> 40 custom; NaN ignored; 10 -> balanced', [
    [['preset', 'balanced'], 'balanced', 'original', 10], [['bitrate', 45], 'custom', 'original', 40],
    [['bitrate', Number.NaN], 'custom', 'original', 40], [['bitrate', 10], 'balanced', 'original', 10]]],
  ['9 small-file; 1080p -> custom at 5; 20 -> instagram', [
    [['preset', 'small-file'], 'small-file', '720p', 5], [['res', '1080p'], 'custom', '1080p', 5], [['bitrate', 20], 'instagram', '1080p', 20]]],
  ['10 instagram; 720p (20 -> 15) and 480p (15 -> 8) -> custom; 1080p keeps 8; 20 -> instagram', [
    [['res', '720p'], 'custom', '720p', 15], [['res', '480p'], 'custom', '480p', 8],
    [['res', '1080p'], 'custom', '1080p', 8], [['bitrate', 20], 'instagram', '1080p', 20]]],
];
describe('T16 A24 selected preset after scripted field edits (written-spec oracle: findings l.116; provisional where the title says so)', () => {
  for (const [title, steps] of SCRIPTS) {
    it(`script ${title}`, () => {
      let s = open();
      expect(s.preset).toBe('instagram');
      steps.forEach(([edit, preset, resolution, bitrate], i) => {
        s = run(edit, s);
        expect([i, s.preset, s.resolution, s.bitrate]).toEqual([i, preset, resolution, bitrate]);
      });
    });
  }
  it('there are 10 scripts', () => { expect(SCRIPTS.length).toBe(10); });
});

describe('T16 defaultFilename (provisional: D57 ruling, plan OQ8; always .mp4, "Untitled" when nothing is available)', () => {
  const f = (filename: string, title?: string) => defaultFilename({ filename }, title);
  it('a typed name wins over the project title', () => { expect(f('My cut', 'Project')).toBe('My cut.mp4'); });
  it('no typed name uses the project title', () => { expect(f('', 'Project')).toBe('Project.mp4'); expect(f('   ', 'Project')).toBe('Project.mp4'); });
  it('a typed .mp4 is not doubled', () => { expect(f('clip.mp4')).toBe('clip.mp4'); expect(f('clip.MP4')).toBe('clip.mp4'); });
  it('illegal characters are replaced', () => {
    const out = f('a/b:c*d?e"f<g>h|i\\j');
    expect(out).toMatch(/^[^\\/:*?"<>|]+\.mp4$/);
    expect(out).toBe('a-b-c-d-e-f-g-h-i-j.mp4');
  });
  it('blank name and absent or blank title give Untitled.mp4', () => {
    expect(f('')).toBe('Untitled.mp4');
    expect(f('', '')).toBe('Untitled.mp4');
    expect(f('  ', '  ')).toBe('Untitled.mp4');
  });
});
