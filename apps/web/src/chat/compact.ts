// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 3b: the fit check and compaction, at a turn's start and only with a known window (ticket rows 30, 41; plan v2 §6).
// 80 % is row 41's number. What is summarised, the prompt and every text here are Cutframe design choices.
import { inputOf } from '../settings/meter';
import { unfinished } from '../settings/protocols';
import { isText } from './attachments';
import type { ChatAttachment } from './attachments';
import { withoutPictures } from './images';
import { CHAT_MAX_TOKENS } from './outgoing';
import type { ChatMessage } from './provider';
import { contextOf } from './store';
import type { ChatStore, Conversation } from './store';
import { CHAT_TOOLS } from './tools';

const LIMIT = 0.8;
/** A Cutframe design number, not a measured value: characters per token. */
const CHARS_PER_TOKEN = 4;
/** A Cutframe design number: the characters of each tool result that the summary's transcript keeps. */
const RESULT_CUT = 2000;

export const SUMMARY_PROMPT = 'You summarise the earlier part of a chat between a user and a video editing assistant, so that the assistant can go on without it. '
  + 'Keep what the user asked for, the decisions made, the edits applied and anything still open, with the names and ids they refer to. '
  + 'Write short plain text in the language of the chat. Reply with the summary only.';

const tokens = (chars: number) => Math.ceil(chars / CHARS_PER_TOKEN);
/** A text file goes out as text, so its size counts as characters. The bytes of a picture or a PDF say nothing about its tokens. */
const fileChars = (files: ChatAttachment[] = []) => files.reduce((n, a) => n + (isText(a.type) ? a.size : 0), 0);
/** Text only: texts, text files, call inputs and results. */
const contextChars = (messages: ChatMessage[]) => messages.reduce((n, m) => n + (m.role === 'tool' ? JSON.stringify(m.result).length
  : m.text.length + (m.role === 'assistant' ? m.calls.reduce((sum, c) => sum + (JSON.stringify(c.input) ?? '').length, 0) : fileChars(m.attachments))), 0);

/** Row 30: the error for a message that can't fit even with every earlier turn summarised, else null. */
export function tooLong(text: string, files: ChatAttachment[], window: number, model: string): string | null {
  const count = tokens(text.length + fileChars(files));
  if (count < LIMIT * window) return null;
  return `This message is too long for ${model}'s context window (about ${count.toLocaleString('en-US')} tokens; the window is ${window.toLocaleString('en-US')}). Shorten it or choose a model with a larger window.`;
}

/** The messages as plain text: one line per message and per call. */
export function transcriptOf(messages: ChatMessage[]): string {
  const names = new Map<string, string>(), lines: string[] = [];
  for (const m of messages) {
    if (m.role === 'user') lines.push(`User: ${m.text}${m.attachments?.length ? ` [attached: ${m.attachments.map(a => a.name).join(', ')}]` : ''}`);
    else if (m.role === 'tool') lines.push(`Result ${names.get(m.id) ?? ''} ${JSON.stringify(m.result).slice(0, RESULT_CUT)}`);
    else {
      if (m.text) lines.push(`Assistant: ${m.text}`);
      for (const c of m.calls) { names.set(c.id, c.name); lines.push(`Called ${c.name} ${JSON.stringify(c.input)}`); }
    }
  }
  return lines.join('\n');
}

export interface CompactOptions {
  store: ChatStore; conversation: Conversation; text: string; files: ChatAttachment[];
  window: number; model: string; signal: AbortSignal;
  /** The editor state that every request carries; it must not reject. */
  state: () => Promise<string>;
  call: (turn: { system: string; user: string; maxTokens: number }) => Promise<{ text: string; cut?: boolean; output?: number }>;
}
/** Row 41: when the turn that `text` starts would pass the limit, every stored turn but the newest is summarised and the marker
 *  stored. It never rejects: a failure is returned as the turn's line, and the turn goes on with the full context (Q11 (a)).
 *  After a Stop nothing is stored and there is no line. */
