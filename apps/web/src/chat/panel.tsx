// SPDX-License-Identifier: AGPL-3.0-only
// The AI chat panel (T20 slice 2b; plan §5.1-§5.7; addendum 1 rule 1): the AI tab's region over the headless ChatController,
// which holds every rule; the panel shows its state and calls its actions. The page keeps one controller per open project,
// keyed on the project's runtime, and one ChatStore shared by every controller (lane A Q-A3 (b), Q-E2 (a)). A new controller's
// first mount() waits until every dropped controller has settled (Q-E3 (a)); only this module waits, never a controller.
// Slice 3 (plan v2 §3-§5, §7.5): the Model picker, the billing line, the Context meter with its window entry, and replies
// rendered as markdown.
import { Fragment, memo, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { FormEvent } from 'react';
import { addStockToProject } from '../media/stock';
import { countTurn } from '../settings/meter';
import { contextWindow, listModels } from '../settings/protocols';
import { complete, targetOf } from '../settings/providers';
import { projectStore } from '../store/database';
import { activeRuntime } from '../timeline/runtime';
import type { Runtime } from '../timeline/runtime';
import { notify, reportError } from '../ui';
import { AttachFiles, useAttachments } from './attach';
import { Card } from './cards';
import { clearHeld, createChatController } from './controller';
import type { ChatController, ChatState, TurnView } from './controller';
import { Markdown } from './markdown';
import { ReportButton } from './report-dialog';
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
  kept = { runtime, controller: createChatController({ projectId, db: projectStore, store, runtime: () => activeRuntime === runtime ? runtime : undefined,
    // Slice 3's seams (plan v2 §3.2, §5.6, §5.7): T21's readers over the model's target, and the device counter.
    listModels: async model => listModels(await targetOf(model)), detectWindow: async model => contextWindow(await targetOf(model)), count: countTurn,
    summaryCall: complete, addStock: (item, signal) => addStockToProject(projectStore, projectId, item, { signal }) }), ready: dropped };
  return kept;
};
/** Closing the project (editor.tsx's cleanup) stops its controller at once, and a text sendToChat holds never reaches the next
 *  project's chat (slice 3 plan v2 §7.6); with none kept it does nothing else. */
