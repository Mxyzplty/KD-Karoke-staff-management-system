// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 2b: the document Revert (plan §4; ticket rows 18-20, G2). It reads the turn's before row, truncates the
// conversation from that turn on, then takes the document back in one undoable step labelled 'Revert AI turn'. The truncate
// comes first: its write is the only step that can fail at an await, and then nothing has changed (plan §4.2).
import type { CommandBus } from '../timeline/bus';
import type { ChatStore, Conversation } from './store';

/** Label of the undoable Revert step (G2, notes l.106). */
export const REVERT_LABEL = 'Revert AI turn';

export async function revertTurn(options: { store: ChatStore; conversation: Conversation; turnId: string; bus: CommandBus }): Promise<void> {
  const { store, conversation, turnId, bus } = options;
  if (conversation.turns.findIndex(t => t.id === turnId) < 0) throw new Error('This turn is no longer in the conversation.');
  const before = await store.before(conversation.projectId, conversation.id, turnId);
  if (!before) throw new Error('The state before this turn is not stored, so it can\'t be reverted.');
  await store.truncate(conversation, turnId);
  bus.revertTo(REVERT_LABEL, 'user', before);
}
