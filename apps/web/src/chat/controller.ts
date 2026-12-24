// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b: the chat panel's headless controller (plan §5.1-§5.8). It holds every rule of the panel, so the unit tests
// (K1-K12, plan §6.1) reach it with no DOM; `chat/panel.tsx` (commit 7) only renders its state. The state is rebuilt as a
// new object on every change and never changed in place, so `getState` suits useSyncExternalStore. Every store write goes
// through the ChatStore methods (plan §3.5).
import type { ToolResult } from '../agent/protocol';
import { finite, inputOf } from '../settings/meter';
import { billingOf, modelFor, readProviders, saveProviders, targetOf } from '../settings/providers';
import type { ModelChoice } from '../settings/providers';
import type { ProjectStore } from '../store/database';
import type { Runtime } from '../timeline/runtime';
import type { ChatAttachment } from './attachments';
import { readCap } from './cap';
import { compact, tooLong } from './compact';
import type { createChatExecutor } from './executor';
import { cardContext, cardViews, openCardIn, submitCard, userText } from './interact';
import type { CardAnswer, CardPick, CardStatus, CardSteps, CardView } from './interact';
import { runningLabel } from './labels';
import type { ChatRow, TurnState, TurnStop } from './loop';
import type { ChatMessage, ChatProvider, TokenUsage } from './provider';
import { createQueue } from './queue';
import type { ChatQueue } from './queue';
import { revertTurn } from './revert';
import { sendTurn } from './session';
import { editorState } from './snapshot';
import { stoppable } from './stop';
import { createChatStore, isRefused } from './store';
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
  /** Slice 3 seam (plan v2 §3.2, §8): the chat connection's models with their windows. The app passes `listModels` over `targetOf`; without it nothing is listed. */
  listModels?: (model: Model) => Promise<{ model: string; window: number | null }[]>;
  /** Slice 3 seam (§5.6, §8): the provider's window for a model. The app passes `contextWindow` over `targetOf`; without it nothing is detected. */
  detectWindow?: (model: Model) => Promise<number | null>;
  /** Slice 3 seam (§5.7, §8): the device counter. The app passes `countTurn`; without it nothing is counted. */
  count?: (connection: string, input: number, output: number, cacheRead?: number, cacheWrite?: number) => void;
  /** Slice 3b seam (plan v2 §6.3): the summary's one model call. The app passes `complete`, which also counts it; without it nothing is summarised. */
  summaryCall?: (model: Model, turn: { system: string; user: string; maxTokens: number }, signal: AbortSignal) => Promise<{ text: string; cut?: boolean; output?: number }>;
  /** Imports a stock clip chosen on a card (row 39). */
  addStock?: CardSteps['addStock'];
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
  /** The names of the message's files (row 31). */
  attachments: string[];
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
  /** The Retry button (row 22): the last turn, when it ended in an error row that offers it and Revert is allowed too. */
  canRetry: boolean;
  /** A rejected revertTurn's message, shown under this turn (§4.5, row 19). */
  revertError: string | null;
  /** A rejected endTurn's note: "This reply couldn't be saved. After a reload it shows as interrupted." (§5.7). */
  saveNote: string | null;
  /** The earlier messages were summarised at this turn's start (row 41; plan v2 §6.5). */
  summarised: boolean;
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
  /** A turn runs. Stop shows while it is true (§5.2, rows 3, 5; K1, K10), and while a card's clips are imported. */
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
  /** One "Queued" chip per waiting message, in the order they were sent (§5.4, row 15; K1, K2). */
  queued: string[];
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
  /** The files of that message, handed back with its text (row 31). */
  returnedFiles: ChatAttachment[];
  /** A rejected removeNotSent: "This message couldn't be deleted. It may come back after a reload." (§5.7; K6). */
  deleteError: string | null;
  /** The chat model's connection id and model name; null with no chat model (slice 3 plan v2 §3.1; K30). */
  model: ModelChoice | null;
  /** The picker's list of the chat connection's models: idle, loading, ready with the names, or error with "Couldn't list models: <message>" (§3.1; K31, K32). */
  models: { state: 'idle' | 'loading' | 'ready' | 'error'; names: string[]; error: string | null };
  /** The picker is enabled: a chat model, no turn running and nothing locked (§3.4, row 1; K30). */
  canPickModel: boolean;
  /** Who bills the chat model's usage, from billingOf; null with no chat model (§4, row 14; K34). */
  billing: { billedBy: string | null; pricing?: string } | null;
  /** used: the newest usage's whole input (inputOf) + output, null before any (the hidden number); window: the stored window, else null; percent: Math.round(used / window * 100) when both are known. null with no chat model (§5.4, §5.5; K35-K37). */
  meter: { used: number | null; window: number | null; percent: number | null } | null;
  /** setWindow's refusal: "Enter a whole number of tokens." (§5.6; K38). */
  windowError: string | null;
  /** Goes up by 1 each time returnedText is set, so the panel puts the same text back twice (§7.6; K43). */
  returnedCount: number;
  /** The summary call of the starting turn runs (row 41; plan v2 §6.3). */
  summarising: boolean;
  /** Each card row's view, by card id (rows 38, 39). */
  cards: Record<string, CardView>;
}

