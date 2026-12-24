// SPDX-License-Identifier: AGPL-3.0-only
// The AI chat panel (T20 slice 2b; plan §5.1-§5.7; addendum 1 rule 1): the AI tab's region over the headless ChatController,
// which holds every rule; the panel shows its state and calls its actions. The page keeps one controller per open project,
// keyed on the project's runtime, and one ChatStore shared by every controller (lane A Q-A3 (b), Q-E2 (a)). A new controller's
// first mount() waits until every dropped controller has settled (Q-E3 (a)); only this module waits, never a controller.
import { Fragment, memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { dispatch } from '../editor/commands';
import { projectStore } from '../store/database';
import { activeRuntime } from '../timeline/runtime';
import type { Runtime } from '../timeline/runtime';
import { reportError } from '../ui';
import { createChatController } from './controller';
import type { ChatController, TurnView } from './controller';
import { createChatStore } from './store';
import type { ChatStore } from './store';

let store: ChatStore | undefined, kept: { runtime: Runtime; controller: ChatController; ready: Promise<void> } | undefined;
// The wait of the next controller's first mount(): each dropped controller's own wait and its settled() (lane A 09:19).
let dropped: Promise<void> = Promise.resolve();

const drop = () => {
  if (!kept) return;
  const { controller, ready } = kept;
  controller.stop(); controller.unmount();
  dropped = Promise.all([ready, controller.settled()]).then(() => undefined);
  kept = undefined;
};
/** The kept controller for `runtime`; another runtime drops the kept one first (addendum 1 rule 1). */
const controllerFor = (runtime: Runtime, projectId: string) => {
  if (kept?.runtime === runtime) return kept;
  drop();
  store ??= createChatStore(projectStore);
  // Check-10: once its project is closed, a controller sees no runtime, never the next project's.
  kept = { runtime, controller: createChatController({ projectId, db: projectStore, store, runtime: () => activeRuntime === runtime ? runtime : undefined }), ready: dropped };
  return kept;
};
/** Closing the project (editor.tsx's cleanup) stops its controller at once; with none kept it does nothing. */
export function closeChat() { drop(); }

const act = (done: Promise<void>) => { done.catch(reportError); };

/** memo: the editor shell and the left panel draw on every painted frame of playback; the chat draws only on its own changes. */
export const ChatPanel = memo(function ChatPanel({ projectId, navigate }: { projectId: string; navigate: (path: string) => void }) {
  // EditorShell renders only after installRuntime (EditorRoute's effect sets `load` to ready after it), so a runtime is always there.
  const runtime = activeRuntime, chat = runtime && controllerFor(runtime, projectId);
  return <section aria-label="AI chat">{chat && <Chat controller={chat.controller} ready={chat.ready} navigate={navigate} />}</section>;
});

function Chat({ controller: c, ready, navigate }: { controller: ChatController; ready: Promise<void>; navigate: (path: string) => void }) {
  const s = useSyncExternalStore(c.subscribe, c.getState);
  const [text, setText] = useState(''), [history, setHistory] = useState(false), [asking, setAsking] = useState<string>();
  // Typed since the last send: a returned text does not overwrite it (§5.7).
  const typed = useRef(false);
  useEffect(() => {
    // StrictMode mounts, unmounts and mounts again: a mount() after its own cleanup would start the watcher with no panel.
    let alive = true;
    ready.then(() => alive ? c.mount() : undefined).catch(reportError);
    return () => { alive = false; c.unmount(); };
  }, [c, ready]);
  useEffect(() => { if (s.returnedText !== null && !typed.current) setText(s.returnedText); }, [s.returnedText]);
  // F3: no control before the first mount() resolves.
  const shown = s.conversationId !== null;
  const submit = (e: FormEvent) => { e.preventDefault(); if (c.send(text)) { setText(''); typed.current = false; } };
  const toggleHistory = () => { if (!history) act(c.listHistory()); setHistory(!history); setAsking(undefined); };
  return <>
    {shown && <div className="row">
      <button type="button" disabled={!s.canNewChat} onClick={() => act(c.newChat())}>New chat</button>
      <button type="button" onClick={toggleHistory}>History</button>
      <button type="button" onClick={() => dispatch({ type: 'feature', owner: 'T20', label: 'Report a chat problem' })}>Report a problem</button>
    </div>}
    {shown && history && <div role="dialog" aria-label="Chat history"><ul>{s.history.map(h => <li key={h.id}>
      <button type="button" disabled={!h.enabled} onClick={() => { setHistory(false); act(c.open(h.id)); }}>{h.title}</button> <small>{h.meta}</small>
      {h.canDelete && <button type="button" onClick={() => setAsking(h.id)}>Delete</button>}
      {h.canDelete && asking === h.id && <div><span>Delete this chat?</span><button type="button" onClick={() => { setAsking(undefined); act(c.removeConversation(h.id)); }}>Yes</button><button type="button" onClick={() => setAsking(undefined)}>No</button></div>}
    </li>)}</ul></div>}
    {s.noModel !== null && <><p>{s.noModel}</p><a href="/settings#ai-services" onClick={e => { e.preventDefault(); navigate('/settings#ai-services'); }}>Open Settings</a></>}
    {s.greeting !== null && <p>{s.greeting}</p>}
    {s.turns.map(t => <Turn key={t.id} turn={t} confirm={s.revertConfirm?.turnId === t.id ? s.revertConfirm.text : null} controller={c} />)}
    {s.pending !== null && <p>{s.pending}</p>}
    {s.pill && <details><summary>{s.pill.line}</summary><ul>{s.pill.tasks.map(task => <li key={task.id}>{task.title}</li>)}</ul></details>}
    {s.queued !== null && <div><span>Queued</span> {s.queued}</div>}
    {s.notSent.map(n => <div key={n.id}>
      <span>Not sent</span> {n.text}
      {n.canResend && <button type="button" onClick={() => c.resend(n.id)}>Resend</button>}
      <button type="button" onClick={() => act(c.deleteNotSent(n.id))}>Delete</button>
    </div>)}
    {s.deleteError !== null && <p>{s.deleteError}</p>}
    {shown && <form onSubmit={submit}>
      {s.sendError !== null && <p>{s.sendError}</p>}
      {s.running && <button type="button" onClick={() => c.stop()}>Stop</button>}
      <input aria-label="Message" placeholder={s.placeholder} value={text} onChange={e => { typed.current = true; setText(e.target.value); }} />
      <button type="submit">Send</button>
    </form>}
  </>;
}

/** One turn: the user's text, its rows in order with their headings, the live text and call, Revert and its notes. */
function Turn({ turn: t, confirm, controller: c }: { turn: TurnView; confirm: string | null; controller: ChatController }) {
  return <div>
    <p>{t.user}</p>
    {t.rows.map((row, i) => <Fragment key={i}>
      {row.kind === 'tool' ? <ToolLine row={row} calls={t.calls} /> : <p>{row.text}</p>}
      {t.headings.filter(h => h.afterRow === i).map((h, j) => <h4 key={j}>{h.title}</h4>)}
    </Fragment>)}
    {t.streaming !== '' && <p>{t.streaming}</p>}
    {t.running && <p>{t.running.label}</p>}
    {t.canRevert && <button type="button" onClick={() => c.askRevert(t.id)}>Revert</button>}
    {confirm !== null && <div><span>{confirm}</span><button type="button" onClick={() => act(c.confirmRevert())}>Yes</button><button type="button" onClick={() => c.cancelRevert()}>No</button></div>}
    {t.revertError !== null && <p>{t.revertError}</p>}
    {t.saveNote !== null && <p>{t.saveNote}</p>}
  </div>;
}

/** A tool row: its label opens the input and result of each of its calls; a failed row shows its code and error. */
function ToolLine({ row, calls }: { row: Extract<TurnView['rows'][number], { kind: 'tool' }>; calls: TurnView['calls'] }) {
  const failed = row.status === 'failed' ? calls[row.callId]?.result : null;
  return <>
    <details><summary>{row.label}</summary>{row.callIds.map(id => <pre key={id}>{JSON.stringify(calls[id]?.input)}{'\n'}{JSON.stringify(calls[id]?.result)}</pre>)}</details>
    {failed && <p>{String(failed.code)}: {String(failed.error)}</p>}
  </>;
}