export function closeChat() { drop(); clearHeld(); }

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
  // The composer holds typed text: a returned text does not overwrite it (§5.7).
  const typed = useRef(false), attach = useAttachments();
  useEffect(() => {
    // StrictMode mounts, unmounts and mounts again: a mount() after its own cleanup would start the watcher with no panel.
    let alive = true;
    ready.then(() => alive ? c.mount() : undefined).catch(reportError);
    return () => { alive = false; c.unmount(); };
  }, [c, ready]);
  // The count makes the same text returned twice show again (slice 3 plan v2 §7.6; lane A QE-2 (a)).
  useEffect(() => {
    if (s.returnedText === null) return;
    if (typed.current) {
      // The files of that message are not handed back either, so the notice names them.
      const names = s.returnedFiles.map(f => f.name).join(', ');
      notify(`The message box holds your draft. Not sent: ${s.returnedText.slice(0, 500)}${names && ` Files: ${names}`}`);
    } else { setText(s.returnedText); if (!attach.files.length && !attach.reading) attach.set(s.returnedFiles); }
  }, [s.returnedText, s.returnedCount]);
  // F3: no control before the first mount() resolves.
  const shown = s.conversationId !== null;
  const submit = (e: FormEvent) => { e.preventDefault(); if (!attach.reading && c.send(text, attach.files)) { setText(''); attach.set([]); typed.current = false; } };
  const toggleHistory = () => { if (!history) act(c.listHistory()); setHistory(!history); setAsking(undefined); };
  return <>
    {shown && <div className="row">
      <button type="button" disabled={!s.canNewChat} onClick={() => act(c.newChat())}>New chat</button>
      <button type="button" onClick={toggleHistory}>History</button>
      <ReportButton conversationId={s.conversationId!} />
    </div>}
    {shown && history && <div role="dialog" aria-label="Chat history"><ul>{s.history.map(h => <li key={h.id}>
      <button type="button" disabled={!h.enabled} onClick={() => { setHistory(false); act(c.open(h.id)); }}>{h.title}</button> <small>{h.meta}</small>
      {h.canDelete && <button type="button" onClick={() => setAsking(h.id)}>Delete</button>}
      {h.canDelete && asking === h.id && <div><span>Delete this chat?</span><button type="button" onClick={() => { setAsking(undefined); act(c.removeConversation(h.id)); }}>Yes</button><button type="button" onClick={() => setAsking(undefined)}>No</button></div>}
    </li>)}</ul></div>}
    {s.noModel !== null && <><p>{s.noModel}</p><a href="/settings#ai-services" onClick={e => { e.preventDefault(); navigate('/settings#ai-services'); }}>Open Settings</a></>}
    {s.greeting !== null && <p>{s.greeting}</p>}
    {s.turns.map(t => <Turn key={t.id} turn={t} confirm={s.revertConfirm?.turnId === t.id ? s.revertConfirm.text : null} cards={s.cards} controller={c} />)}
    {s.pending !== null && <p>{s.pending}</p>}
    {s.summarising && <p>Summarising earlier messages…</p>}
    {/* The key closes an open window entry when the model changes: its number was typed for the old one. */}
    {shown && s.meter && <ContextMeter key={JSON.stringify([s.model?.connection, s.model?.model])} meter={s.meter} error={s.windowError} controller={c} />}
    {s.pill && <details><summary>{s.pill.line}</summary><ul>{s.pill.tasks.map(task => <li key={task.id}>{task.title}</li>)}</ul></details>}
    {s.queued.map((message, i) => <div key={i}><span>Queued</span> {message}</div>)}
    {s.notSent.map(n => <div key={n.id}>
      <span>Not sent</span> {n.text}
      {n.canResend && <button type="button" onClick={() => c.resend(n.id)}>Resend</button>}
      <button type="button" onClick={() => act(c.deleteNotSent(n.id))}>Delete</button>
    </div>)}
    {s.deleteError !== null && <p>{s.deleteError}</p>}
    {shown && <form onSubmit={submit}>
      {s.model && <ModelPicker state={s} controller={c} />}
      {s.sendError !== null && <p>{s.sendError}</p>}
      {(s.running || Object.values(s.cards).some(v => v.busy)) && <button type="button" onClick={() => c.stop()}>Stop</button>}
      <input aria-label="Message" placeholder={s.placeholder} value={text} onChange={e => { typed.current = e.target.value !== ''; setText(e.target.value); }} />
      <button type="submit">Send</button>
      <AttachFiles attach={attach} disabled={s.running} />
    </form>}
    {shown && s.billing && <p>{s.billing.billedBy === null ? 'Runs on your machine. No provider bills it.'
      : <>Billed by {s.billing.billedBy}{s.billing.pricing && <> · <a href={s.billing.pricing} target="_blank" rel="noreferrer">Pricing</a></>}</>}</p>}
  </>;
}

/** §3.1: the chat connection's models, listed on the first focus; before a list, the current model only. */
function ModelPicker({ state: s, controller: c }: { state: ChatState; controller: ChatController }) {
  const current = s.model!.model, names = s.models.state === 'ready' ? s.models.names : [];
  const options = names.includes(current) ? names : [current, ...names];
  return <>
    <select aria-label="Model" value={current} disabled={!s.canPickModel} onFocus={() => act(c.listModels())} onChange={e => act(c.pickModel(e.target.value))}>
      {options.map(name => <option key={name} value={name}>{name}</option>)}
    </select>
    {s.models.error !== null && <p>{s.models.error}</p>}
  </>;
}