export interface ChatController {
  getState(): ChatState;
  /** Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** true means clear the composer: a turn started, or the text was queued (§5.4, rows 3, 15). An empty or whitespace-only text is refused (lane A Q-E (a)), and so is a new turn with no runtime (addendum 1 rule 4). */
  send(text: string, files?: ChatAttachment[]): boolean;
  stop(): void;
  newChat(): Promise<void>;
  listHistory(): Promise<void>;
  open(id: string): Promise<void>;
  removeConversation(id: string): Promise<void>;
  /** true means a turn started (§5.4, row 16). */
  resend(id: string): boolean;
  /** Sends the last turn's text and files again in place of that turn (row 22). true means a turn started. */
  retry(turnId: string): boolean;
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
  /** Lists the chat connection's models once per mount, while canPickModel (slice 3 plan v2 §3.1, §3.4; K31, K32). */
  listModels(): Promise<void>;
  /** Writes `jobs.chat = { connection, model: name }` on a fresh read; nothing while !canPickModel; a rejected write keeps the old model and rejects (§3.3, §3.4; K33). */
  pickModel(name: string): Promise<void>;
  /** Stores the chat model's window: a whole number ≥ 1, or null to remove it; anything else sets windowError and stores nothing (§5.6, G7b; K38). */
  setWindow(value: number | null): Promise<void>;
  /** Submits an open card (interact.ts submitCard); refused while its `canSubmit` is false. It never rejects. */
  answerCard(cardId: string, pick: CardPick): Promise<void>;
}

const INITIAL: ChatState = {
  noModel: null, conversationId: null, running: false, canNewChat: true, canOpenHistory: true, placeholder: 'Ask for an edit or a question…',
  pending: null, turns: [], queued: [], notSent: [], revertConfirm: null, pill: null, greeting: null, history: [],
  sendError: null, returnedText: null, returnedFiles: [], deleteError: null,
  model: null, models: { state: 'idle', names: [], error: null }, canPickModel: false, billing: null, meter: null, windowError: null, returnedCount: 0,
  summarising: false, cards: {},
};

