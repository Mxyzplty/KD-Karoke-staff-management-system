// SPDX-License-Identifier: AGPL-3.0-only
// T20 attachments (row 31): the composer's "Attach a file" button, the chosen files and the refusal text.
import { useRef, useState } from 'react';
import { pickFiles } from './attachments';
import type { ChatAttachment } from './attachments';

export function useAttachments() {
  const [files, setFiles] = useState<ChatAttachment[]>([]), [refused, setRefused] = useState<string | null>(null), [reading, setReading] = useState(false);
  return {
    files, refused,
    /** The panel does not send while a file is read, so no chosen file is left behind. */
    reading,
    set(next: ChatAttachment[]) { setFiles(next); setRefused(null); },
    async add(picked: File[]) {
      setReading(true);
      const next = await pickFiles(files, picked);
      setFiles(next.files); setRefused(next.refused); setReading(false);
    },
  };
}

export function AttachFiles({ attach, disabled }: { attach: ReturnType<typeof useAttachments>; disabled: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  return <div>
    {/* The value is cleared, so the same file can be chosen again after a Remove. */}
    <input ref={input} type="file" multiple hidden onChange={e => { const picked = [...e.target.files ?? []]; e.target.value = ''; void attach.add(picked); }} />
    <button type="button" disabled={disabled || attach.reading} onClick={() => input.current?.click()}>Attach a file</button>
    {attach.files.length > 0 && <ul aria-label="Attached files">{attach.files.map(f => <li key={f.id}>
      {f.name} <button type="button" aria-label={`Remove ${f.name}`} disabled={attach.reading} onClick={() => attach.set(attach.files.filter(other => other !== f))}>Remove</button>
    </li>)}</ul>}
    {attach.refused !== null && <p>{attach.refused}</p>}
  </div>;
}
