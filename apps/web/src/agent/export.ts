// SPDX-License-Identifier: AGPL-3.0-only
// Agent export (agent tool contracts exportProject / getExportStatus, #36–40; T16 plan W16, K8; RC 5.7): exportProject starts an
// export of the open project in this tab and returns its render id at once; getExportStatus polls it. Its settings are the call's, else the
// last-used ones of this page load, else the defaults (export/last-used.ts, Author, 14 Nov). The job
// runs as a UI export does (RC 5.7 §3): the top bar's "Exporting N %" with Cancel, and the leave-page warning; it never shows the save
// picker (plan K2) and its success opens no modal. The project title is never used: the file, the Library row and the top bar take the
// file name (RC 5.7). The MCP notifications/message push on completion is T18's (OQ4, D53).
import { awaitExport, classifyExportError, getExportStatus, startExport } from '../export';
import { exportFilename } from '../export/pipeline';
import type { ExportFormat, ExportOptions, ExportResult, ExportStatus, Progress } from '../export';
import { agentSettings, givenFilename, rememberExport } from '../export/last-used';
import { clampBitrate, outputDimensions } from '../export/settings';
import { finalContainer } from '../export/webm';
import { fpsOf } from '../render/model';
import type { Resolution } from '../export/settings';
import type { ProjectStore } from '../store/database';
import type { ProjectDocument } from '../store/model';
import type { Json, ToolResult } from './protocol';

export const EXPORT_TOOLS: ReadonlySet<string> = new Set(['exportProject', 'getExportStatus']);
export const AGENT_RESOLUTIONS = ['original', '720p', '1080p', '1440p', '4k'] as const;

/** track: the editor's job UI for this export (editor/export-job.tsx trackExport, modal off), given the failure dialog's retry and the
 *  storage estimate's inputs (storageEstimate: the bitrate in bps and the whole timeline, doc.duration; lane R s2, s3); none in tests. */
export type ExportDeps = {
  doc: ProjectDocument; store: ProjectStore; start?: (o: ExportOptions & { format?: ExportFormat }) => string;
  track?: (title: string, retry?: () => void, size?: { bitrate: number; durationMs: number }) => { progress: (p: Progress) => void; start: (renderId: string) => void };
};
/** What getExportStatus shows of the exports started here beyond the job: the requested preset and the start and end times. */
const rows = new Map<string, { resolution: string; startedAt: string; completedAt?: string }>();
/** Xapp's timestamp form (RC 5.7 §2a, stored G-13): ISO 8601 with "+00:00", the fraction without trailing zeros. */
export const xappTime = (d: Date) => d.toISOString().replace(/\.?0*Z$/, '+00:00');
/** RC 5.7 §2b: one text for every unknown id, plus a code (TR rule 2). Xapp passes a database error through for a non-UUID id. */
export const UNKNOWN_RENDER = { success: false, error: 'Unknown renderId', code: 'NOT_FOUND' } as const;
/** RC 5.7: Xapp's refusal text with no project; the code is ours (TR rule 2), the one the Executor gives every tool for it. */
export const NO_PROJECT_OPEN = { success: false, error: 'No project open', code: 'PROJECT_UNAVAILABLE' } as const;
/** D26 default: own words, meaning from RC 5.7 (exportProject's fixed message, and the warning for a background tab). */
export const START_MESSAGE = 'The export started in the browser. Poll getExportStatus with this renderId for the download link, or wait for the completion notification.';
export const BACKGROUND_WARNING = 'The editor tab is in the background — the render will still finish but may be slower than usual. Please ask the user to keep the tab open.';
/** The failure text of an export stopped by its Cancel (lane A ruling). */
export const CANCELLED_ERROR = 'Export cancelled';

const exportError = (code?: string, message?: string) => (code === 'USER_CANCELLED' ? CANCELLED_ERROR : message || 'Unknown error').slice(0, 500);
const completedOutput = (result: ExportResult) => ({
  durationSeconds: Number((result.frames / result.fps).toPrecision(15)),
  resolution: `${result.size.width}x${result.size.height}`,
});

// A refusal keeps its own code (NOT_IMPLEMENTED); anything else is classified as an export failure (error codes §12).
const failure = (e: unknown): ToolResult => {
  const err = e as { code?: unknown; message?: unknown };
  return { success: false, code: typeof err?.code === 'string' && err.code ? err.code : classifyExportError(e).code, error: typeof err?.message === 'string' && err.message ? err.message : String(e) };
};

