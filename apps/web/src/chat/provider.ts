// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1 stub: the chat's model-stream types (plan §3.1). Types only, no logic.
import type { ToolResult } from '../agent/protocol';

export interface ChatTool { name: string; description: string; inputSchema: unknown }
export type ChatMessage =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: { id: string; name: string; input: unknown; signature?: string }[] }
  | { role: 'tool'; id: string; result: ToolResult };
export interface ChatRequest { messages: ChatMessage[]; tools: ChatTool[] }
export type ChatEvent =
  | { type: 'text'; text: string }
  | { type: 'toolStart'; id: string; name: string }
  | { type: 'toolInput'; id: string; delta: string }
  | { type: 'toolEnd'; id: string; input: unknown; signature?: string }
  | { type: 'usage'; input: number; output: number }
  | { type: 'stop'; reason: 'end' | 'tool_calls' };
export interface ChatProvider { stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> }
