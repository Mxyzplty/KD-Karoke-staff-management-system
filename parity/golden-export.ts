// SPDX-License-Identifier: AGPL-3.0-only
// `parity --golden G-02 … --export [--media S1=<file>]` and `parity --golden G-07 … --export [--media S3a=<file>] …` (T16 W13; plan
// rows A14, A15, R14, R26): the export comparison of the stored goldens G-02 and G-07. The project the replay (parity/g02.ts,
// parity/g07.ts) holds at its exportProject step, or at the end of the replay, is exported once in full by Cutframe's own export
// (startExport / awaitExport in headless Chromium on a Vite dev server, parity/g08-export.ts exportRanges). Then:
//   - A14: the stream facts of the stored export's ffprobe JSON against ffprobe of ours (container, video codec and profile,
//     W × H, frame rate, counted frames, video duration; the audio stream's presence, codec, sample rate and channels), then the
//     A/V rule on ours (audio end − video end inside [0, 21.4) ms for AAC, the audio start within 1 frame; see avDiffs);
//   - A15 / R14 / R26: every stored export frame against our frame, mean SSIM over 8 × 8 windows of Rec. 709 luma >= 0.98 (the
//     metric of the other export runners, parity/transition-metrics.ts). Both sides are decoded by ffmpeg with the stream's tags.
// The layout and the frame rule of each golden are research's facts (Xapp reference compares and facts (C).md 5.3 part B, ruled
// D57), so nothing here is a flag:
//   - G-02: exports/frames/E-<t>.png, 40 files, <t> in seconds to 6 decimals; E-<t> shows frame ceil(30 × t) (RC 5.3 B item 4), not round;
//     ffprobe exports/ffprobe.json.
//   - G-07: frames/export-cut/slotNN-fxNNN-<effect>-<level>-fNNN.png, 36 files (D57: all 36 count), N the frame number, inside
//     slot NN's second [30 (NN − 1), 30 NN); ffprobe exports/G-07-effects-subset.ffprobe.json. Slot 5 ran as sepia low (RC 5.3 B
//     item 5): it is scored against what the stored calls built, like every slot.
// Own provisional choices, not Xapp parity: the video duration agrees within 1 ms; a stored file name off the golden's pattern is
// refused by name; the media are the fixture-store files (checked against the manifest) or the files given with --media (their
// SHA-256 recorded, not checked); headless Chromium.
import { spawnSync } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Json } from './normalise';
import type { Diff } from './g01';
import { inside } from './runner';
import { sha256 } from './fixtures';
import { decodeFrames, exportRanges, MIN_SSIM, ssim, storeFile, videoSize } from './g08-export';
import { exportPlan, fpsOf } from '../apps/web/src/render/model';
import type { ProjectDocument } from '../apps/web/src/store/model';

type Rec = { [key: string]: Json };
export type StoredFrame = { file: string; frame: number; label?: string };
export type GoldenSpec = {
  golden: 'G-02' | 'G-07';
  /** The stored export frames, relative to the reference directory. */
  frames: string;
  /** The stored export's ffprobe JSON, relative to the reference directory. */
  probe: string;
  /** How many stored export frames the golden has (RC 5.3 part B; G-07 also D57). */
  count: number;
  /** The frame a stored file shows; throws on a name off the pattern. */
  frameOf: (file: string, fps: number) => StoredFrame;
  /** A stored frame's own check beyond SSIM (G-07: inside its slot). */
  check?: (s: StoredFrame, fps: number) => Diff | undefined;
  /** The replay's fixture asset ids, group 1 = the fixture name. */
  assetId: RegExp;
  /** Fixture name → its fixture-store path (fixtures/Cutframe test fixtures (C).md). */
  store: Record<string, string>;
};

// ---- G-02 (RC 5.3 part B items 1, 2, 4).
/** E-<t>.png shows frame ceil(fps × t). <t> is printed with 6 decimals (RC 5.3 part B item 1), so fps × t carries up to
 *  fps × ½ × 10^−6 of rounding: that much is taken off before the ceiling, or a time printed just above a frame boundary would
 *  name the next frame. Other names are refused: with fewer decimals the slack would reach a whole frame. */
export function g02Frame(file: string, fps: number): StoredFrame {
  const m = /^E-(\d+\.\d{6})\.png$/.exec(file);
  if (!m) throw Error(`exports/frames/${file}: not E-<t>.png with <t> in seconds to 6 decimals (RC 5.3 part B item 1)`);
  return { file, frame: Math.ceil(fps * Number(m[1]) - fps * 0.5e-6) + 0 };       // + 0: E-0.000000 gives −0
}
export const G02: GoldenSpec = {
  golden: 'G-02', frames: 'exports/frames', probe: 'exports/ffprobe.json', count: 40, frameOf: g02Frame,
  assetId: /^g01-(S1)-\d+$/, store: { S1: 'synthetic/S1-framecount-1080x1920-30fps-10s.mp4' },
};

