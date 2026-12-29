// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: the turn loop (plan §1 rows 4, 5, 15, 17, 27, 32; §3.1). Stream a reply, then run its calls in order: the loop
// answers agentTodo itself, checks every other input against the helper's schema, and sends the rest to the chat's Executor
// under chat:<turn>:<tool use>. A queued message skips the reply's remaining calls at the next tool boundary. The last usage
// event that counts any token is kept, and onStep gets the turn's state after every step (slice 2a, Q1). The tool time limit is in the executor sendTurn passes (errors.ts).
// interact is answered here too (rows 38, 39): its card ends the turn, and the user's answer starts the next one.
import type { Call } from '../agent/executor';
import type { ToolResult } from '../agent/protocol';
import { inputOf } from '../settings/meter';
import type { modelFor } from '../settings/providers';
import { DEFAULT_CAP } from './cap';
import { explain, withMessage } from './errors';
import { NOT_RUN_CARD, openCard } from './interact';
import type { CardContext, CardRow } from './interact';
import { addRow } from './labels';
import type { ToolRow } from './labels';
import type { ChatMessage, ChatProvider, ChatTool, TokenUsage } from './provider';
import { createSender } from './snapshot';
import { untilGrace, untilStop } from './stop';
import { INTERRUPTED } from './store';
import { applyTodo } from './todo';
import type { TodoInput, TodoState } from './todo';
import { checkInput } from './tools';
export { createQueue } from './queue';

/** The time limit (errors.ts) adds a signal as the last argument, which aborts when it gives the call up; the loop itself passes none. */
export interface ToolExecutor { execute(call: Call, ...signals: AbortSignal[]): Promise<ToolResult> }
export interface TurnQueue { send(text: string): void; take(): string[] }
export type ChatRow = { kind: 'text'; text: string } | { kind: 'event'; text: string } | ({ kind: 'tool' } & ToolRow) | { kind: 'user'; text: string }
  | CardRow | { kind: 'error'; code: string; text: string; retry: boolean };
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
  /** Tool calls per turn (ticket row 32); 100 without it. */
  cap?: number;
  // T20 slice 2a (lane A 00:41, Q1; supersedes C4/C5).
  todo?: TodoState;
  onStep?: (state: TurnState) => Promise<void>;
  /** Read again before every model request (row 12). The turn's first one has it whole, the later ones what changed (snapshot.ts). */
  editorState?: () => Promise<string>;
  /** What interact's check reads from the editor. */
  cards?: CardContext;
}
export interface TurnState { rows: ChatRow[]; messages: ChatMessage[]; todo: TodoState; usage?: TokenUsage }
export interface TurnResult extends TurnState { stop: TurnStop }

const SKIPPED = withMessage({ success: false, code: 'SKIPPED', error: 'Skipped after new guidance from the user.' });
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isTodoInput = (v: unknown): v is TodoInput => isRecord(v) && (v.action === 'clear'
  || ((v.action === 'start' || v.action === 'complete') && typeof v.index === 'number')
  || (v.action === 'create' && Array.isArray(v.tasks) && v.tasks.every(t => isRecord(t) && typeof t.title === 'string'
    && (t.description === undefined || typeof t.description === 'string') && (t.activeLabel === undefined || typeof t.activeLabel === 'string'))));

