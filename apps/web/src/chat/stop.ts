// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 17: a Stop ends the turn within 1 s, also when the stream ignores the abort signal or a tool call hangs. A call that
// has not ended by the end of the grace is left behind, and its executor is cut off for good: the agent's async tools prepare
// first and apply later, so without the cut they would apply in the idle time or in the next turn.
import type { Call } from '../agent/executor';
import type { ToolResult } from '../agent/protocol';
import { createChatExecutor } from './executor';
import type { ChatExecutorOptions } from './executor';

/** How long a Stop waits for the call that runs, so that a call about to end keeps its result (a Cutframe design choice). */
const STOP_GRACE_MS = 500;
/** Its project-store writes can still land (chat/ cannot stop them), so the model is told that it may have run. The code is a Cutframe name; the panel shows it. */
const LEFT_BEHIND: ToolResult = { success: false, code: 'STOPPED_BY_USER', error: 'Stopped by the user before it finished.', operationMayHaveRun: true };

type ChatExecutor = ReturnType<typeof createChatExecutor>;
export interface StoppableExecutor { execute(call: Call, signal: AbortSignal, givenUp?: AbortSignal): Promise<ToolResult>; watcher: { start(): void; stop(): void } }

/** The stream's events until the signal aborts; then it throws at once, whether or not the stream reacts to the signal. */
export async function* untilStop<T>(stream: AsyncIterable<T>, signal?: AbortSignal): AsyncIterable<T> {
  if (!signal) { yield* stream; return; }
  const events = stream[Symbol.asyncIterator]();
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(signal.reason); });
  stopped.catch(() => {});
  signal.addEventListener('abort', stop);
  if (signal.aborted) stop();
  try {
    for (;;) {
      const next = await Promise.race([events.next(), stopped]);
      if (next.done) return;
      yield next.value;
    }
  } finally {
    signal.removeEventListener('abort', stop);
    // Not awaited: a stream that ignores the signal may never answer.
    events.return?.().catch(() => {});
  }
}

/** The work's result, or undefined when it has not ended by the end of the grace after a Stop. Work that is given up (its time limit
 *  passed) has no grace: once there is a Stop too, before or after, it ends at once. What it does later has no effect here. */
export async function untilGrace<T>(work: Promise<T>, signal?: AbortSignal, givenUp?: AbortSignal): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined, stop!: () => void;
  const late = new Promise<undefined>(resolve => { stop = () => {
    if (!signal?.aborted) return;
    if (givenUp?.aborted) resolve(undefined); else timer = setTimeout(() => resolve(undefined), STOP_GRACE_MS);
  }; });
  for (const s of [signal, givenUp]) s?.addEventListener('abort', stop);
  // The work has started already, and its start may have aborted the signal.
  if (signal?.aborted) stop();
  try { return await Promise.race([work, late]); } finally { for (const s of [signal, givenUp]) s?.removeEventListener('abort', stop); clearTimeout(timer); }
}

/** The chat's executor for every turn: the same one until a call is left behind, then a new one with the watcher moved over. */
export function stoppable(options: ChatExecutorOptions, given?: ChatExecutor): StoppableExecutor {
  const make = () => {
    let cut = false;
    const source = options.storage ?? globalThis.sessionStorage;
    // Cut off, it saves no ledger entry: a ledger saves its whole list, which would drop the new executor's entries.
    const storage = source && { getItem: (key: string) => source.getItem(key), setItem: (key: string, value: string) => { if (!cut) source.setItem(key, value); } };
    return { executor: createChatExecutor({ ...options, storage, current: () => cut ? undefined : options.current() }), cut: () => { cut = true; } };
  };
  let now = given ? { executor: given, cut: () => {} } : make(), watching = false;
  const leave = () => {
    const { watcher } = now.executor;
    now.cut();
    // A mask job keeps the runtime it started on and writes only through asAgent (masks/jobs.ts).
    watcher.asAgent = () => { throw new Error(LEFT_BEHIND.error as string); };
    watcher.stop();
    now = make();
    if (watching) now.executor.watcher.start();
  };
  return {
    async execute(call, signal, givenUp) {
      const result = await untilGrace(now.executor.execute(call), signal, givenUp);
      if (result) return result;
      leave();
      return LEFT_BEHIND;
    },
    watcher: {
      start() { watching = true; now.executor.watcher.start(); },
      stop() { watching = false; now.executor.watcher.stop(); },
    },
  };
}