// ---- G-07 (RC 5.3 part B items 1, 2, 5; D57).
const G07_NAME = /^slot(\d+)-(fx\d+-.+)-f(\d+)\.png$/;
export function g07Frame(file: string): StoredFrame {
  const m = G07_NAME.exec(file);
  if (!m) throw Error(`frames/export-cut/${file}: not slotNN-fxNNN-<effect>-<level>-fNNN.png (RC 5.3 part B item 1)`);
  return { file, frame: Number(m[3]), label: `slot ${Number(m[1])} ${m[2]}` };
}
/** Slot k runs from k − 1 to k s (RC 5.3 part B item 3, export_map.json timelineStart / duration). */
export function g07Slot(s: StoredFrame, fps: number): Diff | undefined {
  const slot = Number(G07_NAME.exec(s.file)![1]), from = fps * (slot - 1), to = fps * slot;
  return s.frame >= from && s.frame < to ? undefined
    : { part: 'frame', path: `frames/export-cut/${s.file}`, expected: `a frame of slot ${slot}, ${from}–${to - 1}`, actual: s.frame, note: 'the name\'s frame is outside its slot (RC 5.3 part B item 3)' };
}
export const G07: GoldenSpec = {
  golden: 'G-07', frames: 'frames/export-cut', probe: 'exports/G-07-effects-subset.ffprobe.json', count: 36, frameOf: g07Frame, check: g07Slot,
  assetId: /^g07-(S3[abc])-\d+$/,
  store: { S3a: 'synthetic/S3a-gradient-1080x1920.png', S3b: 'synthetic/S3b-corpus-frame-tos-action-13s-1080x1920.png', S3c: 'synthetic/S3c-text-on-alpha-1080x1920.png' },
};

/** Every file of the stored frame folder, by the golden's rule, sorted by frame; two files naming one frame are refused. */
export function storedFrames(spec: GoldenSpec, names: string[], fps: number): StoredFrame[] {
  const out = names.sort().map(n => spec.frameOf(n, fps)), seen = new Map<number, string>();
  for (const s of out) {
    if (seen.has(s.frame)) throw Error(`${spec.frames}/${seen.get(s.frame)} and ${spec.frames}/${s.file} both show frame ${s.frame}`);
    seen.set(s.frame, s.file);
  }
  return out.sort((a, b) => a.frame - b.frame);
}

