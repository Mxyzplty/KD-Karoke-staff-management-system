// SPDX-License-Identifier: AGPL-3.0-only
// The running export in the editor (part 3 §45.6; T16 plan W5): the dialog closes, the top bar shows "Exporting N %" with Cancel and
// the progress steps while the editor stays usable, a leave-page warning is armed until the job ends, and a finished job opens the
// success modal (file name, duration, size, codec fallback messages, Download Video). The texts are export/job.ts.
import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { MouseEvent } from 'react';
import { awaitExport, cancelExport, startExport } from '../export';
import type { ExportFailure } from '../export/errors';
import type { ExportOptions, ExportResult, Progress } from '../export';
import { STEP_LABELS, durationLabel, etaLabel, exportSteps, sizeLabel, stepStates, topBarLabel, userMessages } from '../export/job';
import { canRetryToFile, chooseOutput } from '../export/output';
import { holdExport, unholdExport } from '../export/sinks';
import { relinkOriginal } from '../media/ingest';
import { useFilePick } from '../media-ui';
import { projectStore } from '../store/database';
import { Dialog, notify } from '../ui';

type Job = { id: string; title: string; progress: Progress | null };
type Finished = { id: string; title: string; result: ExportResult; downloadUrl: string };
/** Runs the export again with the save picker forced ("Save to a file"). */
type Retry = () => void;
/** No retry: its dialog has no "Save to a file". estimate: the export's size in bytes for the storage advice (null: none). */
type Failed = { title: string; error: ExportFailure; retry?: Retry; estimate: number | null };
/** The relink dialog's missing files (the precheck's data) and the one shown; error is the last Locate's failure for it. */
type Relink = { ids: string[]; names: string[]; index: number; error: string | null };
let current: { running: Job | null; finished: Finished | null; failed: Failed | null; relink: Relink | null; confirming: boolean } = { running: null, finished: null, failed: null, relink: null, confirming: false };
const listeners = new Set<() => void>();
function set(next: Partial<typeof current>) {
  const shown = current.finished;
  current = { ...current, ...next };
  // Review r1 F9 × F12 (D26, lane C): the export the success modal shows is not released (its Download Video link stays valid)
  // until the modal closes or shows another export; a release asked for meanwhile runs then.
  if (current.finished && current.finished.id !== shown?.id) holdExport(current.finished.id);
  if (shown && shown.id !== current.finished?.id) unholdExport(shown.id);
  for (const l of listeners) l();
}

/** Part 3 §45.6: the browser asks before the page is left while an export runs. */
function warnOnLeave(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = ''; }

/** Starts tracking an export: pass progress as startExport's onProgress, then start() with its render id. A newer export replaces
 *  the tracked one (export/index.ts supersedes it); only the tracked job updates the top bar or opens the modal. Every failure but a
 *  cancel or a supersede opens the failure dialog, a UI export's (with retry) and an agent export's alike (T16 W10, error codes §12;
 *  lane A, Xapp's client). An agent export (T16 W16; RC 5.7 §3) passes modal false: same top bar and leave warning, but its success
 *  opens no modal (its result goes to the agent), and its failure leaves an open failure dialog alone (review r1 F12; D26 W10).
 *  estimate is the export's size for a storage failure's advice (storageEstimate); without it the advice is generic. */
export function trackExport(title: string, retry?: Retry, { modal = true, estimate = null }: { modal?: boolean; estimate?: number | null } = {}) {
  let id: string | null = null, early: Progress | null = null;
  return {
    progress(p: Progress) { const job = current.running; if (!id) early = p; else if (job?.id === id) set({ running: { ...job, progress: p } }); },
    start(renderId: string) {
      id = renderId;
      // Review r1 F12: an agent export (modal false) leaves the user's open success or failure dialog alone, at its start and its end.
      set({ running: { id, title, progress: early }, ...(modal ? { finished: null, failed: null } : {}), confirming: false });
      addEventListener('beforeunload', warnOnLeave);
      void awaitExport(renderId).then(st => {
        if (current.running?.id !== renderId) return;
        removeEventListener('beforeunload', warnOnLeave);
        if (st.status === 'completed' && st.result && st.downloadUrl) set({ running: null, confirming: false, ...(modal ? { finished: { id: renderId, title, result: st.result, downloadUrl: st.downloadUrl } } : {}) });
        else {
          set({ running: null, confirming: false });
          if (!st.error || NO_DIALOG.includes(st.error.code)) return;
          if (st.error.code === 'ASSETS_STILL_UPLOADING') return notify(uploadingNotice(st.error), { ms: UPLOADING_NOTICE_MS });
          const relink = relinkOf(st.error);
          if (relink) { if (!current.relink) set({ relink }); return; }
          if (!modal && current.failed) return;
          set({ failed: { title, error: st.error, retry, estimate } });
        }
      });
    },
  };
}
/** A UI export in the two output steps (findings §7 step 2): decide on a save file (export/output.ts), then start the job, which
 *  opens the first sink that takes it. Resolves false when the picker was cancelled, so nothing started. The retry runs the same
 *  export again with the picker forced; it is the only caller that forces it (no "always ask" control: D26 default, not from spec). */
