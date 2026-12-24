// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 32: the cap's field in Settings, beside the built-in chat's model.
import { useEffect, useState } from 'react';
import { projectStore } from '../store/database';
import { notify, reportError } from '../ui';
import { MAX_CAP, readCap, saveCap } from './cap';

export function ChatCap() {
  const [value, setValue] = useState(''), [refused, setRefused] = useState(false);
  useEffect(() => { void readCap(projectStore).then(cap => setValue(String(cap))).catch(reportError); }, []);
  const save = async () => { const saved = await saveCap(projectStore, Number(value)); setRefused(!saved); if (saved) notify('Tool call limit saved.'); };
  // noValidate: the refusal is the app's own text, not the browser's bubble.
  return <><form className="row" noValidate onSubmit={e => { e.preventDefault(); void save().catch(reportError); }}><span className="picker-label">Tool calls per chat reply</span>
    <input type="number" aria-label="Tool calls per chat reply" min="1" max={MAX_CAP} step="1" value={value} onChange={e => setValue(e.target.value)} /><button type="submit">Set limit</button></form>
    {refused && <p role="alert">Use a whole number from 1 to 1,000. The saved limit did not change.</p>}
  </>;
}
