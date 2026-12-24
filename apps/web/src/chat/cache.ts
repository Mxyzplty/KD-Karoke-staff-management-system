// SPDX-License-Identifier: AGPL-3.0-only
// T20 the cache marks of a request to api.anthropic.com. A mark stores the request up to and including its block, in the order tools,
// system, messages (https://platform.claude.com/docs/en/build-with-claude/prompt-caching). At most 4; an empty text can't have one.
type Block = { type: string; text?: string };
type Message = { role: string; content: Block[] };
const MARK = { cache_control: { type: 'ephemeral' } };

/** The system text as one marked block: it covers the tools too. */
export const cachedSystem = (text: string): unknown[] => [{ type: 'text', text, ...MARK }];
/** The message with a mark on its last block that is no blank text; with no such block, the same message. */
function marked(message: Message): Message {
  const at = message.content.map(b => b.type !== 'text' || !!b.text?.trim()).lastIndexOf(true);
  return at < 0 ? message : { ...message, content: message.content.map((b, i) => i === at ? { ...b, ...MARK } : b) };
}
/** Marks the built messages, before `addState`: the state changes with every request, so it stays behind the last mark. One mark on
 *  the last message, and one on the message in front of the last assistant message. That is where the first mark was in the request
 *  before, but not after a turn that ended with no assistant message: the next user text joins the same message, and the old place
 *  gets no mark. The given messages are not changed. */
export function markCache(messages: unknown[]): unknown[] {
  const list = messages as Message[], before = list.map(m => m.role).lastIndexOf('assistant') - 1;
  return list.map((m, i) => i === before || i === list.length - 1 ? marked(m) : m);
}