// ---- A14: stream facts.
export type StreamFacts = {
  container: { formatName: string; majorBrand: string | null };
  video: { codec: string; profile: string | null; width: number; height: number; fps: string; frames: number; startS: number | null; durationS: number };
  audio: { codec: string; sampleRate: number | null; channels: number | null; startS: number | null; durationS: number | null } | null;
};
const keys = (v: unknown) => v && typeof v === 'object' ? Object.keys(v).join(', ') || '(none)' : typeof v;
const num = (v: unknown) => typeof v === 'number' ? v : typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : NaN;
/** The A14 facts of an ffprobe `-show_format -show_streams` JSON; a missing field is refused by name (`label` names the file). */
export function streamFacts(probe: unknown, label: string): StreamFacts {
  const p = (probe ?? {}) as { streams?: Rec[]; format?: Rec }, streams = Array.isArray(p.streams) ? p.streams : undefined;
  if (!streams || !p.format || typeof p.format !== 'object') throw Error(`${label} has no streams list or format object (its top-level keys: ${keys(probe)})`);
  const v = streams.find(s => s?.codec_type === 'video'), a = streams.find(s => s?.codec_type === 'audio'), f = p.format;
  if (!v) throw Error(`${label} has no video stream`);
  const need = (o: Rec, k: string, what: string) => { if (o[k] === undefined || o[k] === null) throw Error(`${label}: the ${what} has no '${k}' (its keys: ${keys(o)})`); return o[k]; };
  const frames = num(v.nb_read_frames ?? v.nb_frames);
  if (!Number.isFinite(frames)) throw Error(`${label}: the video stream has no nb_read_frames or nb_frames (its keys: ${keys(v)})`);
  const durationS = num(need(v, 'duration', 'video stream'));
  if (!Number.isFinite(durationS)) throw Error(`${label}: the video stream's duration is not a number`);
  const tags = (f.tags && typeof f.tags === 'object' ? f.tags : {}) as Rec, seconds = (x: Json | undefined) => { const s = num(x); return Number.isFinite(s) ? s : null; };
  return {
    container: { formatName: String(need(f, 'format_name', 'format')), majorBrand: tags.major_brand === undefined ? null : String(tags.major_brand) },
    video: { codec: String(need(v, 'codec_name', 'video stream')), profile: v.profile === undefined ? null : String(v.profile), width: num(need(v, 'width', 'video stream')),
      height: num(need(v, 'height', 'video stream')), fps: String(need(v, 'r_frame_rate', 'video stream')), frames, startS: seconds(v.start_time), durationS },
    audio: a ? { codec: String(need(a, 'codec_name', 'audio stream')), sampleRate: a.sample_rate === undefined ? null : num(a.sample_rate), channels: a.channels === undefined ? null : num(a.channels),
      startS: seconds(a.start_time), durationS: seconds(a.duration) } : null,
  };
}
// The A/V rule (F3). Ticket l.187: "A/V offset ≤ 1 frame". RC 5.3 part A's "Audio − video" column is the audio end less the video
// end, and "in" means inside A14's window [0, 21.4) ms (D54 C-12, EX-P05: 0 ≤ audio − video < 21.4 ms, AAC padding to whole
// 1024-sample frames). Without AAC (T16a L3, Q-F) the end keeps the 1-frame rule. The start offset keeps the 1-frame rule always.
export const AAC_WINDOW_MS = 21.4;
const ms = (s: number) => Math.round(s * 1e6) / 1e3;
/** Our A/V numbers in ms (rounded to 1 µs, the precision of ffprobe's times): audio end − video end, audio start − video start. */
export function avOffsets(f: StreamFacts): { audioMinusVideoMs: number; startOffsetMs: number } | null {
  const a = f.audio, v = f.video;
  if (!a || a.startS === null || a.durationS === null || v.startS === null) return null;
  return { audioMinusVideoMs: ms(a.startS + a.durationS - v.startS - v.durationS), startOffsetMs: ms(a.startS - v.startS) };
}
function avDiffs(ours: StreamFacts): Diff[] {
  if (!ours.audio) return [];
  const o = avOffsets(ours);
  if (!o) return [{ part: 'frame', path: 'exports.audio.avOffset', expected: 'start_time and duration of our audio and video streams', actual: null, note: 'the A/V offset cannot be measured' }];
  const [n, d = 1] = ours.video.fps.split('/').map(Number), frameMs = 1000 * d / n, frame = `${frameMs.toFixed(3)} ms`, diffs: Diff[] = [];
  const aac = ours.audio.codec === 'aac', end = o.audioMinusVideoMs;
  if (aac ? !(end >= 0 && end < AAC_WINDOW_MS) : !(Math.abs(end) <= frameMs))
    diffs.push({ part: 'frame', path: 'exports.audio.audioMinusVideoMs', expected: aac ? `0 <= audio − video < ${AAC_WINDOW_MS} ms (EX-P05, D54 C-12)` : `|audio − video| <= ${frame} (1 frame; not AAC: T16a L3, Q-F)`, actual: end, note: 'audio end − video end' });
  if (!(Math.abs(o.startOffsetMs) <= frameMs)) diffs.push({ part: 'frame', path: 'exports.audio.startOffsetMs', expected: `|audio start − video start| <= ${frame} (1 frame, ticket l.187)`, actual: o.startOffsetMs, note: 'audio start − video start' });
  return diffs;
}
export const DURATION_TOLERANCE_S = 0.001;
/** Ours against the stored facts, then the A/V rule on ours. */
export const compareFacts = (theirs: StreamFacts, ours: StreamFacts): Diff[] => [...storedDiffs(theirs, ours), ...avDiffs(ours)];
/** Ours against the stored facts only. A field the stored JSON lacks (major brand, profile, sample rate, channels) is not compared. */
export function storedDiffs(theirs: StreamFacts, ours: StreamFacts): Diff[] {
  const diffs: Diff[] = [], check = (at: string, a: Json, b: Json, ok = a === b) => { if (!ok) diffs.push({ part: 'frame', path: `exports.${at}`, expected: a, actual: b }); };
  check('container.formatName', theirs.container.formatName, ours.container.formatName);
  if (theirs.container.majorBrand !== null) check('container.majorBrand', theirs.container.majorBrand, ours.container.majorBrand);
  const tv = theirs.video, ov = ours.video;
  check('video.codec', tv.codec, ov.codec);
  if (tv.profile !== null) check('video.profile', tv.profile, ov.profile);
  check('video.size', [tv.width, tv.height], [ov.width, ov.height], tv.width === ov.width && tv.height === ov.height);
  check('video.fps', tv.fps, ov.fps);
  check('video.frames', tv.frames, ov.frames);
  check('video.durationS', tv.durationS, ov.durationS, Math.abs(tv.durationS - ov.durationS) <= DURATION_TOLERANCE_S);
  if (!theirs.audio || !ours.audio) check('audio', theirs.audio === null ? 'no audio stream' : 'an audio stream', ours.audio === null ? 'no audio stream' : 'an audio stream');
  else {
    check('audio.codec', theirs.audio.codec, ours.audio.codec);
    if (theirs.audio.sampleRate !== null) check('audio.sampleRate', theirs.audio.sampleRate, ours.audio.sampleRate);
    if (theirs.audio.channels !== null) check('audio.channels', theirs.audio.channels, ours.audio.channels);
  }
  return diffs;
}
/** ffprobe of our export, counting frames, in the stored JSONs' form. */
export function probeFile(file: string): unknown {
  const r = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-show_format', '-show_streams', '-of', 'json', file], { maxBuffer: 1 << 28 });
  if (r.status !== 0) throw Error(`ffprobe ${file}: ${String(r.stderr ?? r.error).slice(-400)}`);
  return JSON.parse(r.stdout.toString());
}

