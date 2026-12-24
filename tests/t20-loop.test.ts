// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1, turn loop (plan §3.2; ticket rows 1, 9, 10, 15, 17, 27, 32, 42). Each test runs a scripted model through runTurn over
// createEditor, with the chat's own Executor (agent/executor.ts). Each test's first assertion is one a do-nothing stub cannot meet.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Call } from '../apps/web/src/agent/executor';
import { LEDGER_KEY } from '../apps/web/src/agent/ledger';
import { createChatExecutor } from '../apps/web/src/chat/executor';
import { createQueue, runTurn, type ToolExecutor, type TurnQueue } from '../apps/web/src/chat/loop';
import type { ChatProvider } from '../apps/web/src/chat/provider';
import { CHAT_TOOLS } from '../apps/web/src/chat/tools';
import type { Connection } from '../apps/web/src/settings/providers';
import { createEditor } from '../apps/web/src/timeline/harness';
import { MockProvider } from '../parity/provider';
import { build, mkTrack, resetIds, useIds, video } from './t03-fixtures';
import { fromParity, memoryStorage, say, ScriptedProvider, stop, toolCall } from './t20-mock';

beforeEach(() => useIds());
afterEach(() => resetIds());

const LOCAL: Connection = { id: 'local', label: 'Local server', protocol: 'openai', baseUrl: 'http://localhost:1234/v1' };
const CHAT_MODEL: { connection: Connection; model: string } = { connection: LOCAL, model: 'scripted' };

const world = () => build({ tracks: [mkTrack('V1', 'video')], items: [video('v1', 'V1', 0, 4000)] });

/** One turn: the chat executor on a fresh editor, with every call the loop makes recorded. */
async function turn(provider: ChatProvider, options: { signal?: AbortSignal; queue?: TurnQueue; onCall?: (call: Call) => void } = {}) {
  const editor = createEditor(world());
  const storage = memoryStorage();
  const chat = createChatExecutor({ current: () => editor.runtime, storage, ui: () => ({ selection: [], playheadMs: 0 }) });
  const calls: Call[] = [];
  const executor: ToolExecutor = {
    execute(call) { calls.push(call); options.onCall?.(call); return chat.execute(call); },
  };
  const result = await runTurn({
    model: CHAT_MODEL, provider, executor, tools: CHAT_TOOLS, conversationId: 'conv-1', turnId: 'turn-1',
    messages: [{ role: 'user', text: 'Clean up the clip.' }], signal: options.signal, queue: options.queue,
  });
  return { result, editor, calls, chat, storage };
}

describe('one turn runs the tools the model asks for', () => {
  it('runs context and deleteItems, then asks again with both results; one undo entry from the agent', async () => {
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Deleted the clip.'), stop('end')],
    ]);
    const r = await turn(provider);
    expect(r.result.stop).toBe('done');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[0].tools.map(t => t.name)).toEqual(expect.arrayContaining(['context', 'deleteItems', 'agentTodo']));
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', id: 'c1' }),
      expect.objectContaining({ role: 'tool', id: 'd1', result: expect.objectContaining({ success: true }) }),
    ]));
    expect(r.editor.doc.items.map(i => i.id)).not.toContain('v1');
    expect(r.editor.bus.undoStack).toHaveLength(1);
    expect(r.editor.bus.undoStack[0]).toMatchObject({ label: 'Delete items', source: 'agent' });
  });
});

describe('agentTodo in the loop (ticket row 11, contracts §4a)', () => {
  it('the loop answers agentTodo itself: the Executor never gets it, and the next request has its result', async () => {
    const tasks = [{ title: 'Trim the intro' }, { title: 'Add captions' }, { title: 'Export the cut' }];
    const provider = new ScriptedProvider([
      [...toolCall('t1', 'agentTodo', { action: 'create', tasks }), stop('tool_calls')],
      [say('Planned three tasks.'), stop('end')],
    ]);
    const r = await turn(provider);
    expect(r.result.stop).toBe('done');
    expect(provider.requests).toHaveLength(2);
    expect(r.calls.map(c => c.toolName)).not.toContain('agentTodo');
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', id: 't1', result: expect.objectContaining({ success: true, total: 3 }) }),
    ]));
  });
});

describe('execution keys and the ledger', () => {
  it('the Executor gets chat:<turn>:<tool use> and session chat:<conversation>; a replayed key returns the stored result and runs nothing', async () => {
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Done.'), stop('end')],
    ]);
    const r = await turn(provider);
    expect(r.result.stop).toBe('done');
    expect(r.calls.find(c => c.toolName === 'deleteItems')).toMatchObject({ executionKey: 'chat:turn-1:d1', session: 'chat:conv-1' });
    const replay = await r.chat.execute({
      type: 'call', callId: 'd1', executionKey: 'chat:turn-1:d1', toolName: 'deleteItems', input: { itemIds: ['v1'] }, session: 'chat:conv-1',
    });
    expect(replay.success).toBe(true);
    expect(r.editor.bus.undoStack).toHaveLength(1);
    expect(r.storage.data.size).toBeGreaterThan(0);
    expect(r.storage.data.has(LEDGER_KEY)).toBe(false);
  });
});

