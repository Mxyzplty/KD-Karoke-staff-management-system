// SPDX-License-Identifier: AGPL-3.0-only
// Export jobs (agent tool contracts exportProject / getExportStatus): startExport returns a render id at once and runs the
// export in the background; the status is rendering → completed (with a download URL) or failed (with the §12 class).
// cancelExport stops a run as USER_CANCELLED; a new export of the same project stops the older one as SUPERSEDED.
// MP4 or WebM (T16 W8).
import { countExport } from '../settings/meter';
import { StoreError } from '../store/model';
import { classifyExportError, ExportError } from './errors';
import type { ExportFailure } from './errors';
import { verifyOutput } from './integrity';
import { exportRecord, recordExport } from './job';
import { runExport } from './pipeline';
import type { ExportOptions, ExportResult, Progress } from './pipeline';
import { keepExportFile, releaseExportFile } from './sinks';

export type ExportFormat = 'mp4' | 'webm';
export type ExportStatus = {
  status: 'rendering' | 'completed' | 'failed'; downloadUrl?: string; error?: ExportFailure; progress: Progress | null; result?: ExportResult;
};
type Job = { id: string; projectKey: string; controller: AbortController; state: ExportStatus; done: Promise<ExportStatus> };
const jobs = new Map<string, Job>();
const active = new Map<string, string>();

/** Starts an export; the project key (default: the document id) decides which older export it supersedes. */
export function startExport(options: ExportOptions & { format?: ExportFormat; projectKey?: string }): string {
  // T16 W8: webm takes the WebM path (webm.ts); any other value is still refused.
  if (options.format && options.format !== 'mp4' && options.format !== 'webm') throw new StoreError('NOT_IMPLEMENTED', `Export as ${options.format} is not available yet; export as MP4.`);
  const id = crypto.randomUUID(), projectKey = options.projectKey ?? String(options.doc?.id ?? 'project');
  const older = active.get(projectKey);
  if (older) jobs.get(older)?.controller.abort(new ExportError('SUPERSEDED', `Export superseded by a newer export ${id}`));
  active.set(projectKey, id);
  const controller = new AbortController();
  // A signal already aborted never fires 'abort': the export is cancelled at once.
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else options.signal?.addEventListener('abort', () => controller.abort(options.signal!.reason), { once: true });
  const state: ExportStatus = { status: 'rendering', progress: null };
  const done = runExport({ ...options, signal: controller.signal, onProgress: p => { state.progress = p; options.onProgress?.(p); } }).then(
    // G-03: the finished file is read back before the job reports success; a damaged file fails the job (integrity.ts) as
    // ENCODE_ERROR (no spec names a code for it; G-03's damage is an encoder fault). Only jobs started here are checked:
    // a caller of runExport directly gets an unchecked result.
    async result => { await verifyOutput(result.blob, { frames: result.frames, fps: result.fps }); return result; },
  ).then(
    async result => {
      // Every finished export is recorded in Library → Exports (ticket l.185, T16 W5); a failed write never fails the export.
      await recordExport(options.store, exportRecord(id, projectKey, options.title ?? '', result, new Date())).catch(e => console.warn('Export record not saved', e));
      // D30 Q-G: an OPFS file stays out of the stale sweep while its download link lives (until releaseExport).
      if (result.sink === 'opfs' && result.sinkName) keepExportFile(result.sinkName);
      state.status = 'completed'; state.result = result; state.downloadUrl = URL.createObjectURL(result.blob); countExport(); return state;
    },
    // An aborted job fails as its abort reason (USER_CANCELLED, SUPERSEDED), also when a hung decode then times out.
    e => { state.status = 'failed'; state.error = classifyExportError(controller.signal.aborted ? controller.signal.reason : e); return state; },
  ).finally(() => { if (active.get(projectKey) === id) active.delete(projectKey); });
  jobs.set(id, { id, projectKey, controller, state, done });
  return id;
}
export function getExportStatus(id: string): ExportStatus {
  const job = jobs.get(id);
  if (!job) throw new StoreError('NOT_FOUND', `No export ${id}.`);
  return job.state;
}
export function cancelExport(id: string) {
  const job = jobs.get(id);
  if (job && job.state.status === 'rendering') job.controller.abort(new ExportError('USER_CANCELLED', 'Export cancelled by user'));
}
/** Resolves once the export has completed or failed. */
export function awaitExport(id: string): Promise<ExportStatus> {
  const job = jobs.get(id);
  if (!job) return Promise.reject(new StoreError('NOT_FOUND', `No export ${id}.`));
  return job.done;
}
/** Forgets a finished export and revokes its download URL. */
export function releaseExport(id: string) {
  const job = jobs.get(id);
  if (!job || job.state.status === 'rendering') return;
  if (job.state.downloadUrl) URL.revokeObjectURL(job.state.downloadUrl);
  if (job.state.result?.sink === 'opfs' && job.state.result.sinkName) releaseExportFile(job.state.result.sinkName);
  jobs.delete(id);
}
export { runExport, classifyExportError };
export type { ExportOptions, ExportResult, Progress };
