// SPDX-License-Identifier: AGPL-3.0-only
// T20 what goes out in a chat request, for all three protocols (lane A, 23 Dec 17:10).
import type { SentMessage } from './provider';

/** Anthropic's required output cap in the chat. It covers thinking and text together, so T21's 4096 is too small here. */
export const CHAT_MAX_TOKENS = 32_000;
export const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** The messages as sent; the given ones are not changed. A text of blanks only counts as no text. Left out: an assistant message with
 *  no text and no calls, and a user message with no text and no file. An assistant message with calls and a blank text goes out with an
 *  empty text. A call whose input is no object (cut or malformed arguments) goes out with an empty one: its refusal is already the
 *  tool result (loop.ts). */
export const sendable = (messages: SentMessage[]): SentMessage[] => messages
  .filter(m => m.role === 'tool' || m.text.trim() || (m.role === 'assistant' ? m.calls.length : m.attachments?.length))
  .map(m => m.role === 'assistant' ? { ...m, text: m.text.trim() ? m.text : '', calls: m.calls.map(c => isRecord(c.input) ? c : { ...c, input: {} }) } : m);