describe('Stop (ticket row 17)', () => {
  it('Stop while a call\'s arguments stream: the call never runs, the items stay, the turn ends stopped', async () => {
    const controller = new AbortController();
    const provider = new ScriptedProvider([[
      ...toolCall('c1', 'context', {}),
      { type: 'toolStart', id: 'd1', name: 'deleteItems' },
      { type: 'toolInput', id: 'd1', delta: '{"itemIds":["v1"' },
      () => controller.abort(),
      { type: 'toolInput', id: 'd1', delta: ']}' },
      { type: 'toolEnd', id: 'd1', input: { itemIds: ['v1'] } },
      stop('tool_calls'),
    ]]);
    const r = await turn(provider, { signal: controller.signal });
    expect(r.result.stop).toBe('stopped');
    expect(r.calls.map(c => c.toolName)).not.toContain('deleteItems');
    expect(r.editor.doc.items.map(i => i.id)).toEqual(['v1']);
    expect(r.editor.bus.undoStack).toHaveLength(0);
    expect(r.result.rows.some(row => row.kind === 'event')).toBe(true);
  });
});

describe('the cap on tool calls per turn (ticket row 32)', () => {
  it('a model that asks for a tool on every reply is stopped at 100 calls; the 101st is not run', async () => {
    const provider = fromParity(new MockProvider([{ type: 'tool', id: 'x', name: 'context', input: {} }]));
    const r = await turn(provider);
    expect(r.result.stop).toBe('cap');
    expect(r.calls.filter(c => c.toolName === 'context')).toHaveLength(100);
    expect(r.result.rows.some(row => row.kind === 'event')).toBe(true);
  });
});

describe('input check (ticket row 27)', () => {
  it('a call whose input fails the schema is answered INVALID_TOOL_INPUT; nothing runs', async () => {
    const provider = new ScriptedProvider([
      [...toolCall('d1', 'deleteItems', {}), stop('tool_calls')],
      [say('I need the item ids.'), stop('end')],
    ]);
    const r = await turn(provider);
    expect(r.result.stop).toBe('done');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', id: 'd1', result: expect.objectContaining({ success: false, code: 'INVALID_TOOL_INPUT' }) }),
    ]));
    expect(r.calls.filter(c => c.toolName === 'deleteItems')).toHaveLength(0);
    expect(r.editor.doc.items.map(i => i.id)).toEqual(['v1']);
  });
});

describe('stale-read gate (ticket row 42)', () => {
  it('a write before any read is refused STALE_READ_REFRESHED once; the same call again runs', async () => {
    const provider = new ScriptedProvider([
      [...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [...toolCall('d2', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Deleted the clip.'), stop('end')],
    ]);
    const r = await turn(provider);
    expect(r.result.stop).toBe('done');
    expect(provider.requests).toHaveLength(3);
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', id: 'd1', result: expect.objectContaining({ success: false, code: 'STALE_READ_REFRESHED' }) }),
    ]));
    expect(r.editor.doc.items.map(i => i.id)).toEqual([]);
    expect(r.editor.bus.undoStack).toHaveLength(1);
  });
});

describe('queue of one (ticket row 15, lane A ruling Q-queue)', () => {
  it('a message sent while a call runs is delivered at the next tool boundary as its own user message; the calls after it are skipped', async () => {
    const queue = createQueue();
    const provider = new ScriptedProvider([
      [...toolCall('c1', 'context', {}), ...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Kept the title.'), stop('end')],
    ]);
    const r = await turn(provider, { queue, onCall: call => { if (call.toolName === 'context') queue.send('Keep the title.'); } });
    expect(r.result.stop).toBe('done');
    expect(provider.requests).toHaveLength(2);
    expect(provider.requests[1].messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'user', text: 'Keep the title.' })]));
    expect(r.calls.filter(c => c.toolName === 'deleteItems')).toHaveLength(0);
    expect(r.editor.doc.items.map(i => i.id)).toEqual(['v1']);
    expect(r.result.rows.some(row => row.kind === 'event' && /skipped/i.test(row.text))).toBe(true);
  });

  it('G9 (row 15): a delivered guidance message is a user row right after the tool row it followed', async () => {
    const queue = createQueue();
    // One deleteItems call, the batch's last: no skipped call flushes the rows before the guidance.
    const provider = new ScriptedProvider([
      [...toolCall('d1', 'deleteItems', { itemIds: ['v1'] }), stop('tool_calls')],
      [say('Kept the title.'), stop('end')],
    ]);
    const r = await turn(provider, { queue, onCall: call => { if (call.toolName === 'deleteItems') queue.send('Keep the title.'); } });
    const tool = r.result.rows.findIndex(row => row.kind === 'tool' && row.callId === 'd1');
    expect(tool).toBeGreaterThanOrEqual(0);
    expect(r.result.rows.findIndex(row => row.kind === 'user')).toBe(tool + 1);
    expect(r.result.rows[tool + 1]).toEqual({ kind: 'user', text: 'Keep the title.' });
    expect(r.result.stop).toBe('done');
    expect(provider.requests[1].messages.at(-1)).toEqual({ role: 'user', text: 'Keep the title.' });
  });
});
