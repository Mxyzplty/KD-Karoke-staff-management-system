// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b: the chat panel's headless controller (plan §5.1-§5.8). It holds every rule of the panel, so the unit tests
// (K1-K12, plan §6.1) reach it with no DOM; `chat/panel.tsx` (commit 7) only renders its state. The state is rebuilt as a
// new object on every change and never changed in place, so `getState` suits useSyncExternalStore. Every store write goes
// through the ChatStore methods (plan §3.5).
import type { ToolResult } from '../agent/protocol';
import { modelFor, readProviders, targetOf } from '../settings/providers';
import type { ProjectStore } from '../store/database';
import type { Runtime } from '../timeline/runtime';
import { createChatExecutor } from './executor';
import { runningLabel } from './labels';
import { createQueue } from './loop';
import type { ChatRow, TurnQueue, TurnState, TurnStop } from './loop';
import type { ChatMessage, ChatProvider } from './provider';
import { revertTurn } from './revert';
import { sendTurn } from './session';
import { createChatStore } from './store';
import type { ChatDb, ChatStore, Conversation, ConversationSummary, StoredTurn } from './store';
import { streamProvider } from './stream';
import type { TodoInput, TodoTask } from './todo';
import { CHAT_TOOLS } from './tools';

/** The chat store's rows, and the project's media for the greeting (§5.5). A wrapper of test 17's shape
 *  (t20-store.test.ts:419-428) passes as this with the two media members added (K5, K6). */
export type ChatControllerDb = ChatDb & Pick<ProjectStore, 'projectAssets' | 'library'>;

export interface ChatControllerDeps {
  projectId: string;
  /** The app passes `projectStore` (§5.1). */
  db: ChatControllerDb;
  /** The app passes a guard over `activeRuntime` (runtime.ts:314) that gives this controller's runtime only while it is the active one (check-10): still the editor's own bus, so a Revert lands in its undo history (§4.3). */
  runtime: () => Runtime | undefined;
  /** Test seam (§5.1). By default `streamProvider(await targetOf(model))` (chat/stream.ts:229, settings/providers.ts:72). */
  provider?: ChatProvider;
  /** Test seam (§5.1): the clock of the history ages (K7). */
  now?: () => number;
  /** Test seam (K12). By default `createChatExecutor` over `deps.runtime` (§5.1), with no runtime while a live turn's runtime is not the current one (addendum 1 rule 4): the Executor's own `ui` default. */
  executor?: ReturnType<typeof createChatExecutor>;
  /** The page's one ChatStore, shared by every controller (lane A Q-A4 (b), Q-E2 (a)). Without it the controller builds its own store. */
  store?: ChatStore;
}

