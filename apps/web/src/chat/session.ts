// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2a: runs one stored turn (plan §4). beginTurn stores the pre-turn snapshot and the user message, runTurn writes
// after every step, endTurn stores the end and any message still waiting as not-sent. A failed beginTurn or endTurn write
// rejects sendTurn (lane A 03:58, Q4 (a)); only the loop's step writes end the turn `error`.
import type { ProjectDocument } from '../store/model';
import { snapshot } from '../timeline/bus';
import { runTurn } from './loop';
import type { TurnOptions, TurnResult } from './loop';
import type { ChatMessage } from './provider';
import { contextOf } from './store';
import type { ChatStore, Conversation } from './store';

export interface SendOptions extends Omit<TurnOptions, 'conversationId' | 'turnId' | 'messages' | 'todo' | 'onStep'> {
  store: ChatStore; conversation: Conversation; text: string; doc: () => ProjectDocument; notSentId?: string;
}
export async function sendTurn(options: SendOptions): Promise<TurnResult> {
  const { store, conversation, text, doc, notSentId, ...turnOptions } = options;
  // The context is read before beginTurn adds the new turn.
  const messages: ChatMessage[] = [...contextOf(conversation), { role: 'user', text }];
  const turn = await store.beginTurn(conversation, text, snapshot(doc()), notSentId);
  const result = await runTurn({
    ...turnOptions, conversationId: conversation.id, turnId: turn.id, messages, todo: turn.todo,
    onStep: state => store.saveStep(conversation, turn, state),
  });
  await store.endTurn(conversation, turn, result, options.queue?.take() ?? []);
  return result;
}