export async function launchExport(options: ExportOptions & { title: string }, out: { estimate: number; suggestedName: string; force?: boolean }): Promise<boolean> {
  const choice = await chooseOutput({ estimate: out.estimate, suggestedName: out.suggestedName, force: out.force });
  if (choice.abandoned) return false;
  const job = trackExport(options.title, () => { set({ failed: null }); void launchExport(options, { ...out, force: true }); }, { estimate: storageEstimate(options.bitrate, options.doc.duration) });
  job.start(startExport({ ...options, handle: choice.handle, onProgress: job.progress }));
  return true;
}
export function useExportJob() {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => current);
}

// The Cancel confirm (lane A ruling, 14 Nov, from RC 5.7 §3 / 5.7). D26 default: own words, meaning from RC 5.7 §3 (no Xapp text).
export const CANCEL_CONFIRM = {
  title: 'Cancel the export?',
  body: 'The progress so far will be lost. To get the video you will have to start the export again.',
  keep: 'Keep exporting', cancel: 'Cancel export',
};
/** The top bar's Cancel opens the confirm; nothing is aborted yet (UI and agent exports alike). */
export function askCancel() { if (current.running) set({ confirming: true }); }
/** "Keep exporting", Escape, or a left click on the overlay: the dialog closes and the export goes on. */
export function keepExporting() { if (current.confirming) set({ confirming: false }); }
/** "Cancel export": aborts and resets at once. The tracked job is dropped before its end arrives, so that end opens no failure dialog
 *  and no notice (trackExport's handler ignores an untracked id); the leave-page warning goes with it. */
export function confirmCancel() {
  const job = current.running;
  if (!job) return set({ confirming: false });
  removeEventListener('beforeunload', warnOnLeave);
  set({ running: null, confirming: false });
  cancelExport(job.id);
}
/** A plain left click on the overlay keeps exporting; right- and ctrl-click are ignored. The <dialog> element is the card too, so a
 *  click on its own padding also has it as target: only a point outside its box is the overlay (review r1 F11). */
export function onOverlayClick(e: Pick<MouseEvent<Element>, 'target' | 'currentTarget' | 'button' | 'ctrlKey' | 'clientX' | 'clientY'>) {
  if (e.target !== e.currentTarget || e.button !== 0 || e.ctrlKey) return;
  const r = e.currentTarget.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) keepExporting();
}

/** The confirm: a modal card over a dimmed, blurred overlay, no close X; focus opens on "Keep exporting". */
function CancelConfirm() {
  const dialog = useRef<HTMLDialogElement>(null), keep = useRef<HTMLButtonElement>(null);
  useEffect(() => { const d = dialog.current; if (!d) return; d.showModal(); keep.current?.focus(); return () => d.close(); }, []);
  return <dialog ref={dialog} className="export-cancel-confirm" aria-label={CANCEL_CONFIRM.title} onCancel={e => { e.preventDefault(); keepExporting(); }} onClick={onOverlayClick}>
    <h2>{CANCEL_CONFIRM.title}</h2>
    <p>{CANCEL_CONFIRM.body}</p>
    <div className="dialog-actions">
      <button ref={keep} onClick={keepExporting}>{CANCEL_CONFIRM.keep}</button>
      <button className="danger" onClick={confirmCancel}>{CANCEL_CONFIRM.cancel}</button>
    </div>
  </dialog>;
}