type Model = NonNullable<ReturnType<typeof modelFor>>;
/** The turn that runs: its Stop signal and its queue, and what the screen shows before the store has it (§5.8). */
interface LiveTurn {
  abort: AbortController;
  queue: ChatQueue;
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
  /** The summary call before the turn runs (slice 3b). */
  summarising: boolean;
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

/** The windows map's key for a model (slice 3 plan v2 §5.6). */
const windowKey = (connection: string, model: string) => JSON.stringify([connection, model]);

/** The mounted panel's controller and its hand-over of a text, for sendToChat. */
let mounted: { controller: ChatController; take: (text: string) => boolean } | undefined;
/** sendToChat's text while no panel is mounted; the next mount() hands it on (slice 3 plan v2 §7.6). */
let held: string | null = null;

export function createChatController(deps: ChatControllerDeps): ChatController {
  const { projectId, db } = deps, now = deps.now ?? Date.now;
  const store = deps.store ?? createChatStore(db);
  // Rule 4 (addendum 1): while a live turn's runtime is not the current one, the default executor sees no runtime.
  const executor = stoppable({ current: () => { const runtime = deps.runtime(); return live && live.home !== runtime ? undefined : runtime; } }, deps.executor);
  const listeners = new Set<() => void>(), revertErrors = new Map<string, string>(), saveNotes = new Map<string, string>();
  let state = INITIAL;
  let model: Model | null = null, noModel: string | null = null, greeting: string | null = null;
  let conversation: Conversation | null = null, live: LiveTurn | null = null;
  let pending: string | null = null, revertConfirm: ChatState['revertConfirm'] = null;
  let returnedFiles: ChatAttachment[] = [];
  let sendError: string | null = null, returnedText: string | null = null, deleteError: string | null = null;
  // locked: a Revert, a change of the open conversation or a remove of a conversation is pending. deleting: the not-sent Deletes whose write is pending.
  let locked = false, deleting = 0;
  // attached: between mount() and unmount(). mounting: the mount() in flight, shared by every call (addendum 1 rules 2, 3).
  let attached = false, mounting: Promise<void> | null = null, ending: Promise<void> = Promise.resolve();
  let importing: AbortController | null = null, cardStatus: CardStatus | null = null;
  let listed: { rows: ConversationSummary[]; at: number } = { rows: [], at: 0 };
  // Slice 3 (plan v2 §3, §5): the picker's list and its entries (reset by each mount()), the stored windows (read by each
  // mount()), the model keys this controller has detected a window for, and the counter of returnedText.
  let models: ChatState['models'] = INITIAL.models, entries: { model: string; window: number | null }[] = [];
  let windows: Record<string, number> = {}, windowError: string | null = null, returnedCount = 0;
  const detected = new Set<string>();
  const canPick = () => model !== null && live === null && !locked;

  const viewOf = (turn: StoredTurn): TurnView => {
    const mine = live?.turn === turn ? live : null, { rows: own, messages } = mine?.state ?? turn;
    // Slice 3b: a failed summary's line comes before the turn's own rows.
    const rows: ChatRow[] = turn.notice === undefined ? own : [{ kind: 'event', text: turn.notice }, ...own];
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
    const canRevert = turn.stop !== undefined && !live && !locked && deleting === 0, last = rows.at(-1);
    return {
      id: turn.id, user: turn.user, attachments: turn.attachments?.map(a => a.name) ?? [], rows, streaming: mine?.streaming ?? '', running: mine?.running ?? null, calls, headings,
      stop: mine ? null : turn.stop ?? null,
      canRevert, canRetry: canRevert && turn === conversation?.turns.at(-1) && last?.kind === 'error' && last.retry,
      revertError: revertErrors.get(turn.id) ?? null, saveNote: saveNotes.get(turn.id) ?? null,
      summarised: conversation?.compacted?.atTurnId === turn.id,
    };
  };
  /** §5.4: the newest usage of the open conversation without the refused turns, the live step's first, as the whole input + output; the window under the model's key. */
  const meterOf = (chosen: Model): NonNullable<ChatState['meter']> => {
    let usage = live?.state?.usage;
    for (let i = (conversation?.turns.length ?? 0) - 1; !usage && i >= 0; i--) if (!isRefused(conversation!.turns[i])) usage = conversation!.turns[i].usage;
    const used = usage ? inputOf(usage) + finite(usage.output) : null, window = windows[windowKey(chosen.connection.id, chosen.model)] ?? null;
    return { used, window, percent: used !== null && window !== null ? Math.round(used / window * 100) : null };
  };
  /** §4: who bills the chat model's usage, from billingOf. */
  const billingFor = (chosen: Model): NonNullable<ChatState['billing']> => {
    const { billedBy, pricing } = billingOf(chosen.connection);
    return pricing ? { billedBy, pricing } : { billedBy };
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
      pending, turns: chat?.turns.map(viewOf) ?? [], queued: live?.queue.waiting() ?? [],
      notSent: chat?.notSent.map(n => ({ id: n.id, text: n.text, canResend: !running })) ?? [],
      revertConfirm,
      pill: tasks.length ? { line: active ? `${active.title} ${done}/${tasks.length}` : `${done}/${tasks.length} tasks`, tasks } : null,
      greeting: chat && !chat.turns.length ? greeting : null,
      history: listed.rows.map(h => ({
        id: h.id, title: h.title === '' ? 'New chat' : h.title.length > 60 ? `${h.title.slice(0, 60)}…` : h.title,
        meta: `${h.count} message${h.count === 1 ? '' : 's'} · ${age(listed.at - h.updatedAt)}`,
        canDelete: !((running || deleting > 0) && h.id === chat?.id), enabled: !running || h.id === chat?.id,
      })),
      sendError, returnedText, returnedFiles, deleteError,
      model: model && { connection: model.connection.id, model: model.model }, models, canPickModel: canPick(),
      billing: model && billingFor(model), meter: model && meterOf(model), windowError, returnedCount,
      summarising: live?.summarising ?? false,
      cards: cardViews(chat?.turns.map(t => t === live?.turn && live.state ? { ...t, rows: live.state.rows } : t) ?? [], !running && !locked && model !== null, cardStatus),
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
  const run = async (chat: Conversation, chosen: Model, mine: LiveTurn, text: string, notSentId?: string, files: ChatAttachment[] = [], card?: { answer: CardAnswer; begun: () => void }, replaces?: string) => {
    const step = (next: TurnState, running: TurnView['running']) => { mine.state = next; mine.streaming = ''; mine.running = running; render(); };
    // Rule 4 (addendum 1): once another runtime is current, the turn is aborted, so the loop ends it `stopped`
    // (loop.ts:109-110) and it is stored that way, as after a Stop.
    const left = () => { const gone = deps.runtime() !== mine.home; if (gone) mine.abort.abort(); return gone; };
    // Slice 3b (plan v2 §6.2), only with a known window: first the fit check, then compaction.
    // Both count the text the model gets: an answer's data too.
    const message = userText(text, card?.answer);
    const { window } = meterOf(chosen), refused = window === null ? null : tooLong(message, files, window, chosen.model), { summaryCall } = deps;
    try {
      if (refused !== null) throw new Error(refused);
      const provider = deps.provider ?? streamProvider(await targetOf(chosen));
      const notice = window === null || !summaryCall ? undefined : await compact({
        // Neither the size nor the summary has a refused turn or the turn that a Retry replaces; the marker goes to the stored conversation, which still has it.
        store: { ...store, summarise: (_, marker) => store.summarise(chat, marker) }, conversation: { ...chat, turns: chat.turns.filter(t => t.id !== replaces && !isRefused(t)) },
        text: message, files, window, model: chosen.model, signal: mine.abort.signal,
        state: () => editorState(mine.home, db).catch(() => ''),
        call: async turn => {
          mine.summarising = true;
          render();
          try { return await summaryCall(chosen, turn, mine.abort.signal); } finally { mine.summarising = false; left(); render(); }
        },
      });
      const cap = await readCap(db);
      // Stopped during the summary: the turn is stored as stopped, and no chat request starts.
      const stopped = mine.abort.signal.aborted;
      await sendTurn({
        attachments: files, editorState: () => { left(); return editorState(mine.home, db); },
        conversation: chat, text, notSentId, replaces, model: chosen, tools: CHAT_TOOLS, signal: mine.abort.signal, cap,
        answer: card?.answer, cards: cardContext(mine.home),
        // No call reaches the executor once the turn's runtime is gone. The refusal throws after left() aborts, so the loop stores no
        // row for the call (loop.ts:88) and ends the turn `stopped` (loop.ts:110); contextOf closes the call NOT_RUN, as after a Stop.
        executor: { execute: (call, givenUp) => left() ? Promise.reject(mine.abort.signal.reason) : executor.execute(call, mine.abort.signal, givenUp) },
        doc: () => mine.home.bus.doc,
        // The view first, then the store's write, so the screen does not wait on the disk (§5.8).
        store: {
          ...store,
          async beginTurn(...args) { args[7] = notice; const begun = await store.beginTurn(...args); mine.turn = begun; pending = null; render(); card?.begun(); list().then(render, () => {}); return begun; },
          saveStep(c, turn, next) { left(); step(next, openCall(next.messages)); return store.saveStep(c, turn, next); },
          endTurn(c, turn, result, leftover) { mine.ended = true; step(result, null); return store.endTurn(c, turn, result, leftover); },
        },
        // The tee (§5.3): the streamed text and the running row, from the model's own events. Each model request is counted once
        // with its last usage, also when the stream stops after it (slice 3 plan v2 §5.7, row 17).
        provider: {
          async *stream(request, signal) {
            if (stopped) throw mine.abort.signal.reason;
            let last: TokenUsage | null = null;
            try {
              for await (const event of provider.stream(request, signal)) {
                left();
                if (event.type === 'text') { mine.streaming += event.text; render(); }
                else if (event.type === 'toolStart') { mine.running = { callId: event.id, label: runningLabel(event.name) }; render(); }
                else if (event.type === 'usage') last = event;
                yield event;
              }
            } finally {
              if (last) {
                const { input, output, cacheRead, cacheWrite } = last, { id } = chosen.connection;
                if (cacheRead === undefined && cacheWrite === undefined) deps.count?.(id, input, output);
                else deps.count?.(id, input, output, cacheRead, cacheWrite);
              }
            }
          },
        },
        // The chip clears when the loop, or the turn's end, takes the text (§5.4).
        queue: { send: mine.queue.send, take: () => { const taken = mine.queue.take(); if (taken.length) render(); return taken; } },
      });
    } catch {
      // Only beginTurn and endTurn reject sendTurn (session.ts:3-4): with no turn begun it was the turn's start (§5.7).
      if (mine.turn) saveNotes.set(mine.turn.id, 'This reply couldn\'t be saved. After a reload it shows as interrupted.');
      else { sendError = refused ?? 'Your message couldn\'t be saved, so it wasn\'t sent. Try again.'; returnedText = notSentId === undefined && !card && replaces === undefined ? text : null; returnedFiles = files; if (returnedText !== null) returnedCount++; }
    }
    live = null; pending = null;
    // Rule 3 (addendum 1): a turn that ends while the panel is unmounted stops the watcher that unmount() left running.
    if (!attached) executor.watcher.stop();
    render();
  };
  const start = (text: string, notSentId?: string, files: ChatAttachment[] = [], card?: { answer: CardAnswer; begun: () => void }, replaces?: string): boolean => {
    // Q-E (a; a Cutframe design choice): an empty or whitespace-only text is refused before any state change.
    if (!text.trim()) return false;
    const chat = conversation, chosen = model;
    if (!chat || !chosen || locked) return false;
    if (live) {
      if (files.length || notSentId !== undefined || card || live.ended || !live.turn || !live.queue.send(text)) return false;
      render();
      return true;
    }
    // Rule 4 (addendum 1): a new turn keeps the runtime it starts on; with none, nothing starts.
    const home = deps.runtime();
    if (!home) return false;
    const mine: LiveTurn = { abort: new AbortController(), queue: createQueue(), home, turn: null, state: null, streaming: '', running: null, ended: false, summarising: false };
    live = mine; pending = replaces === undefined ? text : null; sendError = null; returnedText = null; returnedFiles = []; revertConfirm = null;
    render();
    // An import can outlive the panel: unmount() then stopped the watcher before this turn.
    if (card && !attached) executor.watcher.start();
    ending = run(chat, chosen, mine, text, notSentId, files, card, replaces);
    return true;
  };
  /** sendToChat on this controller (§7.6): `send`, and a refused text goes to the composer. */
  const take = (text: string): boolean => {
    if (start(text)) return true;
    returnedText = text; returnedFiles = []; returnedCount++;
    render();
    return false;
  };
  // Each change of the providers row reads it and writes it before the next change reads, so that none is lost; a rejected write
  // rejects its own call only.
  let settling: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(change: () => Promise<T>): Promise<T> => {
    const result = settling.then(change);
    settling = result.catch(() => {});
    return result;
  };
  /** §5.6, Q7 (a): once per model key per controller, and only with no stored window, the provider's window is asked for and
   *  stored on a fresh read; a null result stores nothing. Not awaited by mount(), and it never rejects. */
  const detect = (chosen: Model) => {
    const key = windowKey(chosen.connection.id, chosen.model), seam = deps.detectWindow;
    if (!seam || windows[key] !== undefined || detected.has(key)) return;
    detected.add(key);
    void (async () => {
      try {
        const value = await seam(chosen);
        if (value === null) return;
        await inTurn(async () => {
          const settings = await readProviders(db);
          // A window entered meanwhile wins.
          if (settings.windows?.[key] !== undefined) return;
          const next = { ...settings, windows: { ...settings.windows, [key]: value } };
          await saveProviders(db, next);
          windows = next.windows;
          render();
        });
      } catch { /* no window detected: the user can enter one */ }
    })();
  };

  const controller: ChatController = {
    getState: () => state,
    subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    send: (text, files) => start(text, undefined, files),
    stop() { live?.abort.abort(); importing?.abort(); },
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
    retry(turnId) {
      const turn = conversation?.turns.find(t => t.id === turnId);
      return !!turn && viewOf(turn).canRetry && start(turn.user, undefined, turn.attachments, turn.answer && { answer: turn.answer, begun: () => {} }, turnId);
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
      mounted = { controller, take };
      attached = true;
      return mounting ??= (async () => {
        try {
          const settings = await readProviders(db);
          model = modelFor(settings, 'chat');
          noModel = model ? null : 'Connect a model to use the AI chat.';
          // Slice 3: the stored windows are read again, and the picker lists again on its next focus.
          windows = settings.windows ?? {}; models = INITIAL.models; entries = [];
          // Rule 2 (addendum 1): only the first call loads, so a later one keeps the open conversation and its running turn.
          if (conversation) await readGreeting();
          else { const [newest] = await store.list(projectId); await show((newest && await store.load(projectId, newest.id)) ?? store.create(projectId)); }
          if (attached) executor.watcher.start();
          render();
          // §7.6: a text sendToChat held while no panel was mounted goes to this one.
          if (held !== null && mounted?.controller === controller) { const text = held; held = null; take(text); }
          if (model) detect(model);
        } finally { mounting = null; }
      })();
    },
    unmount() { attached = false; if (!live) executor.watcher.stop(); if (mounted?.controller === controller) mounted = undefined; },
    settled: () => ending,
    async listModels() {
      const chosen = model, seam = deps.listModels;
      if (!chosen || !seam || !canPick() || models.state === 'loading' || models.state === 'ready') return;
      const loading: ChatState['models'] = { state: 'loading', names: [], error: null };
      models = loading;
      render();
      try {
        const found = await seam(chosen);
        // A mount() since the request started has reset the list: this answer is dropped.
        if (models !== loading) return;
        entries = found;
        models = { state: 'ready', names: found.map(e => e.model), error: null };
      } catch (e) {
        if (models !== loading) return;
        models = { state: 'error', names: [], error: `Couldn't list models: ${e instanceof Error ? e.message : String(e)}` };
      }
      render();
    },
    async pickModel(name) {
      const chosen = model;
      if (!chosen || !canPick()) return;
      await inTurn(async () => {
        const settings = await readProviders(db), key = windowKey(chosen.connection.id, name);
        // The listed window is stored with the pick unless a window is already stored for that model (§5.6).
        const window = entries.find(e => e.model === name)?.window ?? null;
        const next = { ...settings, jobs: { ...settings.jobs, chat: { connection: chosen.connection.id, model: name } },
          ...(window !== null && settings.windows?.[key] === undefined ? { windows: { ...settings.windows, [key]: window } } : {}) };
        // A rejected write leaves the old model and rejects, for the panel's reportError (§3.3).
        await saveProviders(db, next);
        model = { connection: chosen.connection, model: name };
        windows = next.windows ?? {};
        render();
      });
    },
    async setWindow(value) {
      const chosen = model;
      if (!chosen) return;
      if (value !== null && !(Number.isInteger(value) && value >= 1)) { windowError = 'Enter a whole number of tokens.'; render(); return; }
      await inTurn(async () => {
        const settings = await readProviders(db), key = windowKey(chosen.connection.id, chosen.model);
        const { [key]: _, ...others } = settings.windows ?? {};
        const next = { ...settings, windows: value === null ? others : { ...others, [key]: value } };
        await saveProviders(db, next);
        windows = next.windows; windowError = null;
        render();
      });
    },
    async answerCard(cardId, pick) {
      const card = openCardIn(conversation?.turns ?? [], cardId), home = deps.runtime();
      if (!card || !home || !state.cards[cardId]?.canSubmit) return;
      const { signal } = importing = new AbortController();
      await submitCard(card, pick, {
        home, signal, addStock: deps.addStock!, links: () => db.projectAssets(projectId), locked: step => ending = exclusive(step),
        show: status => { cardStatus = status; render(); },
        start: (text, answer, begun) => deps.runtime() === home && start(text, undefined, [], { answer, begun }) ? ending : null,
      });
    },
  };
  return controller;
}

/** The presets hook (slice 3 plan v2 §7.6): sends `text` through the mounted panel's controller, and a refused text goes to its
 *  composer; with no panel mounted the text is held for the next mount(). true when a turn started or the text was queued. */
export function sendToChat(text: string): boolean {
  if (!mounted) { held = text; return false; }
  return mounted.take(text);
}
/** Drops the text sendToChat holds for the next mount() (§7.6); closeChat calls it. */
export function clearHeld() { held = null; }
