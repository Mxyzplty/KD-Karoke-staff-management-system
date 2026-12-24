// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: the turn loop (plan §1 rows 4, 5, 15, 17, 27, 32; §3.1). Stream a reply, then run its calls in order: the loop
// answers agentTodo itself, checks every other input against the helper's schema, and sends the rest to the chat's Executor
// under chat:<turn>:<tool use>. A queued message skips the reply's remaining calls at the next tool boundary. The last usage
// event is kept, and onStep gets the turn's state after every step (slice 2a, Q1); the 55 s tool limit is the errors slice's.
import type { Call } from '../agent/executor';
import type { ToolResult } from '../agent/protocol';
import type { modelFor } from '../settings/providers';
import { addRow } from './labels';
import type { ToolRow } from './labels';
import type { ChatMessage, ChatProvider, ChatTool } from './provider';
import { applyTodo } from './todo';
import type { TodoInput, TodoState } from './todo';
import { checkInput } from './tools';

export interface ToolExecutor { execute(call: Call): Promise<ToolResult> }
export interface TurnQueue { send(text: string): void; take(): string[] }
export type ChatRow = { kind: 'text'; text: string } | { kind: 'event'; text: string } | ({ kind: 'tool' } & ToolRow) | { kind: 'user'; text: string };
export type TurnStop = 'done' | 'stopped' | 'cap' | 'no-model' | 'error' | 'interrupted';
export interface TurnOptions {
  model: ReturnType<typeof modelFor>;
  provider: ChatProvider;
  executor: ToolExecutor;
  tools: ChatTool[];
  conversationId: string;
  turnId: string;
  messages: ChatMessage[];
  signal?: AbortSignal;
  queue?: TurnQueue;
  // T20 slice 2a (lane A 00:41, Q1; supersedes C4/C5).
  todo?: TodoState;
  onStep?: (state: TurnState) => Promise<void>;
}
export interface TurnState { rows: ChatRow[]; messages: ChatMessage[]; todo: TodoState; usage?: { input: number; output: number } }
export interface TurnResult extends TurnState { stop: TurnStop }

/** Tool calls per turn (ticket row 32). */
const CAP = 100;
const SKIPPED: ToolResult = { success: false, error: 'Skipped after new guidance from the user.' };
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isTodoInput = (v: unknown): v is TodoInput => isRecord(v) && (v.action === 'clear'
  || ((v.action === 'start' || v.action === 'complete') && typeof v.index === 'number')
  || (v.action === 'create' && Array.isArray(v.tasks) && v.tasks.every(t => isRecord(t) && typeof t.title === 'string'
    && (t.description === undefined || typeof t.description === 'string') && (t.activeLabel === undefined || typeof t.activeLabel === 'string'))));

/** One waiting message (lane A ruling Q-queue): a second send while one waits is ignored (§2b C2); take() empties it. */
export function createQueue(): TurnQueue {
  let waiting: string | undefined;
  return { send: text => { waiting ??= text; }, take: () => { const taken = waiting === undefined ? [] : [waiting]; waiting = undefined; return taken; } };
}

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const { executor, signal, queue } = options, rows: ChatRow[] = [];
  let pending: ToolRow[] = [];
  const messages = [...options.messages];
  let todo: TodoState = options.todo ?? { tasks: [] }, count = 0;
  let usage: { input: number; output: number } | undefined;
  const flush = () => { rows.push(...pending.map(row => ({ kind: 'tool' as const, ...row }))); pending = []; };
  const end = (stop: TurnStop, event?: string): TurnResult => { flush(); if (event) rows.push({ kind: 'event', text: event }); return { stop, rows, messages: messages.slice(options.messages.length), todo, usage }; };
  // The pending tool rows are copied, not flushed: flush() merges same-tool rows (row 7).
  const state = (): TurnState => ({ rows: [...rows, ...pending.map(row => ({ kind: 'tool' as const, ...row }))], messages: messages.slice(options.messages.length), todo, usage });
  if (!options.model) return end('no-model', 'Connect a model to use the AI chat.');
  try {
    for (;;) {
      let text = '';
      const calls: { id: string; name: string; input: unknown; signature?: string }[] = [], names = new Map<string, string>();
      // Arguments come from toolEnd only: toolInput deltas are partial JSON.
      for await (const event of options.provider.stream({ messages: [...messages], tools: options.tools }, signal)) {
        if (event.type === 'text') text += event.text;
        else if (event.type === 'toolStart') names.set(event.id, event.name);
        else if (event.type === 'toolEnd') calls.push({ id: event.id, name: names.get(event.id) ?? '', input: event.input, ...(event.signature ? { signature: event.signature } : {}) });
        else if (event.type === 'usage') usage = { input: event.input, output: event.output };
      }
      if (text) { flush(); rows.push({ kind: 'text', text }); }
      messages.push({ role: 'assistant', text, calls });
      if (options.onStep) await options.onStep(state());
      if (!calls.length) return end('done');
      for (const [i, call] of calls.entries()) {
        if (count >= CAP) return end('cap', `Stopped after ${CAP} tool calls`);
        signal?.throwIfAborted();
        count++;
        let result: ToolResult;
        if (call.name === 'agentTodo') {
          if (isTodoInput(call.input)) ({ state: todo, result } = applyTodo(todo, call.input));
          else result = { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for agentTodo' };
        } else {
          const input = isRecord(call.input) ? call.input : {};
          result = checkInput(call.name, call.input) ?? await executor.execute({
            type: 'call', callId: call.id, executionKey: `chat:${options.turnId}:${call.id}`, toolName: call.name, input, session: `chat:${options.conversationId}`,
          });
        }
        messages.push({ role: 'tool', id: call.id, result });
        pending = addRow(pending, { callId: call.id, tool: call.name, input: isRecord(call.input) ? call.input : {}, result });
        if (options.onStep) await options.onStep(state());
        const guidance = queue?.take() ?? [];
        if (!guidance.length) continue;
        for (const skipped of calls.slice(i + 1)) {
          flush();
          rows.push({ kind: 'event', text: `Skipped ${skipped.name} after new guidance` });
          messages.push({ role: 'tool', id: skipped.id, result: SKIPPED });
        }
        // Row 15 (lane A Q5 (a)): each delivered message is a user row, after the tool row it followed.
        flush();
        for (const message of guidance) { messages.push({ role: 'user', text: message }); rows.push({ kind: 'user', text: message }); }
        if (options.onStep) await options.onStep(state());
        break;
      }
    }
  } catch (e) {
    if (signal?.aborted) return end('stopped', 'Response stopped by user');
    return end('error', `Error: ${e instanceof Error ? e.message : String(e)}`);
  }
}
