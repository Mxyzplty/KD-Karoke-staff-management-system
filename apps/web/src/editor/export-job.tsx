// SPDX-License-Identifier: AGPL-3.0-only
// The running export in the editor (part 3 §45.6; T16 plan W5): the dialog closes, the top bar shows "Exporting N %" with Cancel and
// the progress steps while the editor stays usable, a leave-page warning is armed until the job ends, and a finished job opens the
// success modal (file name, duration, size, codec fallback messages, Download Video). The texts are export/job.ts.
import { useSyncExternalStore } from 'react';
import { awaitExport, cancelExport } from '../export';
import type { ExportResult, Progress } from '../export';
import { STEP_LABELS, durationLabel, etaLabel, exportSteps, sizeLabel, stepStates, topBarLabel, userMessages } from '../export/job';
import { Dialog, notify } from '../ui';

type Job = { id: string; title: string; progress: Progress | null };
type Finished = { title: string; result: ExportResult; downloadUrl: string };
let current: { running: Job | null; finished: Finished | null } = { running: null, finished: null };
const listeners = new Set<() => void>();
function set(next: Partial<typeof current>) {
  current = { ...current, ...next };
  for (const l of listeners) l();
}

/** Part 3 §45.6: the browser asks before the page is left while an export runs. */
function warnOnLeave(e: BeforeUnloadEvent) { e.preventDefault(); e.returnValue = ''; }

/** Starts tracking an export: pass progress as startExport's onProgress, then start() with its render id. A newer export replaces
 *  the tracked one (export/index.ts supersedes it); only the tracked job updates the top bar or opens the modal. */
export function trackExport(title: string) {
  let id: string | null = null, early: Progress | null = null;
  return {
    progress(p: Progress) { const job = current.running; if (!id) early = p; else if (job?.id === id) set({ running: { ...job, progress: p } }); },
    start(renderId: string) {
      id = renderId;
      set({ running: { id, title, progress: early }, finished: null });
      addEventListener('beforeunload', warnOnLeave);
      void awaitExport(renderId).then(st => {
        if (current.running?.id !== renderId) return;
        removeEventListener('beforeunload', warnOnLeave);
        if (st.status === 'completed' && st.result && st.downloadUrl) set({ running: null, finished: { title, result: st.result, downloadUrl: st.downloadUrl } });
        else {
          set({ running: null });
          // The failure dialog with each code's text and the "save to a file" retry are T16 W4 / W10; a cancel needs no notice.
          if (st.error && st.error.code !== 'USER_CANCELLED') notify(`Export failed: ${st.error.message}`);
        }
      });
    },
  };
}
export function useExportJob() {
  return useSyncExternalStore(l => { listeners.add(l); return () => listeners.delete(l); }, () => current);
}

/** The top bar's export status: "Exporting N %", Cancel, the ETA and the steps. Not modal: the editor stays usable. */
export function ExportJobStatus() {
  const { running: job } = useExportJob();
  if (!job) return null;
  const steps = exportSteps(false), states = stepStates(steps, job.progress, false), eta = etaLabel(job.progress);
  return <div className="export-job" role="status" aria-label="Export progress">
    <strong data-testid="export-progress">{topBarLabel(job.progress)}</strong>
    <button onClick={() => cancelExport(job.id)}>Cancel</button>
    {eta && <small data-testid="export-eta">{eta}</small>}
    <ol className="export-steps" aria-label="Export steps">{steps.map(s => <li key={s} data-state={states[s]}>{STEP_LABELS[s]}</li>)}</ol>
  </div>;
}

/** "Rendering Success!" (part 3 §44.8). The record is already in Library → Exports; closing keeps its download link for this tab. */
export function ExportSuccess() {
  const { finished: done } = useExportJob();
  if (!done) return null;
  const close = () => set({ finished: null }), r = done.result, notes = userMessages(r.messages);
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
