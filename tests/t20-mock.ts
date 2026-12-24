// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1 test mock: a scripted chat provider with one reply per model request. The parity MockProvider replays one
// script on every request, so a reply with a tool call never ends a turn; it is used only through fromParity (the 100-call cap).
import type { ChatEvent, ChatProvider, ChatRequest } from '../apps/web/src/chat/provider';
import type { MockProvider } from '../parity/provider';

/** One step of a reply: an event, or a function the stream runs when it reaches that point (the Stop test aborts there). */
export type Step = ChatEvent | (() => void);
export interface RecordingProvider extends ChatProvider { readonly requests: { messages: unknown[] }[] }

export class ScriptedProvider implements RecordingProvider {
  readonly requests: ChatRequest[] = [];
  private next = 0;
  constructor(private readonly replies: readonly (readonly Step[])[]) {}
  async *stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
    this.requests.push(structuredClone(request));
    const reply = this.replies[this.next++];
    if (!reply) throw new Error(`no scripted reply for model request ${this.next}`);
    for (const step of reply) {
      signal?.throwIfAborted();
      await Promise.resolve();
      if (typeof step === 'function') step();
      else yield structuredClone(step);
    }
  }
}

export const say = (text: string): Step => ({ type: 'text', text });
export const stop = (reason: 'end' | 'tool_calls'): Step => ({ type: 'stop', reason });
/** One whole tool call: its start, its arguments in one chunk, and its end. */
export const toolCall = (id: string, name: string, input: unknown): Step[] => [
  { type: 'toolStart', id, name },
  { type: 'toolInput', id, delta: JSON.stringify(input) },
  { type: 'toolEnd', id, input },
];

/** Adapts the parity MockProvider (text and whole tool events, one script per stream) to T20's events. */
export function fromParity(inner: MockProvider): RecordingProvider {
  let made = 0;
  return {
    get requests() { return inner.requests; },
    async *stream(request: ChatRequest, signal?: AbortSignal): AsyncIterable<ChatEvent> {
      let tools = 0;
      for await (const event of inner.stream(request, signal)) {
        if (event.type === 'text') { yield { type: 'text', text: event.text }; continue; }
        const id = `parity-${++made}`;
        tools++;
        yield { type: 'toolStart', id, name: event.name };
        yield { type: 'toolInput', id, delta: JSON.stringify(event.input) };
        yield { type: 'toolEnd', id, input: event.input };
      }
      yield { type: 'stop', reason: tools ? 'tool_calls' : 'end' };
    },
  };
}

/** An in-memory Storage for the chat's ledger (node has no sessionStorage). Typed as Storage, the type ExecutorOptions takes. */
export function memoryStorage(): Storage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    get length() { return data.size; },
    clear: () => data.clear(),
    getItem: key => data.get(key) ?? null,
    key: index => [...data.keys()][index] ?? null,
    removeItem: key => { data.delete(key); },
    setItem: (key, value) => { data.set(key, value); },
  };
}