export function exportProject(deps: ExportDeps, input: Record<string, unknown>, onCompletion?: (data: Json) => void): ToolResult {
  const given = givenFilename(input.filename as string | undefined);
  const s = agentSettings({ resolution: input.resolution as Resolution | undefined, format: input.format as ExportFormat | undefined, filename: given, durationMs: deps.doc.duration });
  // The bitrate is lowered to the resolution's cap, as the dialog's resolution change does (D26 default, not from contract).
  const settings = { ...s, bitrate: clampBitrate(s.resolution, s.bitrate) }, { resolution, format, filename, range } = settings;
  // The file is <base>.<format>; the Library row and the top bar show the same base.
  const title = exportFilename(filename, undefined, format).slice(0, -(format.length + 1));
  const options = { store: deps.store, doc: deps.doc, title, filename, format, resolution, range, bitrate: settings.bitrate * 1_000_000 };
  // The failure dialog's retry (Xapp client, lane A pick 2): the same export again with the save picker forced, as a UI export's.
  // The picker is named for the container the export will write, negotiated first as the dialog does (review r1 F8, r3 R3-2).
  const retry = () => { void (async () => {
    const container = await finalContainer(format, { ...outputDimensions(deps.doc, resolution), fps: fpsOf(deps.doc), bitrate: options.bitrate });
    const m = await import('../editor/export-job');
    await m.launchExport(options, { estimate: 0, suggestedName: exportFilename(filename, undefined, container), force: true });
  })(); };
  const job = deps.track?.(title, retry, { bitrate: options.bitrate, durationMs: deps.doc.duration });
  let renderId: string;
  try {
    renderId = (deps.start ?? startExport)({ ...options, onProgress: job?.progress });
  } catch (e) { return failure(e); }
  // The name sent is remembered, a generated export_<ms> too, as Xapp's client does ((d), lane A 15 Nov 08:21; replaces r1 M2).
  rememberExport(settings);
  job?.start(renderId);
  const row: { resolution: string; startedAt: string; completedAt?: string } = { resolution, startedAt: xappTime(new Date()) };
  rows.set(renderId, row);
  const notifyCompletion = (st: ExportStatus) => {
    if (!onCompletion) return;
    if (st.status === 'completed' && st.result) {
      onCompletion({
        renderId, status: 'completed', downloadUrl: st.downloadUrl ?? null, storagePath: null,
        fileName: st.result.filename, title, fileSizeBytes: st.fileSizeBytes ?? null, ...completedOutput(st.result),
      });
    } else if (st.status === 'failed') {
      onCompletion({ renderId, status: 'failed', error: exportError(st.error?.code, st.errorMessage) });
    }
  };
  void awaitExport(renderId).then(st => {
    row.completedAt ??= xappTime(new Date());
    notifyCompletion(st);
  }, e => {
    if (!onCompletion) return;
    // Jobs normally resolve even on failure. A late exception can occur after the terminal state was set.
    let st: ExportStatus;
    try { st = getExportStatus(renderId); } catch { return; }
    if (st.status !== 'rendering') notifyCompletion(st);
    else {
      const error = classifyExportError(e);
      onCompletion({ renderId, status: 'failed', error: exportError(error.code, error.detail) });
    }
  }).catch(e => console.warn('Export completion notice failed', e));
  // Stored G-13 M03: exactly these keys in this order; the one place this result is built. RC 5.7: warning only when the tab is
  // hidden, read once here, right after the job started.
  const hidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  return { success: true, renderId, status: 'started', message: START_MESSAGE, ...(hidden ? { warning: BACKGROUND_WARNING } : {}) };
}

/** Stored G-13 (RC 5.7 §2a): a valid call always has the same 9 keys, null until known. resolution is the requested preset while
 *  rendering, "WxH" once completed; a failure's error is its message cut to 500 characters. The download URL is this tab's blob URL.
 *  The one result builder for getExportStatus. */
export function exportStatus(input: Record<string, unknown>): ToolResult {
  const renderId = String(input.renderId);
  let st: ReturnType<typeof getExportStatus>;
  try { st = getExportStatus(renderId); } catch { return { ...UNKNOWN_RENDER }; }
  const row = rows.get(renderId), r = st.status === 'completed' ? st.result : undefined;
  // A poll can see the job end before awaitExport's handler has run.
  if (row && st.status !== 'rendering') row.completedAt ??= xappTime(new Date());
  return {
    success: true, status: st.status,
    downloadUrl: st.status === 'completed' ? st.downloadUrl ?? null : null,
    error: st.status === 'failed' ? exportError(st.error?.code, st.errorMessage) : null,
    fileSizeBytes: r ? st.fileSizeBytes ?? null : null,
    ...(r ? completedOutput(r) : { durationSeconds: null, resolution: row?.resolution ?? null }),
    startedAt: row?.startedAt ?? null,
    completedAt: row?.completedAt ?? null,
  };
}
