// SPDX-License-Identifier: AGPL-3.0-only
// Export dialog settings model (findings §7 "Export dialog", part 3 §44.8 / §46.15; T16 plan W2). Pure: no DOM, no store.
// Presets are (resolution, bitrate) pairs; Custom keeps the current values; editing a field re-matches a preset.
// Times are seconds; the range slider steps 100 ms, PageUp / PageDown move 1 s.
import type { ProjectDocument } from '../store/model';
import { outputSize } from './prep';
import type { Resolution } from './prep';
import { exportFilename } from './pipeline';
import { rangeFrameSpan } from '../render/model';
import type { Container as ExportFormat } from './webm';

export type { Resolution, ExportFormat };
export type PresetId = 'instagram' | 'youtube-shorts' | 'high-quality' | 'balanced' | 'small-file' | 'custom';
export type Preset = { id: PresetId; label: string; resolution: Resolution; bitrate: number };

/** Dialog order. Custom has no values of its own: choosing it keeps the current ones (part 3 §44.8). */
export const PRESETS: readonly Preset[] = [
  { id: 'instagram', label: 'Instagram / TikTok', resolution: '1080p', bitrate: 20 },
  { id: 'youtube-shorts', label: 'YouTube Shorts', resolution: '1080p', bitrate: 20 },
  { id: 'high-quality', label: 'High Quality', resolution: 'original', bitrate: 35 },
  { id: 'balanced', label: 'Balanced', resolution: 'original', bitrate: 10 },
  { id: 'small-file', label: 'Small File', resolution: '720p', bitrate: 5 },
  { id: 'custom', label: 'Custom', resolution: 'original', bitrate: 15 },
];
/** Dialog order: 4K, 1440p, Original, 1080p, 720p, 480p. */
export const RESOLUTIONS: readonly Resolution[] = ['4k', '1440p', 'original', '1080p', '720p', '480p'];

export const MIN_BITRATE = 5;
const CAPS: Record<Resolution, number> = { '480p': 8, '720p': 15, '1080p': 30, original: 40, '1440p': 40, '4k': 50 };
/** The resolution's cap, for MP4 and WebM alike (lane A, 14 Nov: WebM takes MP4's per-resolution caps). */
export const bitrateCap = (r: Resolution) => CAPS[r];
/** Integer in [5, cap of the resolution]; a typed 45 becomes the cap (W3-RF-08). */
export const clampBitrate = (r: Resolution, mbps: number) => Math.min(CAPS[r], Math.max(MIN_BITRATE, Math.round(mbps)));

export const RANGE_STEP = 0.1;
export const RANGE_PAGE = 1;
const tenths = (s: number) => Math.round(s * 10) / 10;

/** format: absent means MP4 (the dialog opens on MP4 · H.264, ticket l.182). WebM has MP4's resolutions and caps (lane A, 14 Nov). */
export type ExportSettings = { preset: PresetId; resolution: Resolution; bitrate: number; filename: string; start: number; end: number; format?: ExportFormat };

/** The dialog's opening state: Instagram / TikTok, 1080p, 20 Mbps, empty filename, whole timeline. */
export function defaultSettings(durationSeconds: number): ExportSettings {
  return { preset: 'instagram', resolution: '1080p', bitrate: 20, filename: '', start: 0, end: durationSeconds };
}

/** The first non-custom preset with exactly this resolution and bitrate, else Custom. */
export function matchPreset(resolution: Resolution, bitrate: number): PresetId {
  return PRESETS.find(p => p.id !== 'custom' && p.resolution === resolution && p.bitrate === bitrate)?.id ?? 'custom';
}
// Spec (findings l.116): an edit selects the non-custom preset with exactly that resolution + bitrate, else Custom. It does not say
// which one wins on a tie (Instagram / YouTube Shorts), so "the selected preset stays if it still matches, else the first match"
// is the D26 default, not from spec.
const rematch = (s: ExportSettings): ExportSettings => {
  const cur = PRESETS.find(p => p.id === s.preset);
  return { ...s, preset: cur && cur.id !== 'custom' && cur.resolution === s.resolution && cur.bitrate === s.bitrate ? cur.id : matchPreset(s.resolution, s.bitrate) };
};

