// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1 stub: the chat's model-stream types (plan §3.1). Types only, no logic.
import type { ToolResult } from '../agent/protocol';
import type { ChatAttachment } from './attachments';

export interface ChatTool { name: string; description: string; inputSchema: unknown }
export type ChatMessage =
  | { role: 'user'; text: string; attachments?: ChatAttachment[] }
  | { role: 'assistant'; text: string; calls: { id: string; name: string; input: unknown; signature?: string }[] }
  | { role: 'tool'; id: string; result: ToolResult };
/** What this turn's earlier requests sent and got beyond `messages`, by message index (chat/snapshot.ts): the state text behind a message, and the whole content of the model's reply. The request's only, as `editorState`: never stored. */
export interface Kept { state?: string; content?: unknown[] }
export type SentMessage = ChatMessage & Kept;
/** `editorState` (chat/snapshot.ts), the text behind the last message, is the request's only: never in `messages`, never stored. */
export interface ChatRequest { messages: ChatMessage[]; tools: ChatTool[]; editorState?: string; kept?: Record<number, Kept> }
/** The tokens of one model request. `input`: from Anthropic the part that is not cached; from OpenAI and Gemini the count as the server sends it, and no cache count is read there. A missing cache count means 0. */
export interface TokenUsage { input: number; output: number; cacheRead?: number; cacheWrite?: number }
export type ChatEvent =
  | { type: 'text'; text: string }
  | { type: 'toolStart'; id: string; name: string }
  | { type: 'toolInput'; id: string; delta: string }
  | { type: 'toolEnd'; id: string; input: unknown; signature?: string }
  | ({ type: 'usage' } & TokenUsage)
  // `content`: the reply's whole content, only when it holds reasoning. For the turn's next requests (`Kept`); the loop never gets it.
  | { type: 'stop'; reason: 'end' | 'tool_calls'; content?: unknown[] };
export interface ChatProvider { stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> }
