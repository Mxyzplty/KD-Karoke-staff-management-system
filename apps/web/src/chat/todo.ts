// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: agentTodo (contracts §4a; plan §3.1). create replaces the list, start / complete set one task's status, clear
// empties it. A bad index is INVALID_TOOL_INPUT with the list unchanged (lane A ruling Q-todo). The state carries between turns through the conversation store (lane A Q1, slice 2a).
import type { ToolResult } from '../agent/protocol';

export type TodoStatus = 'pending' | 'in_progress' | 'completed';
export interface TodoTask { id: string; title: string; description: string; activeLabel: string; status: TodoStatus }
export interface TodoState { tasks: TodoTask[] }
export type TodoInput =
  | { action: 'create'; tasks: { title: string; description?: string; activeLabel?: string }[] }
  | { action: 'start' | 'complete'; index: number }
  | { action: 'clear' };
export function applyTodo(state: TodoState, input: TodoInput): { state: TodoState; result: ToolResult } {
  let tasks: TodoTask[];
  if (input.action === 'create') tasks = input.tasks.map((t, i): TodoTask => ({ id: `task-${i + 1}`, title: t.title, description: t.description ?? '', activeLabel: t.activeLabel ?? t.title, status: 'pending' }));
  else if (input.action === 'clear') tasks = [];
  else {
    const index = input.index, status: TodoStatus = input.action === 'start' ? 'in_progress' : 'completed';
    if (!Number.isInteger(index) || index < 0 || index >= state.tasks.length)
      return { state, result: { success: false, code: 'INVALID_TOOL_INPUT', error: `Invalid input for agentTodo: index ${index} is not a task position (the list has ${state.tasks.length} tasks)` } };
    tasks = state.tasks.map((t, i) => i === index ? { ...t, status } : t);
  }
  return { state: { tasks }, result: { success: true, tasks, done: tasks.filter(t => t.status === 'completed').length, total: tasks.length } };
}