/** A call's input (the assistant `calls` entry) and result (its `tool` message; null before it has one) (§5.3, row 8; K11). */
export interface CallDetail { input: unknown; result: ToolResult | null }
/** A heading line after rows[afterRow]: one per agentTodo `start` among that row's callIds, the task's title (§5.3, row 11; K8). */
export interface HeadingLine { afterRow: number; title: string }
/** One turn of the open conversation, the running one included once beginTurn has resolved (§5.3). */
export interface TurnView {
  id: string;
  /** The user bubble: the turn's `user` (§5.3, row 5). */
  user: string;
  /** The turn's rows in order: text, event, tool and delivered guidance (`user`) rows (§5.3, rows 7, 9, 15; K2, K11). */
  rows: ChatRow[];
  /** The step's assistant text as it streams; '' between steps (§5.3, row 5). */
  streaming: string;
  /** The running row, from the tee's toolStart to the call's result; null when no call runs (§5.3, row 7; K11). */
  running: { callId: string; label: string } | null;
  /** Each call id of the turn's tool rows: a failed row's code and message, an expanded row's input and result (§5.3, row 8; K11). */
  calls: Record<string, CallDetail>;
  /** §5.3, row 11 (K8). */
  headings: HeadingLine[];
  /** null while the turn runs (§4.5). */
  stop: TurnStop | null;
  /** The Revert link: a turn with a stop, while no turn runs and no store call or Revert is pending (§4.5, row 18; K10). */
  canRevert: boolean;
  /** A rejected revertTurn's message, shown under this turn (§4.5, row 19). */
  revertError: string | null;
  /** A rejected endTurn's note: "This reply couldn't be saved. After a reload it shows as interrupted." (§5.7). */
  saveNote: string | null;
}
/** A not-sent chip (§5.4, row 16; K3). Delete is refused while a Revert, a change of the open conversation or a remove of a conversation is pending (review F4; lane A 29 Nov 01:49); a refused Delete changes nothing, and the chip has no flag for it. */
export interface NotSentView { id: string; text: string; /** Hidden while a turn runs. */ canResend: boolean }
/** A history popover row (§5.6, row 28; K7). */
export interface HistoryRow {
  id: string;
  /** The first user message, cut to 60 characters plus "…"; "New chat" with none (lane A Q7, 29 Nov 01:49). */
  title: string;
  /** "N messages · <age> ago", or "1 message · …"; the age "just now", "Xm", "Xh" or "Xd". */
  meta: string;
  /** false for the open conversation's row while a turn runs or a not-sent Delete's write is pending (§3.5's rule; lane A Q-R2 (a)). */
  canDelete: boolean;
  /** false for every other row while a turn runs (Q2 (a)). */
  enabled: boolean;
}
export interface ChatState {
  /** "Connect a model to use the AI chat." when the chat job has no model, else null (§5.7, row 4; K4). */
  noModel: string | null;
  /** The open conversation; null before mount. */
  conversationId: string | null;
  /** A turn runs. Stop shows exactly while it is true (§5.2, rows 3, 5; K1, K10). */
  running: boolean;
  /** New chat: false while a turn runs (§5.2, row 1; K10). */
  canNewChat: boolean;
  /** History: always true (§5.2, row 1; K10). */
  canOpenHistory: boolean;
  /** Idle "Ask for an edit or a question…", during a turn "Add guidance for this reply…" (§5.2, row 3). */
  placeholder: string;
  /** The user bubble shown at once, until beginTurn resolves; dropped if it rejects (§5.3, §5.7; K5). */
  pending: string | null;
  turns: TurnView[];
  /** The "Queued" chip's text, null when nothing waits (§5.4, row 15; K1, K2). */
  queued: string | null;
  /** From `conversation.notSent` (§5.4, row 16; K3). */
  notSent: NotSentView[];
  /** The inline confirm under a turn: "Undo this and everything after?" (§4.5, row 19). */
  revertConfirm: { turnId: string; text: string } | null;
  /** "<title> n/N" with a task in progress, else "n/N tasks"; null with no tasks (§5.3, row 11; K8). */
  pill: { line: string; tasks: TodoTask[] } | null;
  /** Only while the conversation has no turns, else null (§5.5, row 2; K9). */
  greeting: string | null;
  /** listHistory fills it, newest first (§5.6, row 28; K7); each stored turn's start also re-reads it (K27). */
  history: HistoryRow[];
  /** A rejected beginTurn: "Your message couldn't be saved, so it wasn't sent. Try again." (§5.7; K5). */
  sendError: string | null;
  /** The text handed back to the composer after a rejected beginTurn; the panel puts it back unless the user has typed (§5.7; K5). null after a Resend: its chip keeps it (review F3; lane A 29 Nov 01:49). */
  returnedText: string | null;
  /** A rejected removeNotSent: "This message couldn't be deleted. It may come back after a reload." (§5.7; K6). */
  deleteError: string | null;
}