export function applyPreset(s: ExportSettings, id: PresetId): ExportSettings {
  const p = PRESETS.find(x => x.id === id);
  return !p || p.id === 'custom' ? { ...s, preset: 'custom' } : { ...s, preset: p.id, resolution: p.resolution, bitrate: p.bitrate };
}
/** A resolution change lowers the bitrate to the new cap when above it, then re-matches. */
export const setResolution = (s: ExportSettings, resolution: Resolution): ExportSettings =>
  rematch({ ...s, resolution, bitrate: clampBitrate(resolution, s.bitrate) });
/** Non-finite input is ignored; otherwise integer, 5…cap. */
export const setBitrate = (s: ExportSettings, mbps: number): ExportSettings =>
  Number.isFinite(mbps) ? rematch({ ...s, bitrate: clampBitrate(s.resolution, mbps) }) : s;

/** Output W×H by the long-edge rule with even rounding (prep.ts outputSize). */
export const outputDimensions = (doc: Pick<ProjectDocument, 'size'>, resolution: Resolution) => outputSize(doc, resolution);

const seconds = (s: ExportSettings) => Math.max(0, s.end - s.start);
/** Mbps × s ÷ 8, rounded to whole MB. */
export const estimateMB = (s: ExportSettings) => Math.round(s.bitrate * seconds(s) / 8);
/** Footer text (lane R s4, Xapp's dialog): the unrounded MB decides, "~N.N GB" from 1000 MB, otherwise "~N MB" with no minimum; with no
 *  duration (a range of 0, which only a timeline of 0 has) the bitrate, "N Mbps". estimateMB's rounding is not used here. */
export function estimateLabel(s: ExportSettings): string {
  const sec = seconds(s), mb = s.bitrate * sec / 8;
  if (!(sec > 0)) return `${s.bitrate} Mbps`;
  return mb >= 1000 ? `~${(mb / 1000).toFixed(1)} GB` : `~${Math.round(mb)} MB`;
}
/** The dialog footer (lane R s4): the format uppercased, " · ", then the estimate or the bitrate. */
export const estimateFooter = (format: string, s: ExportSettings) => `${format.toUpperCase()} · ${estimateLabel(s)}`;

/** Slider moves keep the 100 ms grid, stay inside 0…duration and leave at least one step between the thumbs. The end never passes the
 *  duration: on a duration off the grid it can stop less than one step above the start (landing review P1-1). */
export const setStart = (s: ExportSettings, t: number): ExportSettings =>
  Number.isFinite(t) ? { ...s, start: Math.min(Math.max(0, tenths(t)), tenths(s.end - RANGE_STEP)) } : s;
export const setEnd = (s: ExportSettings, t: number, durationSeconds: number): ExportSettings =>
  Number.isFinite(t) ? { ...s, end: Math.max(Math.min(durationSeconds, tenths(t)), Math.min(durationSeconds, tenths(s.start + RANGE_STEP))) } : s;
/** Keyboard step for a thumb: arrows 100 ms, PageUp / PageDown 1 s. */
export function rangeKeyDelta(key: string): number {
  return key === 'ArrowRight' || key === 'ArrowUp' ? RANGE_STEP : key === 'ArrowLeft' || key === 'ArrowDown' ? -RANGE_STEP
    : key === 'PageUp' ? RANGE_PAGE : key === 'PageDown' ? -RANGE_PAGE : 0;
}

/** True when the range is the whole timeline: then no range is sent. */
export const isWholeRange = (s: ExportSettings, durationSeconds: number) => s.start <= 0 && s.end >= durationSeconds;
/** Frames [floor(start × fps), ceil(end × fps) − 1], by the export plan's own rounding (render/model rangeFrameSpan, review F5). */
export function rangeFrames(startS: number, endS: number, fps: number): { first: number; last: number } {
  if (!(endS > startS)) throw new Error(`Export range is empty: ${startS} to ${endS} s`);
  return rangeFrameSpan(startS, endS, fps);
}

/** Name offered in the dialog and sent: the typed name, else the project title (plan OQ8, D57), with .mp4 (.webm for WebM). */
export const defaultFilename = (s: Pick<ExportSettings, 'filename' | 'format'>, title: string | undefined) => exportFilename(s.filename, title, s.format);
