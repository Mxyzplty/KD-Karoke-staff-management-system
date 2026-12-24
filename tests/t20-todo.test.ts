// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1, agentTodo (contracts §4a; plan §3.2). A bad `index` is INVALID_TOOL_INPUT (lane A's ruling Q-todo, as in §4b).
import { describe, expect, it } from 'vitest';
import { applyTodo, type TodoState } from '../apps/web/src/chat/todo';

const EMPTY: TodoState = { tasks: [] };
const THREE = [{ title: 'Trim the intro' }, { title: 'Add captions' }, { title: 'Export the cut' }];

describe('agentTodo (contracts §4a)', () => {
  it('create 3 tasks, start the first, complete it, then clear', () => {
    const created = applyTodo(EMPTY, { action: 'create', tasks: THREE });
    expect(created.result).toMatchObject({ success: true, done: 0, total: 3 });
    expect(created.state.tasks.map(t => t.activeLabel)).toEqual(['Trim the intro', 'Add captions', 'Export the cut']);
    const started = applyTodo(created.state, { action: 'start', index: 0 });
    expect(started.state.tasks[0].status).toBe('in_progress');
    const completed = applyTodo(started.state, { action: 'complete', index: 0 });
    expect(completed.result).toMatchObject({ success: true, done: 1, total: 3 });
    expect(completed.state.tasks[0].status).toBe('completed');
    expect(applyTodo(completed.state, { action: 'clear' }).state.tasks).toEqual([]);
  });

  it('a bad index is refused with INVALID_TOOL_INPUT and the list is unchanged', () => {
    const created = applyTodo(EMPTY, { action: 'create', tasks: THREE });
    const bad = applyTodo(created.state, { action: 'start', index: 7 });
    expect(bad.result).toMatchObject({ success: false, code: 'INVALID_TOOL_INPUT' });
    expect(bad.state).toEqual(created.state);
  });
});