/** The top bar's export status: "Exporting N %", Cancel, the ETA and the steps. Not modal: the editor stays usable. */
export function ExportJobStatus() {
  const { running: job, confirming } = useExportJob();
  if (!job) return null;
  const steps = exportSteps(false), states = stepStates(steps, job.progress, false), eta = etaLabel(job.progress);
  return <>
    <div className="export-job" role="status" aria-label="Export progress" data-render-id={job.id}>
      <strong data-testid="export-progress">{topBarLabel(job.progress)}</strong>
      <button onClick={askCancel}>Cancel</button>
      {eta && <small data-testid="export-eta">{eta}</small>}
      <ol className="export-steps" aria-label="Export steps">{steps.map(s => <li key={s} data-state={states[s]}>{STEP_LABELS[s]}</li>)}</ol>
    </div>
    {confirming && <CancelConfirm />}
  </>;
}

/** ASSETS_STILL_UPLOADING is a notice for this long, in place of the dialog (lane A, from Xapp's client). */
export const UPLOADING_NOTICE_MS = 8000;
/** The count of clips still uploading and their names (the precheck's data.names, one per asset); own words. Unlike Xapp's text it does
 *  not say the export starts when they arrive, as nothing retries it (D26, lane C: a deliberate difference). */
export function uploadingNotice(e: ExportFailure) {
  const names = Array.isArray(e.data?.names) ? e.data.names as string[] : e.detail.replace(/^SYNCING_ASSETS: /, '').split(', '), one = names.length === 1;
  return `${names.length} ${one ? 'clip is' : 'clips are'} still uploading: ${names.join(', ')}. Export again once ${one ? 'it has' : 'they have'} finished uploading.`;
}
/** MISSING_LOCAL_FILES with the precheck's data opens the relink dialog in place of the failure dialog, on every such failure (lane A
 *  08:21: Xapp opens it only the first time per mounted panel, a deliberate difference); without the data it keeps the failure dialog. */
function relinkOf(e: ExportFailure): Relink | null {
  const ids = e.data?.assetIds;
  if (e.code !== 'MISSING_LOCAL_FILES' || !Array.isArray(ids) || !ids.length) return null;
  const names = Array.isArray(e.data?.names) ? e.data.names as string[] : ids as string[];
  return { ids: ids as string[], names, index: 0, error: null };
}
/** Skip, or a relinked file: the next missing file, or the dialog closes after the last. Nothing retries the export (lane R a5); the
 *  editor's panels re-read the assets on their poll. A stale call (the dialog moved on or closed meanwhile) changes nothing. */
function nextFile(from: Relink) {
  if (current.relink !== from) return;
  set({ relink: from.index + 1 < from.ids.length ? { ...from, index: from.index + 1, error: null } : null });
}
/** The relink dialog (lane A 08:21, from Xapp's client; own words): one missing file at a time, its name and i of n; Locate file picks
 *  the same original, which media/ingest relinkOriginal checks (size, then contents) before it relinks it; Skip goes on. A cancelled
 *  pick or a different file stays on the file, the latter with its error (D26 W10). */
function RelinkDialog() {
  const { relink } = useExportJob(), { pick, element } = useFilePick();
  if (!relink) return null;
  const { ids, names, index, error } = relink;
  const locate = () => void pick().then(async f => {
    if (!f) return;
    try { await relinkOriginal(projectStore, ids[index], f); nextFile(relink); }
    catch (e) { if (current.relink === relink) set({ relink: { ...relink, error: e instanceof Error ? e.message : String(e) } }); }
  });
  return <Dialog title="Relink missing file" close={() => set({ relink: null })}>
    <p data-testid="relink-name"><strong>{names[index] ?? ids[index]}</strong></p>
    <p><small>File {index + 1} of {ids.length}</small></p>
    <p>The original file isn't on this device.</p>
    <p>Choose the same original file. Its size is checked before it is linked again.</p>
    {error && <p role="alert" data-testid="relink-error">{error}</p>}
    {element}
    <div className="dialog-actions">
      <button onClick={() => nextFile(relink)}>Skip</button>
      <button className="primary" onClick={locate}>Locate file</button>
    </div>
  </Dialog>;
}

/** The export's size for the storage advice (lane A 08:3x, from Xapp's client): round((bitrate / 8) × (durationMs / 1000)) bytes; null
 *  without a positive, finite bitrate and duration. durationMs is always the whole timeline (doc.duration, before the leading-gap shift),
 *  a range export too; bitrate is the settings value in bps, with no default (lane R s2). The agent path passes it too (lane R s3). */