export interface ChatController {
  getState(): ChatState;
  /** Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** true means clear the composer: a turn started, or the text was queued (§5.4, rows 3, 15). An empty or whitespace-only text is refused (lane A Q-E (a)), and so is a new turn with no runtime (addendum 1 rule 4). */
  send(text: string): boolean;
  stop(): void;
  newChat(): Promise<void>;
  listHistory(): Promise<void>;
  open(id: string): Promise<void>;
  removeConversation(id: string): Promise<void>;
  /** true means a turn started (§5.4, row 16). */
  resend(id: string): boolean;
  deleteNotSent(id: string): Promise<void>;
  askRevert(turnId: string): void;
  confirmRevert(): Promise<void>;
  cancelRevert(): void;
  /** The first call reads the providers, opens the newest conversation and starts the executor's watcher (§5.8; K12); a later call reads the providers and the greeting again and never loads; calls in flight share one promise, which starts the watcher only if no unmount() came after the latest mount() (addendum 1 rule 2). */
  mount(): Promise<void>;
  /** Stops the executor's watcher, but not while a turn runs: the turn goes on and stops the watcher at its end if the panel is still unmounted (addendum 1 rule 3; K12). */
  unmount(): void;
  /** Resolves when the live turn's last write has settled, and at once when no turn runs (lane A Q-E3 (a)): the last turn's run, which never rejects. */
  settled(): Promise<void>;
}

const INITIAL: ChatState = {
  noModel: null, conversationId: null, running: false, canNewChat: true, canOpenHistory: true, placeholder: 'Ask for an edit or a question…',
  pending: null, turns: [], queued: null, notSent: [], revertConfirm: null, pill: null, greeting: null, history: [],
  sendError: null, returnedText: null, deleteError: null,
};

type Model = NonNullable<ReturnType<typeof modelFor>>;
/** The turn that runs: its Stop signal and its queue of one, and what the screen shows before the store has it (§5.8). */
interface LiveTurn {
  abort: AbortController;
  queue: TurnQueue;
  /** The runtime the turn started on (addendum 1 rule 4). */
  home: Runtime;
  /** Set once beginTurn has resolved. */
  turn: StoredTurn | null;
  /** The last step's state, shown before its write lands. */
  state: TurnState | null;
  streaming: string;
  running: TurnView['running'];
  /** endTurn has taken the queue: a later send would be neither delivered nor stored as not-sent, so it is refused. */
  ended: boolean;
}

/** §5.6: under 1 min "just now", then whole minutes, hours or days, rounded down. */
const age = (ms: number) => ms < 60_000 ? 'just now'
  : `${ms < 3_600_000 ? `${Math.floor(ms / 60_000)}m` : ms < 86_400_000 ? `${Math.floor(ms / 3_600_000)}h` : `${Math.floor(ms / 86_400_000)}d`} ago`;
/** The running row while a call executes: the first call of the last assistant message with no tool result yet (§5.3). */
function openCall(messages: ChatMessage[]): TurnView['running'] {
  const answered = new Set(messages.map(m => m.role === 'tool' ? m.id : ''));
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const call = message.calls.find(c => !answered.has(c.id));
    return call ? { callId: call.id, label: runningLabel(call.name) } : null;
  }
  return null;
}

/** The mounted panel's controller, for sendToChat. */
let mounted: ChatController | undefined;

