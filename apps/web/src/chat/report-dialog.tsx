// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 29: the "Report a problem" button and its dialog. Save writes one file on the user's machine; nothing is sent.
import { useState } from 'react';
import { projectStore } from '../store/database';
import { activeRuntime } from '../timeline/runtime';
import { Dialog, notify, reportError } from '../ui';
import { buildReport, MAX_DESCRIPTION } from './report';

export function ReportButton({ conversationId }: { conversationId: string }) {
  const [open, setOpen] = useState(false);
  return <><button type="button" onClick={() => setOpen(true)}>Report a problem</button>{open && <ReportDialog conversationId={conversationId} close={() => setOpen(false)} />}</>;
}

function ReportDialog({ conversationId, close }: { conversationId: string; close: () => void }) {
  const [description, setDescription] = useState('');
  const save = async () => {
    // The panel that holds the button is drawn only with a runtime, and installRuntime always gives it a project id.
    const { projectId, bus } = activeRuntime!;
    const text = await buildReport({ db: projectStore, projectId: projectId!, conversationId, project: bus.doc, description });
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' })), link = document.createElement('a');
    link.href = url; link.download = `cutframe-report-${new Date().toISOString().slice(0, 10)}.json`; document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    close(); notify('Report saved.');
  };
  return <Dialog title="Report a problem" close={close}>
    <p>This saves one file on your computer. Nothing is sent. The file holds this chat, your project's timeline, the last errors, the app version and basic facts about your browser. It does not hold your saved API keys or your media.</p>
    <label>What went wrong? (optional) <textarea aria-label="What went wrong?" rows={5} maxLength={MAX_DESCRIPTION} value={description} onChange={e => setDescription(e.target.value)} /></label>
    <div className="dialog-actions"><button type="button" onClick={close}>Cancel</button><button type="button" className="primary" onClick={() => void save().catch(reportError)}>Save</button></div>
  </Dialog>;
}