const tokens = (n: number) => n.toLocaleString('en-US');
/** §5.4-§5.6: the number (hidden with no usage), the bar (with a window and a number), and the window entry on the same line. */
function ContextMeter({ meter: m, error, controller: c }: { meter: NonNullable<ChatState['meter']>; error: string | null; controller: ChatController }) {
  const [editing, setEditing] = useState(false), [value, setValue] = useState(''), [refused, setRefused] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // An empty field removes the stored window (§5.6), but the browser also gives '' for an entry that is no number, like `12e`:
  // NaN is refused. A refused value keeps the field open with its error.
  const save = () => act(c.setWindow(input.current?.validity.badInput ? NaN : value.trim() === '' ? null : Number(value))
    .then(() => { if (c.getState().windowError === null) setEditing(false); else setRefused(true); }));
  return <div role="group" aria-label="Context">
    {m.used !== null && <span>{m.window === null ? `${tokens(m.used)} tokens` : `${tokens(m.used)} / ${tokens(m.window)} tokens · ${m.percent} %`}</span>}
    {m.used !== null && m.window !== null && <meter min={0} max={m.window} value={Math.min(m.used, m.window)} />}
    {editing ? <>
      <input ref={input} type="number" aria-label="Context window (tokens)" min="1" step="1" value={value} onChange={e => setValue(e.target.value)} />
      <button type="button" onClick={save}>Save</button>
      <button type="button" onClick={() => setEditing(false)}>Cancel</button>
      {refused && error !== null && <p>{error}</p>}
    </> : <button type="button" onClick={() => { setValue(m.window === null ? '' : String(m.window)); setRefused(false); setEditing(true); }}>{m.window === null ? 'Set context window' : 'Change'}</button>}
  </div>;
}

/** §7.5: an assistant reply, rendered as markdown; memo: a finished reply is not parsed again while another one streams. */
const AssistantText = memo(function AssistantText({ text }: { text: string }) {
  return <div><Markdown text={text} /></div>;
});

/** One turn: the user's text, its rows in order with their headings, the live text and call, Revert and its notes. */
function Turn({ turn: t, confirm, cards, controller: c }: { turn: TurnView; confirm: string | null; cards: ChatState['cards']; controller: ChatController }) {
  return <div>
    {t.summarised && <p>Earlier messages summarised</p>}
    <p>{t.user}</p>
    {t.attachments.length > 0 && <ul aria-label="Attachments">{t.attachments.map((name, i) => <li key={i}>{name}</li>)}</ul>}
    {t.rows.map((row, i) => <Fragment key={i}>
      {row.kind === 'tool' ? <ToolLine row={row} calls={t.calls} /> : row.kind === 'text' ? <AssistantText text={row.text} /> : row.kind === 'card' ? <Card card={row} view={cards[row.id]} answer={pick => act(c.answerCard(row.id, pick))} /> : <p>{row.text}</p>}
      {t.headings.filter(h => h.afterRow === i).map((h, j) => <h4 key={j}>{h.title}</h4>)}
    </Fragment>)}
    {t.streaming !== '' && <AssistantText text={t.streaming} />}
    {t.running && <p>{t.running.label}</p>}
    {t.canRetry && <button type="button" onClick={() => c.retry(t.id)}>Retry</button>}
    {t.canRevert && <button type="button" onClick={() => c.askRevert(t.id)}>Revert</button>}
    {confirm !== null && <div><span>{confirm}</span><button type="button" onClick={() => act(c.confirmRevert())}>Yes</button><button type="button" onClick={() => c.cancelRevert()}>No</button></div>}
    {t.revertError !== null && <p>{t.revertError}</p>}
    {t.saveNote !== null && <p>{t.saveNote}</p>}
  </div>;
}

/** A tool row: its label opens the input and result of each of its calls; a failed row shows its code and its message (its error when it has none). */
function ToolLine({ row, calls }: { row: Extract<TurnView['rows'][number], { kind: 'tool' }>; calls: TurnView['calls'] }) {
  const failed = row.status === 'failed' ? calls[row.callId]?.result : null;
  return <>
    <details><summary>{row.label}</summary>{row.callIds.map(id => <pre key={id}>{JSON.stringify(calls[id]?.input)}{'\n'}{JSON.stringify(calls[id]?.result)}</pre>)}</details>
    {failed && <p>{String(failed.code)}: {String(failed.message ?? failed.error)}</p>}
  </>;
}
