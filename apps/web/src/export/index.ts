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
import { exportRecord, listExports, recordExport } from './job';
import type { ExportRecord } from './job';
import type { ProjectStore } from '../store/database';
import { runExport } from './pipeline';
import type { ExportOptions, ExportResult, Progress } from './pipeline';
import { deferRelease, keepExportFile, releaseExportFile, removeExportFile } from './sinks';

export type ExportFormat = 'mp4' | 'webm';
export type ExportStatus = {
  status: 'rendering' | 'completed' | 'failed'; downloadUrl?: string; error?: ExportFailure; progress: Progress | null;
  /** After releaseExport, without its blob (fileSizeBytes keeps the size). */
  result?: ExportResult;
  /** The finished file's size in bytes, set at completion. */
  fileSizeBytes?: number;
  /** On failure: the thrown error's own message, '' when it has none (getExportStatus's agent row, Xapp client C l.11464). */
  errorMessage?: string;
};
type Job = { id: string; projectKey: string; controller: AbortController; state: ExportStatus; done: Promise<ExportStatus> };
const jobs = new Map<string, Job>();
const active = new Map<string, string>();
/** The latest completed export per project key (review r1 F9). */
const completed = new Map<string, string>();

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
    // Review r1 F2: a cancel or a supersede that lands before or during the check, or while the record is written, still ends the
    // job: no Library record (one just written is taken out again), and the finished OPFS file is removed.
    async result => {
      try {
        controller.signal.throwIfAborted();
        await verifyOutput(result.blob, { frames: result.frames, fps: result.fps });
        controller.signal.throwIfAborted();
        // Every finished export is recorded in Library → Exports (ticket l.185, T16 W5); a failed write never fails the export.
        const record = exportRecord(id, projectKey, options.title ?? '', result, new Date());
        const saved = await recordExport(options.store, record).then(() => true, e => { console.warn('Export record not saved', e); return false; });
        if (controller.signal.aborted && saved) try { await options.store.deleteRow('settings', record.id); } catch { /* the abort still ends the job */ }
        controller.signal.throwIfAborted();
      } catch (e) {
        if (controller.signal.aborted && result.sink === 'opfs' && result.sinkName) await removeExportFile(result.sinkName).catch(() => undefined);
        throw e;
      }
      return result;
    },
  ).then(
    result => {
      // D30 Q-G: an OPFS file stays out of the stale sweep while its download link lives (until releaseExport).
      if (result.sink === 'opfs' && result.sinkName) keepExportFile(result.sinkName);
      state.status = 'completed'; state.result = result; state.fileSizeBytes = result.blob.size; state.downloadUrl = URL.createObjectURL(result.blob); countExport();
      // Review r1 F9 (D26, lane A): each project keeps its latest completed file; the one it replaces is released.
      const older = completed.get(projectKey); completed.set(projectKey, id);
      if (older) releaseExport(older);
      changed();
      return state;
    },
    // An aborted job fails as its abort reason (USER_CANCELLED, SUPERSEDED), also when a hung decode then times out.
    e => {
      const cause = controller.signal.aborted ? controller.signal.reason : e, message = (cause as { message?: unknown } | null)?.message;
      state.status = 'failed'; state.error = classifyExportError(cause); state.errorMessage = typeof message === 'string' ? message : ''; return state;
    },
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
/** Revokes a finished export's download URL, drops its blob and lets the stale sweep take its OPFS file. The job stays known:
 *  getExportStatus keeps its status and fileSizeBytes, with no downloadUrl (review r1 F9). While the open success modal shows the
 *  export (holdExport), the release waits until the modal lets go of it (D26, lane C). */
export function releaseExport(id: string) {
  const job = jobs.get(id);
  if (!job || job.state.status === 'rendering' || deferRelease(id, () => releaseExport(id))) return;
  if (job.state.downloadUrl) URL.revokeObjectURL(job.state.downloadUrl);
  delete job.state.downloadUrl;
  const result = job.state.result;
  if (!result) return;
  if (result.sink === 'opfs' && result.sinkName) releaseExportFile(result.sinkName);
  // The released result keeps every field but the blob, so the file's memory is freed; its size stays in fileSizeBytes.
  const { blob: _blob, ...kept } = result;
  job.state.result = kept as ExportResult;
  changed();
}

/** Listeners that follow completed and released exports (Library → Exports; review r2 N2). */
const watchers = new Set<() => void>();
function changed() { for (const l of watchers) l(); }
/** Library → Exports: onRecords gets the records now and again after each completed or released export, so the list shows a new row
 *  and drops a revoked link without a reload (review r2 N2). Only the latest load is passed on. Returns the unsubscribe. */
export function watchExports(store: Pick<ProjectStore, 'rowsIn'>, onRecords: (records: ExportRecord[]) => void, onError: (e: unknown) => void) {
  let live = true, seq = 0;
  const load = () => {
    const n = ++seq;
    void listExports(store).then(r => { if (live && n === seq) onRecords(r); }, e => { if (live && n === seq) onError(e); });
  };
  watchers.add(load); load();
  return () => { live = false; watchers.delete(load); };
}
export { runExport, classifyExportError };
export type { ExportOptions, ExportResult, Progress };