export function createChatController(deps: ChatControllerDeps): ChatController {
  const { projectId, db } = deps, now = deps.now ?? Date.now;
  const store = deps.store ?? createChatStore(db);
  // Rule 4 (addendum 1): while a live turn's runtime is not the current one, the default executor sees no runtime.
  const executor = deps.executor ?? createChatExecutor({ current: () => { const runtime = deps.runtime(); return live && live.home !== runtime ? undefined : runtime; } });
  const listeners = new Set<() => void>(), revertErrors = new Map<string, string>(), saveNotes = new Map<string, string>();
  let state = INITIAL;
  let model: Model | null = null, noModel: string | null = null, greeting: string | null = null;
  let conversation: Conversation | null = null, live: LiveTurn | null = null;
  let pending: string | null = null, queued: string | null = null, revertConfirm: ChatState['revertConfirm'] = null;
  let sendError: string | null = null, returnedText: string | null = null, deleteError: string | null = null;
  // locked: a Revert, a change of the open conversation or a remove of a conversation is pending. deleting: the not-sent Deletes whose write is pending.
  let locked = false, deleting = 0;
  // attached: between mount() and unmount(). mounting: the mount() in flight, shared by every call (addendum 1 rules 2, 3).
  let attached = false, mounting: Promise<void> | null = null, ending: Promise<void> = Promise.resolve();
  let listed: { rows: ConversationSummary[]; at: number } = { rows: [], at: 0 };

  const viewOf = (turn: StoredTurn): TurnView => {
    const mine = live?.turn === turn ? live : null, { rows, messages } = mine?.state ?? turn;
    const inputs = new Map<string, unknown>(), results = new Map<string, ToolResult>();
    for (const message of messages) {
      if (message.role === 'assistant') for (const call of message.calls) inputs.set(call.id, call.input);
      else if (message.role === 'tool') results.set(message.id, message.result);
    }
    const calls: Record<string, CallDetail> = {}, headings: HeadingLine[] = [];
    rows.forEach((row, afterRow) => {
      if (row.kind !== 'tool') return;
      for (const id of row.callIds) {
        const input = inputs.get(id), result = results.get(id) ?? null;
        calls[id] = { input, result };
        // With unique call ids, a done agentTodo row holds only calls the loop accepted (isTodoInput), each with applyTodo's result: its tasks.
        const todo = row.tool === 'agentTodo' && row.status === 'done' ? input as TodoInput : null;
        if (todo?.action === 'start') { const title = (result?.tasks as TodoTask[] | undefined)?.[todo.index]?.title; if (title !== undefined) headings.push({ afterRow, title }); }
      }
    });
    return {
      id: turn.id, user: turn.user, rows, streaming: mine?.streaming ?? '', running: mine?.running ?? null, calls, headings,
      stop: mine ? null : turn.stop ?? null,
      canRevert: turn.stop !== undefined && !live && !locked && deleting === 0,
      revertError: revertErrors.get(turn.id) ?? null, saveNote: saveNotes.get(turn.id) ?? null,
    };
  };
  /** Builds the state anew and tells the listeners. Called after every change, and only then. */
  const render = () => {
    const chat = conversation, running = live !== null;
    // The pill: the running turn's step todo, else the last turn's (§5.3).
    const tasks = (live?.state ?? chat?.turns.at(-1))?.todo.tasks ?? [];
    const done = tasks.filter(t => t.status === 'completed').length, active = tasks.find(t => t.status === 'in_progress');
    state = {
      noModel, conversationId: chat?.id ?? null, running, canNewChat: !running, canOpenHistory: true,
      placeholder: running ? 'Add guidance for this reply…' : 'Ask for an edit or a question…',
      pending, turns: chat?.turns.map(viewOf) ?? [], queued,
      notSent: chat?.notSent.map(n => ({ id: n.id, text: n.text, canResend: !running })) ?? [],
      revertConfirm,
      pill: tasks.length ? { line: active ? `${active.title} ${done}/${tasks.length}` : `${done}/${tasks.length} tasks`, tasks } : null,
      greeting: chat && !chat.turns.length ? greeting : null,
      history: listed.rows.map(h => ({
        id: h.id, title: h.title === '' ? 'New chat' : h.title.length > 60 ? `${h.title.slice(0, 60)}…` : h.title,
        meta: `${h.count} message${h.count === 1 ? '' : 's'} · ${age(listed.at - h.updatedAt)}`,
        canDelete: !((running || deleting > 0) && h.id === chat?.id), enabled: !running || h.id === chat?.id,
      })),
      sendError, returnedText, deleteError,
    };
    for (const listener of listeners) listener();
  };

  /** §5.5: the project's media and the matching Asset rows. "Analysed" is lane A's Q7 (a). */
  const readGreeting = async () => {
    const ids = new Set((await db.projectAssets(projectId)).map(l => l.assetId));
    const assets = (await db.library()).assets.filter(a => ids.has(a.id)), n = assets.length;
    const analysed = assets.some(a => a.processing_status === 'ready' && Object.values(a.processing_steps ?? {}).every(s => s === 'complete' || s === 'skipped'));
    greeting = !n ? 'Add footage to this project and I can help you edit it.'
      : `I can see ${n} clip${n === 1 ? '' : 's'}. ${analysed ? 'I can make a first cut, add captions or sync to music.' : 'Ask me for an edit.'}`;
  };
  const show = async (next: Conversation) => { conversation = next; revertConfirm = null; await readGreeting(); };
  const list = async () => { listed = { rows: await store.list(projectId), at: now() }; };
  /** A Revert, a change of the open conversation or a remove of a conversation: no send and no Revert link until it settles. */
  const exclusive = async (op: () => Promise<void>) => {
    locked = true;
    render();
    try { await op(); } finally { locked = false; render(); }
  };

  /** One stored turn (§5.4, §5.8). It never rejects: `send` does not wait for it. */
  const run = async (chat: Conversation, chosen: Model, mine: LiveTurn, text: string, notSentId?: string) => {
    const step = (next: TurnState, running: TurnView['running']) => { mine.state = next; mine.streaming = ''; mine.running = running; render(); };
    // Rule 4 (addendum 1): once another runtime is current, the turn is aborted, so the loop ends it `stopped`
    // (loop.ts:109-110) and it is stored that way, as after a Stop.
    const left = () => { const gone = deps.runtime() !== mine.home; if (gone) mine.abort.abort(); return gone; };
    try {
      const provider = deps.provider ?? streamProvider(await targetOf(chosen));
      await sendTurn({
        conversation: chat, text, notSentId, model: chosen, tools: CHAT_TOOLS, signal: mine.abort.signal,
        // No call reaches the executor once the turn's runtime is gone. The refusal throws after left() aborts, so the loop stores no
        // row for the call (loop.ts:88) and ends the turn `stopped` (loop.ts:110); contextOf closes the call NOT_RUN, as after a Stop.
        executor: { execute: call => left() ? Promise.reject(mine.abort.signal.reason) : executor.execute(call) },
        doc: () => mine.home.bus.doc,
        // The view first, then the store's write, so the screen does not wait on the disk (§5.8).
        store: {
          ...store,
          async beginTurn(...args) { const begun = await store.beginTurn(...args); mine.turn = begun; pending = null; render(); list().then(render, () => {}); return begun; },
          saveStep(c, turn, next) { left(); step(next, openCall(next.messages)); return store.saveStep(c, turn, next); },
          endTurn(c, turn, result, leftover) { mine.ended = true; step(result, null); return store.endTurn(c, turn, result, leftover); },
        },
        // The tee (§5.3): the streamed text and the running row, from the model's own events.
        provider: {
          async *stream(request, signal) {
            for await (const event of provider.stream(request, signal)) {
              left();
              if (event.type === 'text') { mine.streaming += event.text; render(); }
              else if (event.type === 'toolStart') { mine.running = { callId: event.id, label: runningLabel(event.name) }; render(); }
              yield event;
            }
          },
        },
        // The chip clears when the loop, or the turn's end, takes the text (§5.4).
        queue: { send: mine.queue.send, take: () => { const taken = mine.queue.take(); if (taken.length) { queued = null; render(); } return taken; } },
      });
    } catch {
      // Only beginTurn and endTurn reject sendTurn (session.ts:3-4): with no turn begun it was the turn's start (§5.7).
      if (mine.turn) saveNotes.set(mine.turn.id, 'This reply couldn\'t be saved. After a reload it shows as interrupted.');
      else { sendError = 'Your message couldn\'t be saved, so it wasn\'t sent. Try again.'; returnedText = notSentId === undefined ? text : null; }
    }
    live = null; pending = null; queued = null;
    // Rule 3 (addendum 1): a turn that ends while the panel is unmounted stops the watcher that unmount() left running.
    if (!attached) executor.watcher.stop();
    render();
  };
  const start = (text: string, notSentId?: string): boolean => {
    // Q-E (a; a Cutframe design choice): an empty or whitespace-only text is refused before any state change.
    if (!text.trim()) return false;
    const chat = conversation, chosen = model;
    if (!chat || !chosen || locked) return false;
    if (live) {
      // The queue of one (§5.4): the loop's queue ignores a second send silently, so the controller refuses it here.
      if (queued !== null || notSentId !== undefined || live.ended || !live.turn) return false;
      live.queue.send(text);
      queued = text;
      render();
      return true;
    }
    // Rule 4 (addendum 1): a new turn keeps the runtime it starts on; with none, nothing starts.
    const home = deps.runtime();
    if (!home) return false;
    const mine: LiveTurn = { abort: new AbortController(), queue: createQueue(), home, turn: null, state: null, streaming: '', running: null, ended: false };
    live = mine; pending = text; sendError = null; returnedText = null; revertConfirm = null;
    render();
    ending = run(chat, chosen, mine, text, notSentId);
    return true;
  };

  const controller: ChatController = {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    send: text => start(text),
    stop() { live?.abort.abort(); },
    async newChat() { if (!live && !locked) await exclusive(() => show(store.create(projectId))); },
    async listHistory() { await list(); render(); },
    async open(id) {
      if (live || locked || id === conversation?.id) return;
      await exclusive(async () => { const loaded = await store.load(projectId, id); if (loaded) await show(loaded); });
    },
    async removeConversation(id) {
      if (locked || ((live || deleting > 0) && id === conversation?.id)) return;
      await exclusive(async () => {
        await store.remove(projectId, id);
        if (id === conversation?.id) await show(store.create(projectId));
        await list();
      });
    },
    resend(id) {
      const entry = live ? undefined : conversation?.notSent.find(n => n.id === id);
      return !!entry && start(entry.text, id);
    },
    async deleteNotSent(id) {
      const chat = conversation;
      if (!chat || locked) return;
      deleteError = null; deleting++;
      // Memory drops the chip before the write (store.ts removeNotSent), so it is gone whether or not the write lands.
      const removal = store.removeNotSent(chat, id);
      render();
      try { await removal; } catch { deleteError = 'This message couldn\'t be deleted. It may come back after a reload.'; }
      deleting--;
      render();
    },
    askRevert(turnId) {
      if (!state.turns.find(t => t.id === turnId)?.canRevert) return;
      revertConfirm = { turnId, text: 'Undo this and everything after?' };
      render();
    },
    async confirmRevert() {
      const chat = conversation, turnId = revertConfirm?.turnId;
      if (!chat || turnId === undefined || live || locked) return;
      revertConfirm = null;
      revertErrors.delete(turnId);
      await exclusive(async () => {
        try { await revertTurn({ store, conversation: chat, turnId, bus: deps.runtime()!.bus }); }
        catch (e) { revertErrors.set(turnId, e instanceof Error ? e.message : String(e)); }
        await readGreeting();
      });
    },
    cancelRevert() { revertConfirm = null; render(); },
    mount() {
      mounted = controller;
      attached = true;
      return mounting ??= (async () => {
        try {
          model = modelFor(await readProviders(db), 'chat');
          noModel = model ? null : 'Connect a model to use the AI chat.';
          // Rule 2 (addendum 1): only the first call loads, so a later one keeps the open conversation and its running turn.
          if (conversation) await readGreeting();
          else { const [newest] = await store.list(projectId); await show((newest && await store.load(projectId, newest.id)) ?? store.create(projectId)); }
          if (attached) executor.watcher.start();
          render();
        } finally { mounting = null; }
      })();
    },
    unmount() { attached = false; if (!live) executor.watcher.stop(); if (mounted === controller) mounted = undefined; },
    settled: () => ending,
  };
  return controller;
}

/** For slice 3's presets hook (§1.3): sends `text` through the mounted panel's controller and returns its result; false when
 *  no panel is mounted. 2b calls it nowhere. */
export function sendToChat(text: string): boolean { return mounted?.send(text) ?? false; }
