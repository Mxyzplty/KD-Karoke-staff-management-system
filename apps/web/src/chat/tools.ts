// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: the tool list the model sees and the input check (plan §3.1; ticket row 27; lane A ruling Q-ajv). The helper's
// served tools and schemas as they are (workspace with a longer description), the chat's own tools (local-tools.ts), and agentTodo
// (contracts §4a) and interact (§4b), which the loop answers itself.
// Plain data only: a request is structured-cloned.
import { TOOLS, validate } from '../../../helper/src/schemas';
import type { ToolResult } from '../agent/protocol';
import { INTERACT } from './interact';
import { checkLocal, LOCAL_TOOLS, RECALL } from './local-tools';
import type { ChatTool } from './provider';

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = { type: 'string' };
const AGENT_TODO: ChatTool = {
  name: 'agentTodo',
  description: 'Your own to-do list for a request with several steps: create replaces the list, start and complete mark one task by its 0-based index, clear empties it. Answered by the chat, not the editor.',
  inputSchema: { type: 'object', properties: {
    action: { enum: ['create', 'start', 'complete', 'clear'] },
    tasks: { type: 'array', description: 'With create: the ordered task list', items: { type: 'object', properties: { title: str, description: str,
      activeLabel: { type: 'string', description: 'Present-progressive line shown while the task runs; default: the title' } }, required: ['title'], additionalProperties: false } },
    index: { type: 'number', description: 'With start / complete: the task position, 0-based' },
  }, required: ['action'], additionalProperties: false },
};

export const CHAT_TOOLS: ChatTool[] = [...TOOLS.map(t => t.name === 'workspace' ? { ...t, description: `${t.description} ${RECALL}` } : t), ...LOCAL_TOOLS, AGENT_TODO, INTERACT];
/** The helper's schema check, or the chat's for its own tools; null when the input passes. An unknown tool passes (the
 *  Executor refuses it); a non-object input is refused in validate's shape for every tool. */
export function checkInput(tool: string, input: unknown): ToolResult | null {
  if (!isRecord(input)) return { success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for ${tool}`, message: '$: must be object', details: { errors: [{ path: '$', code: 'TYPE', message: 'must be object' }] } };
  const local = checkLocal(tool, input), refusal = local ?? validate(tool, input);
  return refusal ? { ...refusal, success: false } : null;
}
