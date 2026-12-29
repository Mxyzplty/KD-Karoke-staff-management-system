// SPDX-License-Identifier: AGPL-3.0-only
// The top bar's one status line. Pipeline wins (agent tool contracts l.724): while an upload into the open project or an export runs, its
// progress shows and the agent's line (T18 setStatus) waits; agentStatus keeps it, and a done line still clears after its 4 s.
import { useSyncExternalStore } from 'react';
import { AgentStatusLine } from '../agent/AgentLink';
import { uploads } from '../media/ingest';
import { useExportJob } from './export-job';

/** What runs now. upload: this project's running uploads added up, at = the file being uploaded (from 1, so never above total). */
export function usePipeline(projectId: string | null) {
  const exporting = !!useExportJob().running, mine = useSyncExternalStore(uploads.subscribe, () => uploads.state).filter(u => u.projectId === projectId);
  const sum = (key: 'done' | 'total') => mine.reduce((n, u) => n + u[key], 0);
  return { exporting, upload: mine.length ? { at: sum('done') + 1, total: sum('total') } : null };
}
export function StatusLine({ projectId }: { projectId: string }) {
  const { exporting, upload } = usePipeline(projectId);
  // aria-live, not role=status, and the look of the agent's line: see AgentStatusLine.
  if (upload) return <p aria-live="polite" data-testid="upload-progress" style={{ margin: 0, fontSize: '.75rem', lineHeight: 1.3 }}>{`Uploading file ${upload.at} of ${upload.total}`}</p>;
  // ExportJobStatus shows "Exporting N %" in the same row.
  return exporting ? null : <AgentStatusLine />;
}
