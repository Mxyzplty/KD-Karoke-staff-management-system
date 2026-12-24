// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2a: runs one stored turn (plan §4). beginTurn stores the pre-turn snapshot and the user message, runTurn writes
// after every step, endTurn stores the end and any message still waiting as not-sent. A failed beginTurn or endTurn write
// rejects sendTurn (lane A 03:58, Q4 (a)); only the loop's step writes end the turn `error`.
import type { ProjectDocument } from '../store/model';
import { snapshot } from '../timeline/bus';
import { withData } from './attachments';
import type { ChatAttachment } from './attachments';
import { withTimeLimit } from './errors';
import { userText } from './interact';
import type { CardAnswer } from './interact';
import { runTurn } from './loop';
import type { TurnOptions, TurnResult } from './loop';
import type { ChatMessage } from './provider';
import { contextOf } from './store';
import type { ChatStore, Conversation } from './store';

export interface SendOptions extends Omit<TurnOptions, 'conversationId' | 'turnId' | 'messages' | 'todo' | 'onStep'> {
  store: ChatStore; conversation: Conversation; text: string; doc: () => ProjectDocument; notSentId?: string; attachments?: ChatAttachment[]; answer?: CardAnswer;
  /** Retry (row 22): the id of the turn this one replaces. */
  replaces?: string;
  /** The time limit of one tool call (row 24); 55,000 ms by default. */
  toolTimeoutMs?: number;
}
export async function sendTurn(options: SendOptions): Promise<TurnResult> {
  const { store, conversation, text, doc, notSentId, attachments, answer, replaces, toolTimeoutMs, ...turnOptions } = options;
  // The context is read before beginTurn adds the new turn, and without the turn it replaces.
  const messages: ChatMessage[] = [
    ...contextOf({ ...conversation, turns: conversation.turns.filter(t => t.id !== replaces) }), { role: 'user', text: userText(text, answer), ...(attachments?.length ? { attachments } : {}) }];
  const turn = await store.beginTurn(conversation, text, snapshot(doc()), notSentId, attachments, answer, replaces);
  const result = await runTurn({
    ...turnOptions, executor: withTimeLimit(options.executor, { doc, limitMs: toolTimeoutMs }), conversationId: conversation.id, turnId: turn.id, todo: turn.todo,
    messages: await withData(messages, id => store.file(conversation.projectId, conversation.id, id)),
    onStep: state => store.saveStep(conversation, turn, state),
  });
  await store.endTurn(conversation, turn, result, options.queue?.take() ?? []);
  return result;
}
