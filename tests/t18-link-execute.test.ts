// SPDX-License-Identifier: AGPL-3.0-only
// T18 r2 G7: the tab's call handling (apps/web/src/agent/link.ts, case 'call') when the executor's execute rejects. Ruling G7
// (review r2): a rejected execute answers at once with the executor's coded failure, `unavailable()` (executor.ts:141): the
// thrown error's code, else PROJECT_UNAVAILABLE; its message, else "Unable to verify the open project."; operationMayHaveRun:
// true. Today nothing is sent and the helper answers TOOL_TIMEOUT after 60 s. The AgentLink is driven through its message
// handler with a stand-in open socket; no helper, no browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentLink } from '../apps/web/src/agent/link';

const OPEN = 1;
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function link(reject: unknown) {
  vi.stubGlobal('WebSocket', { OPEN });
  const l = new AgentLink();
  const sent: any[] = [];
  (l as any).ws = { readyState: OPEN, send: (s: string) => sent.push(JSON.parse(s)) };
  vi.spyOn(l.executor, 'execute').mockImplementation(() => Promise.reject(reject));
  (l as any).onMessage(JSON.stringify({ type: 'call', callId: 'c1', executionKey: 'mcp:k:c1', toolName: 'moveItem', input: { itemId: 'v1', by: 1 } }));
  return sent;
}

describe('t18 r2 G7: a rejected execute sends a coded failure at once (ruling G7, executor.ts:141 unavailable)', () => {
  // T18 r2 G7: the error's own code and message.
  it('an error with code X → result {success:false, code:"X", error:"boom", operationMayHaveRun:true}', async () => {
    const sent = link(Object.assign(new Error('boom'), { code: 'X' }));
    await vi.waitFor(() => expect(sent).toEqual([{ type: 'result', callId: 'c1', result: { success: false, code: 'X', error: 'boom', operationMayHaveRun: true } }]), { timeout: 1000 });
  });
  // T18 r2 G7: no code → PROJECT_UNAVAILABLE, the message kept.
  it('an error without a code → PROJECT_UNAVAILABLE', async () => {
    const sent = link(new Error('boom'));
    await vi.waitFor(() => expect(sent).toEqual([{ type: 'result', callId: 'c1', result: { success: false, code: 'PROJECT_UNAVAILABLE', error: 'boom', operationMayHaveRun: true } }]), { timeout: 1000 });
  });
});