export async function compact({ store, conversation, text, files, window, model, signal, state, call }: CompactOptions): Promise<string | undefined> {
  const { turns, compacted } = conversation, earlier = turns.slice(0, -1), last = earlier.at(-1);
  if (!last || last.id === compacted?.throughTurnId) return undefined;
  // A usage from before the marker's turn measured a context that is no longer sent. One with no output is from a reply that ended
  // before its output was counted: its text is not in it.
  const i = turns.map(t => (t.usage?.output ?? 0) > 0).lastIndexOf(true), through = turns.findIndex(t => t.id === compacted?.throughTurnId);
  let at = compacted ? turns.findIndex(t => t.id === compacted.atTurnId) : 0;
  // The marker's turn was refused, so it isn't in the list: after the last summarised turn comes the kept one, then the first after the
  // marker. If the marker's turn never began, the turn there can be older than the marker (one whose Retry failed to start). The check is
  // then too high and one summary comes early: the safe side.
  if (at < 0 && through >= 0) at = through + 2;
  /** The tokens of turn `t`'s messages from number `from` on, and of all later turns. */
  const after = (t: number, from: number) => tokens(contextChars([...turns[t].messages.slice(from), ...turns.slice(t + 1).flatMap(x => x.messages)].map(withoutPictures)));
  let base: number;
  if (at >= 0 && i >= at) {
    // What came after that request counts too: its calls' results, and later turns that ended without such a usage.
    const { messages, usage, stop } = turns[i], roles = messages.map(m => m.role), end = messages.at(-1);
    // In a turn that ended early, a last reply without calls is unfinished and in no usage, so the count starts after the reply before
    // it. When its counts did come, this counts a little too much: the safe side. With no reply before it, the usage is its own.
    const before = stop !== 'done' && end?.role === 'assistant' && !end.calls.length ? roles.lastIndexOf('assistant', -2) : -1;
    base = inputOf(usage!) + usage!.output + after(i, (before < 0 ? roles.lastIndexOf('assistant') : before) + 1);
  } else {
    // A usage holds the tool list and the editor state already; the estimate has to add them.
    base = tokens(contextChars(contextOf(conversation)) + JSON.stringify(CHAT_TOOLS).length + (await state()).length);
  }
  // A newer usage with no output gives a floor: its input, which holds the pictures and PDFs that the texts don't show, and what came
  // after that request: its unfinished reply, if any, and all later turns.
  const j = turns.map(t => !!t.usage).lastIndexOf(true);
  if (at >= 0 && j >= at && j > i) {
    const { messages, usage } = turns[j];
    base = Math.max(base, inputOf(usage!) + after(j, messages.length - (messages.at(-1)?.role === 'assistant' ? 1 : 0)));
  }
  if (base + tokens(text.length + fileChars(files)) <= LIMIT * window) return undefined;
  try {
    const user = transcriptOf(contextOf({ ...conversation, turns: earlier }));
    if (tokens(SUMMARY_PROMPT.length + user.length) >= window) throw new Error(`they are too long for ${model}'s context window.`);
    const answer = await call({ system: SUMMARY_PROMPT, user, maxTokens: CHAT_MAX_TOKENS }), summary = answer.text.trim();
    if (signal.aborted) return undefined;
    if (unfinished(answer, CHAT_MAX_TOKENS)) throw new Error('the model didn\'t finish its answer.');
    if (!summary) throw new Error('the model returned no text.');
    // beginTurn gives this id to the turn that starts now.
    await store.summarise(conversation, { text: summary, throughTurnId: last.id, atTurnId: crypto.randomUUID(), ...(compacted ? { previous: compacted } : {}) });
    return undefined;
  } catch (e) {
    return signal.aborted ? undefined : `Couldn't summarise earlier messages: ${e instanceof Error ? e.message : String(e)}`;
  }
}
