// SPDX-License-Identifier: AGPL-3.0-only
// T20 row 15: the messages that wait for the running turn's next tool boundary. Any number can wait; they stay apart and in order.
export interface ChatQueue { send(text: string): boolean; take(): string[]; waiting(): string[] }

export function createQueue(): ChatQueue {
  let texts: string[] = [];
  return { send: text => { texts.push(text); return true; }, take: () => { const taken = texts; texts = []; return taken; }, waiting: () => [...texts] };
}
