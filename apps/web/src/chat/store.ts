// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2a: the conversation store (plan §2-§4). One conversation row per chat in `settings`, rewritten after every step,
// and one pre-turn snapshot row per turn, written once. A turn with no stop loads as interrupted (row 26); open calls are
// closed when the next turn's context is read (Q6).
import { STATE_UNKNOWN } from '../agent/ledger';
import type { ToolResult } from '../agent/protocol';
import type { ProjectStore } from '../store/database';
import type { Snapshot } from '../timeline/bus';
import { fileKey, withoutBytes } from './attachments';
import type { ChatAttachment, FileRow } from './attachments';
import { withMessage } from './errors';
import { withoutPictures } from './images';
import { userText } from './interact';
import type { CardAnswer } from './interact';
import type { ChatRow, TurnResult, TurnState, TurnStop } from './loop';
import type { ChatMessage, TokenUsage } from './provider';
import type { TodoState } from './todo';

export interface NotSent { id: string; text: string; at: number }
export interface StoredTurn { id: string; at: number; user: string; messages: ChatMessage[]; rows: ChatRow[]; todo: TodoState; usage?: TokenUsage; stop?: TurnStop; attachments?: ChatAttachment[]; /** The card answer that started this turn (rows 38, 39). */ answer?: CardAnswer; /** Slice 3b: the line of a summary that failed before this turn; not in `rows`, which every step replaces. */ notice?: string }
/** Slice 3b (plan v2 §6.4): the summary of every turn up to `throughTurnId`, made at the start of the turn `atTurnId`. `previous` is
 *  the marker it replaced: a Revert of `atTurnId` goes back to it. */
export interface Compacted { text: string; throughTurnId: string; atTurnId: string; previous?: Compacted }
export interface Conversation { id: string; projectId: string; createdAt: number; updatedAt: number; notSent: NotSent[]; turns: StoredTurn[]; compacted?: Compacted }
export interface ConversationRow { id: string; conversation: Conversation }
export interface BeforeRow { id: string; before: Snapshot }
export interface ConversationSummary { id: string; title: string; count: number; updatedAt: number }
export type ChatDb = Pick<ProjectStore, 'row' | 'rowsIn' | 'putRow' | 'deleteRow'>;

export const conversationKey = (projectId: string, conversationId: string) => `chat:${projectId}:${conversationId}`;
export const beforeKey = (projectId: string, conversationId: string, turnId: string) => `chatbefore:${projectId}:${conversationId}:${turnId}`;
export const INTERRUPTED = 'Response interrupted';
export const NOT_RUN: ToolResult = withMessage({ success: false, code: 'NOT_RUN', error: 'Not run: the turn ended first.' });

export interface ChatStore {
  create(projectId: string): Conversation;
  list(projectId: string): Promise<ConversationSummary[]>;
  load(projectId: string, conversationId: string): Promise<Conversation | undefined>;
  before(projectId: string, conversationId: string, turnId: string): Promise<Snapshot | undefined>;
  summarise(conversation: Conversation, compacted: Compacted): Promise<void>;
  beginTurn(conversation: Conversation, user: string, before: Snapshot, notSentId?: string, attachments?: ChatAttachment[], answer?: CardAnswer, replaces?: string, notice?: string): Promise<StoredTurn>;
  file(projectId: string, conversationId: string, attachmentId: string): Promise<ChatAttachment | undefined>;
  saveStep(conversation: Conversation, turn: StoredTurn, state: TurnState): Promise<void>;
  endTurn(conversation: Conversation, turn: StoredTurn, result: TurnResult, leftover: string[]): Promise<void>;
  removeNotSent(conversation: Conversation, notSentId: string): Promise<void>;
  truncate(conversation: Conversation, turnId: string): Promise<void>;
  remove(projectId: string, conversationId: string): Promise<void>;
}

