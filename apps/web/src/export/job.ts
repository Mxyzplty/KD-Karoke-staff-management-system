// SPDX-License-Identifier: AGPL-3.0-only
// The export job's runtime texts and records (part 3 §45.6, findings §7 progress steps, part 3 §44.8 success modal; T16 plan W5):
// the top-bar label, the progress steps in Xapp's order, the success modal's duration and size, and the Library → Exports records.
// No DOM: editor/export-job.tsx lays these out.
import type { ProjectStore } from '../store/database';
import type { ExportResult, Progress } from './pipeline';
import { isSinkMessage } from './sinks';

/** Findings §7 l.120, in Xapp's order. "Upload to cloud" only when cloud sync is on (ticket l.184); Cutframe has no export upload,
 *  so the editor passes false. */
export const STEP_LABELS = {
  fonts: 'Load fonts', assets: 'Download assets', graphics: 'Render motion graphics', audio: 'Mix audio', encode: 'Encode video', upload: 'Upload to cloud',
} as const;
export type StepId = keyof typeof STEP_LABELS;
export type StepState = 'pending' | 'active' | 'done';
export const exportSteps = (cloudSync: boolean): StepId[] => ['fonts', 'assets', 'graphics', 'audio', 'encode', ...(cloudSync ? ['upload' as const] : [])];

/** Where each step stands. Before the first progress event the run is in its preparation (fonts, sources); Cutframe renders motion
 *  graphics, mixes audio and encodes in one frame loop, so those three run together until finalize, which leaves only the encoder. */
export function stepStates(steps: StepId[], progress: Progress | null, finished: boolean): Record<StepId, StepState> {
  const state = (id: StepId): StepState => {
    if (finished) return 'done';
    if (!progress) return id === 'fonts' ? 'active' : 'pending';
    if (id === 'fonts' || id === 'assets') return 'done';
    if (id === 'upload') return 'pending';
    if (progress.phase === 'finalize') return id === 'encode' ? 'active' : 'done';
    return 'active';
  };
  return Object.fromEntries(steps.map(id => [id, state(id)])) as Record<StepId, StepState>;
}

/** "Exporting N %" (part 3 §45.6). Whole percent rounded down, so 100 % shows only on the last frame. */
export const topBarLabel = (progress: Progress | null) => `Exporting ${Math.floor(progress?.percent ?? 0)} %`;
/** The ETA as "m:ss left", null until the pipeline has one. */
export function etaLabel(progress: Progress | null): string | null {
  if (progress?.etaMs == null) return null;
  const s = Math.ceil(progress.etaMs / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} left`;
}
/** m:ss.d with the tenths rounded, carrying into the seconds (0:04.96 → 0:05.0, never Xapp's "0:04.10"; part 3 §44.8). */
export function durationLabel(seconds: number): string {
  const t = Math.round(seconds * 10), m = Math.floor(t / 600), s = (t % 600) / 10;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
}
/** The size in MiB with one decimal, labelled "MB" as Xapp's modal does (part 3 §44.8). */
export const sizeLabel = (bytes: number) => `${(bytes / 2 ** 20).toFixed(1)} MB`;

/** The success modal's "Export notes": every message except the sink's destination line (an internal storage name; lane C ruling). */
export const userMessages = (messages: string[]) => messages.filter(m => !isSinkMessage(m));

/** A Library → Exports row (ticket l.185, T01). Kept in the settings store under "export:<render id>", like the journal rows.
 *  The file itself is not stored: its download link lives as long as the job in this tab (export/index.ts). */
export type ExportRecord = {
  id: string; renderId: string; projectId: string; title: string; filename: string; bytes: number; frames: number; fps: number;
  durationS: number; width: number; height: number; codec: string; created_at: string;
};
export const RECORD_PREFIX = 'export:';
export function exportRecord(renderId: string, projectId: string, title: string, result: ExportResult, at: Date): ExportRecord {
  return {
    id: `${RECORD_PREFIX}${renderId}`, renderId, projectId, title, filename: result.filename, bytes: result.blob.size, frames: result.frames,
    fps: result.fps, durationS: result.frames / result.fps, width: result.size.width, height: result.size.height, codec: result.codec, created_at: at.toISOString(),
  };
}
export const recordExport = (store: Pick<ProjectStore, 'putRow'>, record: ExportRecord) => store.putRow('settings', record);
/** Newest first. */
export async function listExports(store: Pick<ProjectStore, 'rows'>): Promise<ExportRecord[]> {
  return (await store.rows<ExportRecord>('settings')).filter(r => typeof r.id === 'string' && r.id.startsWith(RECORD_PREFIX))
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}