// ---- Media: the replay's fixture asset ids become '@<fixture>'.
export function withPlaceholders(spec: GoldenSpec, doc: ProjectDocument): { doc: ProjectDocument; used: string[] } {
  const out = structuredClone(doc), used = new Set<string>();
  for (const i of out.items) {
    const id = i.metadata?.assetId;
    if (id === undefined) continue;
    const m = spec.assetId.exec(String(id));
    if (!m) throw Error(`Item ${i.id} shows asset ${id}; the ${spec.golden} export runs ${Object.keys(spec.store).join(', ')} only`);
    used.add(m[1]); i.metadata = { ...i.metadata, assetId: `@${m[1]}` };
  }
  return { doc: out, used: [...used].sort() };
}
export async function mediaFiles(spec: GoldenSpec, used: string[], given: Record<string, string>, store: string | undefined) {
  const extra = Object.keys(given).filter(k => !used.includes(k));
  if (extra.length) throw Error(`--media ${extra.join(', ')}: the exported state has no item of ${extra.join(' or ')}`);
  const files: Record<string, string> = {}, rows: Json[] = [];
  for (const name of used) {
    if (given[name] !== undefined) {
      const f = path.resolve(given[name]);
      rows.push({ name, file: f, bytes: (await stat(f)).size, sha256: await sha256(f), check: 'recorded, not checked (--media)' }); files[name] = f;
      continue;
    }
    if (!store) throw Error(`CUTFRAME_FIXTURES must name the fixture store for ${name}, or pass --media ${name}=<file>`);
    const s = await storeFile(spec.store[name], store);
    rows.push({ name, ...s, check: 'fixture manifest (size and SHA-256)' }); files[name] = s.file;
  }
  return { files, rows };
}