export function createChatStore(db: ChatDb, options?: { now?: () => number; id?: () => string }): ChatStore {
  const now = options?.now ?? Date.now, id = options?.id ?? (() => crypto.randomUUID());
  const write = (conversation: Conversation) =>
    db.putRow<ConversationRow>('settings', { id: conversationKey(conversation.projectId, conversation.id), conversation });
  // The turn holds its user message, then this turn's messages from the loop.
  const apply = (turn: StoredTurn, state: TurnState) => {
    turn.messages = [{ role: 'user', text: userText(turn.user, turn.answer), ...(turn.attachments ? { attachments: turn.attachments } : {}) }, ...state.messages];
    turn.rows = state.rows;
    turn.todo = state.todo;
    if (state.usage) turn.usage = state.usage;
  };
  // One store call at a time per conversation (plan §3.5; decider 17:38, D115): a call made while another on the same
  // conversation is pending starts when that one settles, and an idle chain runs the call at once. The tail never rejects,
  // so a failed call rejects only its own caller (test 17). It leaves the map in its own first handler (lane A 18:52).
  const tails = new Map<string, Promise<void>>();
  const serial = <T>(conversation: Pick<Conversation, 'projectId' | 'id'>, op: () => Promise<T>): Promise<T> => {
    const key = conversationKey(conversation.projectId, conversation.id), prev = tails.get(key);
    const run = prev ? prev.then(op) : op();
    const tail: Promise<void> = run.then(done, done);
    tails.set(key, tail);
    function done() { if (tails.get(key) === tail) tails.delete(key); }
    return run;
  };
  return {
    // In memory only: stored at its first turn (Q8).
    create: projectId => { const at = now(); return { id: id(), projectId, createdAt: at, updatedAt: at, notSent: [], turns: [] }; },
    list: async projectId => (await db.rowsIn<ConversationRow>('settings', `chat:${projectId}:`, `chat:${projectId}:\uFFFF`))
      .map(({ conversation: c }): ConversationSummary => ({
        id: c.id, title: c.turns[0]?.user ?? '', updatedAt: c.updatedAt,
        // Q7: user and assistant messages; tool results are not counted.
        count: c.turns.reduce((n, t) => n + t.messages.filter(m => m.role !== 'tool').length, 0),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt),
    load: (projectId, conversationId) => serial({ projectId, id: conversationId }, async () => {
      const conversation = (await db.row<ConversationRow>('settings', conversationKey(projectId, conversationId)))?.conversation;
      const last = conversation?.turns.at(-1);
      // Row 26: a repair on read, not user activity, so updatedAt stays (lane A 03:58, Q1 (a)). On the chain (Q-A4 (b)), so it never reads beside a pending call's write.
      if (conversation && last && !last.stop) {
        last.stop = 'interrupted';
        last.rows.push({ kind: 'event', text: INTERRUPTED });
        await write(conversation);
      }
      return conversation;
    }),
    before: async (projectId, conversationId, turnId) => (await db.row<BeforeRow>('settings', beforeKey(projectId, conversationId, turnId)))?.before,
    file: async (projectId, conversationId, attachmentId) => (await db.row<FileRow>('settings', fileKey(projectId, conversationId, attachmentId)))?.file,
    // Before the turn's beginTurn, which sends the compacted context. Memory changes only once the write lands, as in beginTurn.
    summarise(conversation, compacted) {
      return serial(conversation, async () => {
        await write({ ...conversation, compacted });
        conversation.compacted = compacted;
      });
    },
    beginTurn(conversation, user, before, notSentId, attachments, answer, replaces, notice) {
      return serial(conversation, async () => {
        // A Retry (row 22) swaps the old turn for the new one in the conversation's one write; not-sent messages stay.
        const kept = conversation.turns.filter(t => t.id !== replaces);
        // A marker made for a turn that has not begun yet already holds that turn's id.
        const made = conversation.compacted?.atTurnId, turnId = made !== undefined && !conversation.turns.some(t => t.id === made) ? made : id();
        const turn: StoredTurn = { id: turnId, at: now(), user, messages: [{ role: 'user', text: userText(user, answer) }], rows: [], todo: kept.at(-1)?.todo ?? { tasks: [] }, ...(answer ? { answer } : {}), ...(notice === undefined ? {} : { notice }) };
        if (attachments?.length) { turn.attachments = attachments.map(withoutBytes); turn.messages = [{ role: 'user', text: userText(user, answer), attachments: turn.attachments }]; }
        // A Retry's files come without bytes: their rows are there already, and the new turn takes them over by their ids.
        const files = (attachments ?? []).filter(file => file.data !== undefined).map((file): FileRow => ({ id: fileKey(conversation.projectId, conversation.id, file.id), file }));
        // A turn that isn't stored leaves no files behind.
        const undo = async (e: unknown): Promise<never> => { for (const { id } of files) await db.deleteRow('settings', id).catch(() => {}); throw e; };
        for (const file of files) await db.putRow<FileRow>('settings', file).catch(undo);
        // Plan §2's write order: the before row, then the conversation row.
        await db.putRow<BeforeRow>('settings', { id: beforeKey(conversation.projectId, conversation.id, turn.id), before }).catch(undo);
        // Resend removes its entry in the same write as the new turn (plan §3). Memory changes only once that write lands
        // (C review finding 1, lane A Q7 (b)), so a failed write leaves the conversation as it was.
        const next: Conversation = {
          ...conversation, turns: [...kept, turn], updatedAt: now(),
          notSent: notSentId === undefined ? conversation.notSent : conversation.notSent.filter(n => n.id !== notSentId),
          // The marker of a replaced turn goes to the new one: its summary covers the turns before both.
          ...(made !== undefined && made === replaces ? { compacted: { ...conversation.compacted!, atTurnId: turnId } } : {}),
        };
        await write(next).catch(undo);
        conversation.turns = next.turns;
        conversation.notSent = next.notSent;
        conversation.updatedAt = next.updatedAt;
        if (next.compacted) conversation.compacted = next.compacted;
        return turn;
      });
    },
    saveStep(conversation, turn, state) {
      return serial(conversation, async () => {
        apply(turn, state);
        conversation.updatedAt = now();
        await write(conversation);
      });
    },
    endTurn(conversation, turn, result, leftover) {
      return serial(conversation, async () => {
        apply(turn, result);
        turn.stop = result.stop;
        // Row 16, Q5: a message still waiting at the turn's end is not-sent.
        for (const text of leftover) conversation.notSent.push({ id: id(), text, at: now() });
        conversation.updatedAt = now();
        await write(conversation);
      });
    },
    removeNotSent(conversation, notSentId) {
      return serial(conversation, async () => {
        conversation.notSent = conversation.notSent.filter(n => n.id !== notSentId);
        conversation.updatedAt = now();
        await write(conversation);
      });
    },
    // T20 2b Revert (plan §4.2 step 3): the turn and every later one go, with the not-sent entries made at or after it
    // (lane A Q3 (a)). Memory changes only once the write lands, as in beginTurn. An unknown turn id changes nothing.
    truncate(conversation, turnId) {
      return serial(conversation, async () => {
        const index = conversation.turns.findIndex(t => t.id === turnId);
        if (index < 0) return;
        const { at } = conversation.turns[index];
        const files = conversation.turns.slice(index).flatMap(t => t.attachments ?? []);
        const next: Conversation = { ...conversation, turns: conversation.turns.slice(0, index), notSent: conversation.notSent.filter(n => n.at < at), updatedAt: now() };
        // Without the turn it was made for, a marker could cover removed turns, and the kept turns' usage was measured with the one before it.
        while (next.compacted && !next.turns.some(t => t.id === next.compacted!.atTurnId)) next.compacted = next.compacted.previous;
        if (!next.compacted) delete next.compacted;
        await write(next);
        if (next.compacted) conversation.compacted = next.compacted; else delete conversation.compacted;
        conversation.turns = next.turns;
        conversation.notSent = next.notSent;
        conversation.updatedAt = next.updatedAt;
        // The turns are gone already: a file that can't be deleted now goes with the conversation (remove).
        for (const file of files) await db.deleteRow('settings', fileKey(conversation.projectId, conversation.id, file.id)).catch(() => {});
      });
    },
    remove: (projectId, conversationId) => serial({ projectId, id: conversationId }, async () => {
      // Every before row in the range, an orphan one included (plan §2; lane A 03:58, Q2 (a)). On the chain (Q-A4 (b)), so a pending call's write lands before it.
      const prefix = `chatbefore:${projectId}:${conversationId}:`;
      for (const row of await db.rowsIn<BeforeRow>('settings', prefix, `${prefix}\uFFFF`)) await db.deleteRow('settings', row.id);
      const files = fileKey(projectId, conversationId, '');
      for (const row of await db.rowsIn<FileRow>('settings', files, `${files}\uFFFF`)) await db.deleteRow('settings', row.id);
      await db.deleteRow('settings', conversationKey(projectId, conversationId));
    }),
  };
}

/** The model refused this turn (row 25): it is in no later request, so its size does not count either. */
export const isRefused = (turn: StoredTurn): boolean => { const last = turn.rows.at(-1); return last?.kind === 'error' && last.code === 'PROVIDER_REFUSED'; };

/** The next turn's context: every turn's messages in order, in a new array; not-sent texts are never in it. An open call (an
 *  assistant call with no tool result after it) is closed right after that assistant message's tool results (Q6):
 *  STATE_UNKNOWN after an interrupt, an error or no stop; NOT_RUN after a stop or the cap. A turn the model refused is left out
 *  (row 25), or the next requests are refused too. Stored turns are not changed. With a marker (slice 3b) the summary, with the
 *  names of their files, stands for the turns it covers; a marker on no known turn is ignored. */
export function contextOf(conversation: Conversation): ChatMessage[] {
  const { turns, compacted } = conversation, covered = turns.findIndex(t => t.id === compacted?.throughTurnId) + 1;
  const context: ChatMessage[] = [];
  for (const turn of turns.slice(covered)) {
    if (isRefused(turn)) continue;
    const close = turn.stop === 'stopped' || turn.stop === 'cap' ? NOT_RUN : withMessage(STATE_UNKNOWN), { messages } = turn;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      context.push(message);
      if (message.role !== 'assistant') continue;
      const answered = new Set<string>();
      for (let next = messages[i + 1]; next?.role === 'tool'; next = messages[i + 1]) { context.push(withoutPictures(next)); answered.add(next.id); i++; }
      for (const call of message.calls) if (!answered.has(call.id)) context.push({ role: 'tool', id: call.id, result: close });
    }
  }
  if (!compacted || !covered) return context;
  const names = turns.slice(0, covered).flatMap(t => t.attachments ?? []).map(a => a.name);
  const summary = `Summary of the earlier conversation:\n${compacted.text}${names.length ? `\nFiles attached earlier: ${names.join(', ')}` : ''}`;
  // At the start of the first kept user message: some chat templates refuse two user messages in a row.
  const [first, ...rest] = context;
  return first?.role === 'user' ? [{ ...first, text: `${summary}\n\n${first.text}` }, ...rest] : [{ role: 'user', text: summary }, ...context];
}