export async function runTurn(options: TurnOptions): Promise<TurnResult> {
  const { executor, signal, queue, cap = DEFAULT_CAP } = options, rows: ChatRow[] = [];
  let pending: ToolRow[] = [];
  const messages = [...options.messages];
  let todo: TodoState = options.todo ?? { tasks: [] }, count = 0;
  let usage: TokenUsage | undefined;
  const flush = () => { rows.push(...pending.map(row => ({ kind: 'tool' as const, ...row }))); pending = []; };
  const end = (stop: TurnStop, event?: string): TurnResult => { flush(); if (event) rows.push({ kind: 'event', text: event }); return { stop, rows, messages: messages.slice(options.messages.length), todo, usage }; };
  // The pending tool rows are copied, not flushed: flush() merges same-tool rows (row 7).
  const state = (): TurnState => ({ rows: [...rows, ...pending.map(row => ({ kind: 'tool' as const, ...row }))], messages: messages.slice(options.messages.length), todo, usage });
  const send = createSender(options.provider, options.editorState, text => { flush(); rows.push({ kind: 'event', text }); });
  if (!options.model) return end('no-model', 'Connect a model to use the AI chat.');
  let text = '';
  try {
    for (;;) {
      const calls: { id: string; name: string; input: unknown; signature?: string }[] = [], names = new Map<string, string>();
      // Arguments come from toolEnd only: toolInput deltas are partial JSON.
      for await (const event of untilStop(send({ messages: [...messages], tools: options.tools }, signal), signal)) {
        if (event.type === 'text') text += event.text;
        else if (event.type === 'toolStart') names.set(event.id, event.name);
        else if (event.type === 'toolEnd') calls.push({ id: event.id, name: names.get(event.id) ?? '', input: event.input, ...(event.signature ? { signature: event.signature } : {}) });
        // 0 and 0 is no measure: a server that sends its counts only at the reply's end.
        else if (event.type === 'usage') { const { type: _, ...counts } = event; if (inputOf(counts) + counts.output) usage = counts; }
      }
      if (text) { flush(); rows.push({ kind: 'text', text }); }
      messages.push({ role: 'assistant', text, calls });
      text = '';
      if (options.onStep) await options.onStep(state());
      if (!calls.length) return end('done');
      for (const [i, call] of calls.entries()) {
        signal?.throwIfAborted();
        if (count >= cap) return end('cap', `Stopped after ${cap} tool call${cap === 1 ? '' : 's'}`);
        count++;
        let result: ToolResult, card: CardRow | undefined;
        if (call.name === 'agentTodo') {
          if (isTodoInput(call.input)) ({ state: todo, result } = applyTodo(todo, call.input));
          else result = { success: false, code: 'INVALID_TOOL_INPUT', error: 'Invalid input for agentTodo' };
        } else if (call.name === 'interact') {
          const opened = await untilGrace(openCard(call.input, { turnId: options.turnId, callId: call.id }, options.cards), signal);
          // Only a Stop ends the wait: the card's read hangs.
          if (!opened) throw signal!.reason;
          ({ card, result } = opened);
        } else {
          const input = isRecord(call.input) ? call.input : {};
          result = checkInput(call.name, call.input) ?? await executor.execute({
            type: 'call', callId: call.id, executionKey: `chat:${options.turnId}:${call.id}`, toolName: call.name, input, session: `chat:${options.conversationId}`,
          });
        }
        result = withMessage(result);
        messages.push({ role: 'tool', id: call.id, result });
        if (card) { flush(); rows.push(card); }
        else pending = addRow(pending, { callId: call.id, tool: call.name, input: isRecord(call.input) ? call.input : {}, result });
        if (options.onStep) await options.onStep(state());
        // Row 17: after a Stop nothing more is delivered; what waits becomes not-sent (session.ts).
        const guidance = signal?.aborted ? [] : queue?.take() ?? [];
        if (!guidance.length && !card) continue;
        for (const skipped of calls.slice(i + 1)) {
          flush();
          rows.push({ kind: 'event', text: guidance.length ? `Skipped ${skipped.name} after new guidance` : `Skipped ${skipped.name}: waiting for your choice` });
          messages.push({ role: 'tool', id: skipped.id, result: guidance.length ? SKIPPED : NOT_RUN_CARD });
        }
        // A Stop that came while the card opened ends the turn as every other Stop does.
        if (!guidance.length) { signal?.throwIfAborted(); return end('done'); }
        // Row 15 (lane A Q5 (a)): each delivered message is a user row, after the tool row it followed.
        flush();
        for (const message of guidance) { messages.push({ role: 'user', text: message }); rows.push({ kind: 'user', text: message }); }
        if (options.onStep) await options.onStep(state());
        break;
      }
    }
  } catch (e) {
    // Row 23: the unfinished reply keeps its text; its calls never ran, so they are not kept.
    if (text.trim()) { flush(); rows.push({ kind: 'text', text }); messages.push({ role: 'assistant', text, calls: [] }); }
    if (signal?.aborted) return end('stopped', 'Response stopped by user');
    const failure = explain(e);
    if (!failure) return end('error', `Error: ${e instanceof Error ? e.message : String(e)}`);
    if (failure.code === 'STREAM_DROPPED') return end('interrupted', INTERRUPTED);
    // Row 22: a Retry replaces the turn, so it is offered only while no call of the turn has finished.
    flush();
    rows.push({ kind: 'error', ...failure, retry: failure.retry && !messages.slice(options.messages.length).some(m => m.role === 'tool') });
    return end('error');
  }
}