export function storageEstimate(bitrate: number | undefined, durationMs: number | undefined): number | null {
  if (!bitrate || !durationMs || !Number.isFinite(bitrate) || !Number.isFinite(durationMs) || bitrate < 0 || durationMs < 0) return null;
  return Math.round((bitrate / 8) * (durationMs / 1000));
}
/** Binary units labelled GB and MB (lane R s1): GB to 1 decimal when bytes / 1024^3 ≥ 1 (unrounded), otherwise rounded MB with 1 MB at
 *  least, so 1023.6 MiB is "1024 MB". */
export const sizeText = (bytes: number) => bytes / 1024 ** 3 >= 1 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
/** The storage failures (STORAGE_QUOTA, OUTPUT_STREAM_FAILED) add the estimate and twice it, each formatted from its own bytes, or generic
 *  advice (lane A 08:3x; own words). */
const STORAGE_CODES = ['STORAGE_QUOTA', 'OUTPUT_STREAM_FAILED'];
export const storageAdvice = (estimate: number | null) => estimate === null ? 'Free some disk space, then export again.'
  : `This video needs about ${sizeText(estimate)}. Free at least ${sizeText(2 * estimate)} of disk space, then export again.`;

/** Codes that open no failure dialog: the user stopped the export, or a newer one replaced it. */
export const NO_DIALOG = ['USER_CANCELLED', 'SUPERSEDED'];
/** UNKNOWN's text when the original error has none (lane A, from Xapp's client). */
export const UNKNOWN_TEXT = 'Export failed. Please try again.';
/** The dialog's text: for UNKNOWN, the original error text (lane A, from Xapp's client); otherwise the code's §12 row text, the
 *  precheck codes included, with no names (lane A 08:21, pick 3; lane R a5). */
export const dialogText = (e: ExportFailure) => e.code !== 'UNKNOWN' ? e.message : e.detail?.trim() ? e.detail : UNKNOWN_TEXT;
/** The failure dialog (error codes §12 l.39, l.315; lane A, from Xapp's client): the text and Close, no code shown and no "Try again";
 *  "Save to a file" for a write failure where the browser has the save picker (findings §7 step 2), the kind allows a retry (canRetry:
 *  not our_bug, EC §12 l.315) and the export has one (a UI or an agent export); it closes the dialog, then retries to a file the user
 *  picks. The title and the button words are D26 defaults. */
export function ExportFailed() {
  const { failed } = useExportJob();
  if (!failed) return <RelinkDialog />;
  const { error, retry, estimate } = failed, close = () => set({ failed: null });
  return <>
    <RelinkDialog />
    <Dialog title="Export failed" close={close}>
      <p data-testid="export-error" data-code={error.code} data-kind={error.kind}>{dialogText(error)}</p>
      {STORAGE_CODES.includes(error.code) && <p data-testid="export-storage-advice">{storageAdvice(estimate)}</p>}
      <div className="dialog-actions">
        <button onClick={close}>Close</button>
        {retry && error.kind !== 'our_bug' && canRetryToFile(error.code) && <button className="primary" onClick={() => { close(); retry(); }}>Save to a file</button>}
      </div>
    </Dialog>
  </>;
}

/** The success modal's Close: the modal lets go of its export (a release deferred while it was shown runs now). */
export function closeSuccess() { set({ finished: null }); }
/** "Rendering Success!" (part 3 §44.8). The record is already in Library → Exports; closing keeps its download link for this tab,
 *  unless a newer export of the project completed while the modal was open (review r1 F9 × F12). */
export function ExportSuccess() {
  const { finished: done } = useExportJob();
  if (!done) return null;
  const close = closeSuccess, r = done.result, notes = userMessages(r.messages);
  return <Dialog title="Rendering Success!" close={close}>
    <div className="export-success">
      <p data-testid="export-filename">{r.filename}</p>
      <p>Duration <span data-testid="export-duration">{durationLabel(r.frames / r.fps)}</span> · Size <span data-testid="export-size">{sizeLabel(r.blob.size)}</span></p>
      {notes.length > 0 && <ul className="export-messages" aria-label="Export notes">{notes.map(m => <li key={m}>{m}</li>)}</ul>}
      <p><small>Saved to Library → Exports.</small></p>
    </div>
    <div className="dialog-actions">
      <button onClick={close}>Close</button>
      <a className="export-download" href={done.downloadUrl} download={r.filename}>Download Video</a>
    </div>
  </Dialog>;
}
