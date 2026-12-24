// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2a: the conversation store (plan §2-§4). One conversation row per chat in `settings`, rewritten after every step,
// and one pre-turn snapshot row per turn, written once. A turn with no stop loads as interrupted (row 26); open calls are
// closed when the next turn's context is read (Q6).
import { STATE_UNKNOWN } from '../agent/ledger';
import type { ToolResult } from '../agent/protocol';
import type { ProjectStore } from '../store/database';
import type { Snapshot } from '../timeline/bus';
import type { ChatRow, TurnResult, TurnState, TurnStop } from './loop';
import type { ChatMessage } from './provider';
import type { TodoState } from './todo';

export interface NotSent { id: string; text: string; at: number }
export interface StoredTurn { id: string; at: number; user: string; messages: ChatMessage[]; rows: ChatRow[]; todo: TodoState; usage?: { input: number; output: number }; stop?: TurnStop }
export interface Conversation { id: string; projectId: string; createdAt: number; updatedAt: number; notSent: NotSent[]; turns: StoredTurn[] }
export interface ConversationRow { id: string; conversation: Conversation }
export interface BeforeRow { id: string; before: Snapshot }
export interface ConversationSummary { id: string; title: string; count: number; updatedAt: number }
export type ChatDb = Pick<ProjectStore, 'row' | 'rowsIn' | 'putRow' | 'deleteRow'>;

export const conversationKey = (projectId: string, conversationId: string) => `chat:${projectId}:${conversationId}`;
export const beforeKey = (projectId: string, conversationId: string, turnId: string) => `chatbefore:${projectId}:${conversationId}:${turnId}`;
export const INTERRUPTED = 'Response interrupted';
export const NOT_RUN: ToolResult = { success: false, error: 'Not run: the turn ended first.' };

export interface ChatStore {
  create(projectId: string): Conversation;
  list(projectId: string): Promise<ConversationSummary[]>;
  load(projectId: string, conversationId: string): Promise<Conversation | undefined>;
  before(projectId: string, conversationId: string, turnId: string): Promise<Snapshot | undefined>;
  beginTurn(conversation: Conversation, user: string, before: Snapshot, notSentId?: string): Promise<StoredTurn>;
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
    turn.messages = [{ role: 'user', text: turn.user }, ...state.messages];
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
    beginTurn(conversation, user, before, notSentId) {
      return serial(conversation, async () => {
        const turn: StoredTurn = { id: id(), at: now(), user, messages: [{ role: 'user', text: user }], rows: [], todo: conversation.turns.at(-1)?.todo ?? { tasks: [] } };
        // Plan §2's write order: the before row, then the conversation row.
        await db.putRow<BeforeRow>('settings', { id: beforeKey(conversation.projectId, conversation.id, turn.id), before });
        // Resend removes its entry in the same write as the new turn (plan §3). Memory changes only once that write lands
        // (C review finding 1, lane A Q7 (b)), so a failed write leaves the conversation as it was.
        const next: Conversation = {
          ...conversation, turns: [...conversation.turns, turn], updatedAt: now(),
          notSent: notSentId === undefined ? conversation.notSent : conversation.notSent.filter(n => n.id !== notSentId),
        };
        await write(next);
        conversation.turns.push(turn);
        conversation.notSent = next.notSent;
        conversation.updatedAt = next.updatedAt;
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
        const next: Conversation = { ...conversation, turns: conversation.turns.slice(0, index), notSent: conversation.notSent.filter(n => n.at < at), updatedAt: now() };
        await write(next);
        conversation.turns = next.turns;
        conversation.notSent = next.notSent;
        conversation.updatedAt = next.updatedAt;
      });
    },
    remove: (projectId, conversationId) => serial({ projectId, id: conversationId }, async () => {
      // Every before row in the range, an orphan one included (plan §2; lane A 03:58, Q2 (a)). On the chain (Q-A4 (b)), so a pending call's write lands before it.
      const prefix = `chatbefore:${projectId}:${conversationId}:`;
      for (const row of await db.rowsIn<BeforeRow>('settings', prefix, `${prefix}\uFFFF`)) await db.deleteRow('settings', row.id);
      await db.deleteRow('settings', conversationKey(projectId, conversationId));
    }),
  };
}

/** The next turn's context: every turn's messages in order, in a new array; not-sent texts are never in it. An open call (an
 *  assistant call with no tool result after it) is closed right after that assistant message's tool results (Q6):
 *  STATE_UNKNOWN after an interrupt, an error or no stop; NOT_RUN after a stop or the cap. Stored turns are not changed. */
export function contextOf(conversation: Conversation): ChatMessage[] {
  const context: ChatMessage[] = [];
  for (const turn of conversation.turns) {
    const close = turn.stop === 'stopped' || turn.stop === 'cap' ? NOT_RUN : STATE_UNKNOWN, { messages } = turn;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      context.push(message);
      if (message.role !== 'assistant') continue;
      const answered = new Set<string>();
      for (let next = messages[i + 1]; next?.role === 'tool'; next = messages[i + 1]) { context.push(next); answered.add(next.id); i++; }
      for (const call of message.calls) if (!answered.has(call.id)) context.push({ role: 'tool', id: call.id, result: close });
    }
  }
  return context;
}
