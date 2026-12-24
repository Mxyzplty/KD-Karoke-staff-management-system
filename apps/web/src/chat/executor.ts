// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1: the chat's own Executor (plan §3.1; gaps G4 and G5). Its ledger is separate from the helper link's: every key goes
// through a prefixed getItem / setItem adapter (lane A ruling 07:03). No watcher start and no projectId (06:51). The loop builds
// the execution key and the session. The chat's own tools and the guide tools are answered in local-tools.ts, before the Executor.
import { Executor } from '../agent/executor';
import type { ExecutorOptions } from '../agent/executor';
import type { Runtime } from '../timeline/runtime';
import { localCall } from './local-tools';
import type { ToolExecutor } from './loop';

const PREFIX = 'chat:';

export interface ChatExecutorOptions {
  current: () => Runtime | undefined;
  storage?: ExecutorOptions['storage'];
  ui?: () => { selection: string[]; playheadMs: number };
  exportDeps?: ExecutorOptions['exportDeps'];
}
/** With no storage passed, the tab's session storage (the Ledger's own default); with none (node), memory only. */
export function createChatExecutor(options: ChatExecutorOptions): ToolExecutor & Pick<Executor, 'watcher'> {
  const source = options.storage ?? globalThis.sessionStorage;
  const storage: ExecutorOptions['storage'] = source && { getItem: key => source.getItem(PREFIX + key), setItem: (key, value) => source.setItem(PREFIX + key, value) };
  const executor = new Executor({ storage, current: options.current, ui: options.ui, exportDeps: options.exportDeps });
  return { watcher: executor.watcher, execute: call => localCall(call, options.current(), executor.ledger) ?? executor.execute(call) };
}