// ---- The comparison.
/** Exports `doc` in full and returns the file, or the export's error. `media` maps each '@<key>' to a file. */
export type Exporter = (doc: ProjectDocument, media: Record<string, string>, out: string) => Promise<{ file: string } | { error: Json }>;
const browserExport = (title: string, port?: number): Exporter => async (doc, media, out) => {
  const [run] = await exportRanges(doc, media, [[0, exportPlan(doc).count - 1]], out, { port, title, full: true, persistent: true });
  return run.file ? { file: run.file } : { error: run.error ?? null };
};
export type GoldenExportOptions = { media?: Record<string, string>; store?: string; port?: number; exporter?: Exporter };
/** The export comparison runG02 / runG07 call (`export` option) with the exported state, where it was taken and the report directory. */
export type GoldenExport = (doc: ProjectDocument, at: string, out: string) => Promise<{ diffs: Diff[]; summary: Json }>;
export function compareGoldenExport(spec: GoldenSpec, referenceDir: string, o: GoldenExportOptions = {}): GoldenExport {
  const bad = Object.keys(o.media ?? {}).filter(k => !(k in spec.store));
  if (bad.length) throw Error(`--media ${bad.join(', ')}: ${spec.golden} takes ${Object.keys(spec.store).map(k => `${k}=<file>`).join(', ')}`);
  return async (doc, _at, out): Promise<{ diffs: Diff[]; summary: Json }> => {
    const base = await realpath(referenceDir), within = async (rel: string) => {
      const f = await realpath(path.join(base, rel)).catch(() => { throw Error(`No ${rel} in ${referenceDir}`); });
      if (!inside(base, f)) throw Error(`${rel} escapes the reference directory`);
      return f;
    };
    const fps = fpsOf(doc), plan = exportPlan(doc), { width: W, height: H } = doc.size ?? { width: 1080, height: 1920 };
    // A full export drops a leading gap (§53.8.2), so a stored frame index and a timeline frame could differ: refused, not guessed.
    if (plan.shiftMs > 0) throw Error(`The exported state starts with a ${plan.shiftMs} ms gap, which Cutframe's full export drops (§53.8.2); stored frame indices cannot be placed on the timeline`);
    const folder = await within(spec.frames), stored = storedFrames(spec, await readdir(folder), fps), theirs = streamFacts(JSON.parse(await readFile(await within(spec.probe), 'utf8')), spec.probe);
    const diffs: Diff[] = [];
    if (stored.length !== spec.count) diffs.push({ part: 'frame', path: spec.frames, expected: `${spec.count} stored frames`, actual: stored.length, note: 'RC 5.3 part B item 1' });
    for (const s of stored) { const d = spec.check?.(s, fps); if (d) diffs.push(d); }
    const placed = withPlaceholders(spec, doc), media = await mediaFiles(spec, placed.used, o.media ?? {}, o.store ?? process.env.CUTFRAME_FIXTURES);
    const run = await (o.exporter ?? browserExport(`${spec.golden} export`, o.port))(placed.doc, media.files, out);
    if ('error' in run) {
      diffs.push({ part: 'frame', path: 'export', expected: 'a completed export', actual: run.error, note: 'every stored frame and stream fact is uncompared' });
      return { diffs, summary: { fps, minSsim: MIN_SSIM, stored: stored.length, media: media.rows, export: { error: run.error }, rows: [] } };
    }
    // differ counts stored-vs-ours differences only; the A/V rule on ours has its own count (review N7).
    const ours = streamFacts(probeFile(run.file), 'our export'), factDiffs = storedDiffs(theirs, ours), avFails = avDiffs(ours);
    diffs.push(...factDiffs, ...avFails);
    const inPlan = stored.filter(s => s.frame < ours.video.frames);
    for (const s of stored.filter(s => s.frame >= ours.video.frames)) diffs.push({ part: 'frame', path: `${spec.frames}/${s.file}`, expected: `frame ${s.frame}`, actual: null, note: `past the end of our export (${ours.video.frames} frames)` });
    // Our frames are decoded at the document's size; a file of another size cannot be (F13): one diff, every row unscored.
    const sized = ours.video.width === W && ours.video.height === H;
    if (!sized) diffs.push({ part: 'frame', path: 'export.size', expected: [W, H], actual: [ours.video.width, ours.video.height], note: 'our export is not the document\'s size, so no frame is decoded; every stored frame is uncompared' });
    const exported = sized && inPlan.length ? decodeFrames(run.file, inPlan.map(s => s.frame), W, H) : new Map<number, Uint8Array>(), rows: Rec[] = [];
    for (const s of inPlan) {
      const png = path.join(folder, s.file), at = `${spec.frames}/${s.file}`;
      const row: Rec = { file: s.file, frame: s.frame, ...(s.label ? { label: s.label } : {}), ssim: null };
      rows.push(row);
      if (!sized) continue;
      const size = videoSize(png);
      if (size.width !== W || size.height !== H) { diffs.push({ part: 'frame', path: `${at}.size`, expected: [W, H], actual: [size.width, size.height] }); continue; }
      const value = row.ssim = ssim(exported.get(s.frame)!, decodeFrames(png, [0], W, H).get(0)!, W, H);
      if (value < MIN_SSIM) diffs.push({ part: 'frame', path: `${at}.ssim`, expected: `>= ${MIN_SSIM}`, actual: value, note: `frame ${s.frame}${s.label ? `, ${s.label}` : ''}` });
    }
    const scored = rows.map(r => r.ssim).filter((v): v is number => typeof v === 'number');
    return { diffs, summary: { fps, minSsim: MIN_SSIM, durationToleranceS: DURATION_TOLERANCE_S, file: run.file, stored: stored.length, scored: scored.length,
      failed: scored.filter(v => v < MIN_SSIM).length, lowestSsim: scored.length ? Math.min(...scored) : null,
      facts: { stored: theirs as unknown as Json, ours: ours as unknown as Json, differ: factDiffs.length, avRuleFailures: avFails.length, avOffsetsMs: { stored: avOffsets(theirs), ours: avOffsets(ours) } }, media: media.rows, rows } };
  };
}
