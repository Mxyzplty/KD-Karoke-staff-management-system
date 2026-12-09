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
import { Dialog, notify } from '../ui';

type Job = { id: string; title: string; progress: Progress | null };
type Finished = { id: string; title: string; result: ExportResult; downloadUrl: string };
/** retry() or retry(true) runs the export again with the save picker forced ("Save to a file"), retry(false) as it was ("Try again"). */
type Retry = (toFile?: boolean) => void;
type Failed = { title: string; error: ExportFailure; retry: Retry };
let current: { running: Job | null; finished: Finished | null; failed: Failed | null; confirming: boolean } = { running: null, finished: null, failed: null, confirming: false };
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
 *  the tracked one (export/index.ts supersedes it); only the tracked job updates the top bar or opens the modal. With retry (a UI
 *  export), every failure but a cancel or a supersede opens the failure dialog (T16 W10, error codes §12). Without it (an agent
 *  export) a failure is a notice, as before. An agent export (T16 W16; RC 5.7 §3) passes modal false: same top bar and leave
 *  warning, but its success opens no modal; its result goes to the agent. */
export function trackExport(title: string, retry?: Retry, { modal = true }: { modal?: boolean } = {}) {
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
          // A cancel needs no notice. An agent export (no retry) keeps the notice; a UI export opens the failure dialog.
          if (!st.error || st.error.code === 'USER_CANCELLED') return;
          if (!retry) notify(`Export failed: ${st.error.message}`);
          else if (!NO_DIALOG.includes(st.error.code)) set({ failed: { title, error: st.error, retry } });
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
  const job = trackExport(options.title, (toFile = true) => { set({ failed: null }); void launchExport(options, { ...out, force: toFile }); });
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

/** Codes that open no failure dialog: the user stopped the export, or a newer one replaced it. */
export const NO_DIALOG = ['USER_CANCELLED', 'SUPERSEDED'];
/** Error codes §12: the precheck dialogs name the items and files, as the precheck's detail does (export/prep.ts precheck). */
const NAMED: Record<string, RegExp> = {
  UNRESOLVED_MEDIA: /^Reconnect or re-add the media for .+ before exporting\.$/,
  LOCAL_STORAGE_UNAVAILABLE: /^Browser storage could not read .+\. Reopen the project and retry before relinking these files\.$/,
  MISSING_LOCAL_FILES: /^(?:MISSING_LOCAL_FILES: )?(.+ (?:isn't|aren't) on this device — re-add (?:it|them) and export again\.)$/,
};
/** The dialog's text: for a precheck code, the detail with the names (without its MISSING_LOCAL_FILES: prefix); otherwise, or
 *  when the detail has no names, the code's §12 row text. */
export const dialogText = (e: ExportFailure) => { const m = NAMED[e.code]?.exec(e.detail ?? ''); return m ? m[1] ?? m[0] : e.message; };
/** The failure dialog (error codes §12 l.39, l.315): the code's §12 text and the code; "Try again" when the kind allows a retry
 *  (retry, user_fixable; not our_bug); "Save to a file" for a write failure where the browser has the save picker (findings §7
 *  step 2), which retries to a file the user picks. The title, the button words and the code line are D26 defaults, not from spec. */
export function ExportFailed() {
  const { failed } = useExportJob();
  if (!failed) return null;
  const { error, retry } = failed, close = () => set({ failed: null });
  return <Dialog title="Export failed" close={close}>
    <p data-testid="export-error" data-code={error.code} data-kind={error.kind}>{dialogText(error)}</p>
    <p><small data-testid="export-error-code">Error code: {error.code}</small></p>
    <div className="dialog-actions">
      <button onClick={close}>Close</button>
      {error.kind !== 'our_bug' && <button className={canRetryToFile(error.code) ? undefined : 'primary'} onClick={() => retry(false)}>Try again</button>}
      {canRetryToFile(error.code) && <button className="primary" onClick={() => retry(true)}>Save to a file</button>}
    </div>
  </Dialog>;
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
