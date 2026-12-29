// SPDX-License-Identifier: AGPL-3.0-only
// T20 the cache marks of a request to api.anthropic.com. A mark stores the request up to and including its block, in the order tools,
// system, messages (https://platform.claude.com/docs/en/build-with-claude/prompt-caching). At most 4; an empty text can't have one.
type Block = { type: string; text?: string };
type Message = { role: string; content: Block[] };
const MARK = { cache_control: { type: 'ephemeral' } };

/** The system text as one marked block: it covers the tools too. */
export const cachedSystem = (text: string): unknown[] => [{ type: 'text', text, ...MARK }];
/** The message with a mark on its last `count` blocks that are no blank text; with no such block, the same message. */
function marked(message: Message, count = 1): Message {
  const at = message.content.flatMap((b, i) => b.type !== 'text' || b.text?.trim() ? [i] : []).slice(-count);
  return { ...message, content: message.content.map((b, i) => at.includes(i) ? { ...b, ...MARK } : b) };
}
/** Marks the built messages, the state texts included (`stated`: the last block is one). Within a turn a request only adds to the one
 *  before, so a tool step has a mark on its last block, and one on the last block of the request before: that is the message in front
 *  of the last assistant message. The next turn has none of this turn's state texts and none of its reasoning, so it is the same only
 *  up to this turn's own text. That is why a turn's first request has a mark in front of its state too, and one on the start of the
 *  turn before: a user message without tool results. After a Stop during a tool step the next user text joins the message with the tool
 *  results, so that turn's start is not found: fewer cache reads, the same content. No mark on an assistant message. The given messages
 *  are not changed. */
export function markCache(messages: unknown[], stated = false): unknown[] {
  const list = messages as Message[], last = list.length - 1;
  const starts = list.flatMap((m, i) => m.role === 'user' && !m.content.some(b => b.type === 'tool_result') ? [i] : []);
  const first = starts.at(-1) === last, before = first ? starts.at(-2) : list.map(m => m.role).lastIndexOf('assistant') - 1;
  return list.map((m, i) => i === last ? marked(m, first && stated ? 2 : 1) : i === before ? marked(m) : m);
}
