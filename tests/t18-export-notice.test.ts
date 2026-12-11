// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run,
}));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { Executor, type Call } from '../apps/web/src/agent/executor';
import type { ExportDeps } from '../apps/web/src/agent/export';
import { AgentLink } from '../apps/web/src/agent/link';
import type { Json, TabMessage, ToolResult } from '../apps/web/src/agent/protocol';
import { awaitExport, cancelExport } from '../apps/web/src/export';
import { ExportError } from '../apps/web/src/export/errors';
import { ProjectStore } from '../apps/web/src/store/database';
import { emptyDocument, StoreError } from '../apps/web/src/store/model';
import type { Runtime } from '../apps/web/src/timeline/runtime';

const OPEN = 1;
const session = 'originating-session';
const downloadUrl = 'blob:t18-export';
const output = {
  blob: new Blob([new Uint8Array(3000)]), filename: 'Cut.webm', frames: 100, fps: 30,
  size: { width: 1280, height: 720 }, codec: 'vp09.00.10.08',
  sink: 'opfs', sinkName: 'private-export.tmp', messages: ['Writing to private-export.tmp'],
};
const completedFields = {
  status: 'completed', storagePath: null, fileName: 'Cut.webm', title: 'Cut',
  fileSizeBytes: 3000, durationSeconds: 3.33333333333333, resolution: '1280x720',
};
const exportCall: Call = {
  type: 'call', callId: 'start', executionKey: 'export-key', toolName: 'exportProject',
  session, input: { filename: 'Cut', format: 'mp4', resolution: '720p' },
};

beforeEach(() => {
  run.mockReset();
  vi.stubGlobal('WebSocket', { OPEN });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue(downloadUrl);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function setup(start?: ExportDeps['start']) {
  const runtime = { bus: { doc: emptyDocument(), subscribe: () => () => undefined } } as unknown as Runtime;
  const store = new ProjectStore();
  vi.spyOn(store, 'putRow').mockResolvedValue(undefined);
  const executor = new Executor({
    current: () => runtime,
    storage: { getItem: () => null, setItem: () => undefined },
    exportDeps: async () => ({ store, start }),
  });
  const link = Object.assign(new AgentLink(), { executor });
  link.state.status = 'connected';
  const sent: TabMessage[] = [];
  link['ws'] = { readyState: OPEN, send: (raw: string) => { sent.push(JSON.parse(raw)); } } as WebSocket;
  async function call(message: Call) {
    link['onMessage'](JSON.stringify(message));
    return vi.waitFor(() => {
      const reply = sent.find(m => m.type === 'result' && m.callId === message.callId);
      if (reply?.type !== 'result' || !reply.result) throw new Error(`No result for ${message.callId}`);
      return reply.result;
    }, { timeout: 1000 });
  }
  return { call, events: () => sent.filter(m => m.type === 'event') };
}

function holdRender() {
  let resolve!: (value: typeof output) => void;
  let reject!: (reason: Error) => void;
  const pipeline = new Promise<typeof output>((yes, no) => { resolve = yes; reject = no; });
  run.mockReturnValue(pipeline);
  return { resolve, reject };
}

function started(result: ToolResult) {
  expect(result).toMatchObject({ success: true, status: 'started', renderId: expect.any(String) });
  return result.renderId as string;
}

// Exact envelope also checks omission of level and logger, leaving the helper's info / cutframe defaults in effect.
const notice = (data: Json) => ({ type: 'event', name: 'notify', data: { sessions: [session], data } });

describe('T18 export terminal notifications through the tab link', () => {
  it('sends one completion to the originating session with the actual file, and stays quiet on replay and polling', async () => {
    const render = holdRender();
    const { call, events } = setup();
    const start = await call(exportCall);
    const renderId = started(start);
    const poll: Call = {
      ...exportCall, toolName: 'getExportStatus', callId: 'poll-before', executionKey: 'poll-key',
      session: 'other-session', input: { renderId },
    };
    expect(await call(poll)).toMatchObject({ success: true, status: 'rendering' });
    expect(events()).toEqual([]);

    render.resolve(output);
    await awaitExport(renderId);
    const completion = notice({ renderId, downloadUrl, ...completedFields });
    expect(events()).toEqual([completion]);

    expect(await call({ ...exportCall, callId: 'replay' })).toEqual(start);
    expect(await call({ ...poll, callId: 'poll-after' })).toMatchObject({ success: true, status: 'completed', downloadUrl });
    expect(run).toHaveBeenCalledTimes(1);
    expect(events()).toEqual([completion]);
  });

  it('sends only renderId, failed status and the first 500 characters of the error', async () => {
    const render = holdRender();
    const { call, events } = setup();
    const renderId = started(await call(exportCall));
    expect(events()).toEqual([]);
    const first500 = `Encoder failed: ${'x'.repeat(484)}`;
    render.reject(new ExportError('ENCODE_ERROR', `${first500} truncated suffix`));
    await awaitExport(renderId);
    expect(events()).toEqual([notice({ renderId, status: 'failed', error: first500 })]);
  });

  it('reports a cancelled export with the fixed cancellation text', async () => {
    run.mockImplementation(({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('pipeline aborted')), { once: true });
    }));
    const { call, events } = setup();
    const renderId = started(await call(exportCall));
    expect(events()).toEqual([]);
    cancelExport(renderId);
    await awaitExport(renderId);
    expect(events()).toEqual([notice({ renderId, status: 'failed', error: 'Export cancelled' })]);
  });

  it('returns a start refusal without sending a notice', async () => {
    const { call, events } = setup(() => { throw new StoreError('NOT_IMPLEMENTED', 'Export unavailable'); });
    expect(await call(exportCall)).toEqual({ success: false, code: 'NOT_IMPLEMENTED', error: 'Export unavailable' });
    expect(run).not.toHaveBeenCalled();
    expect(events()).toEqual([]);
  });

  it('completes a sessionless export without broadcasting a notice', async () => {
    const render = holdRender();
    const { call, events } = setup();
    const renderId = started(await call({ ...exportCall, session: undefined }));
    render.resolve(output);
    expect(await awaitExport(renderId)).toMatchObject({ status: 'completed' });
    expect(events()).toEqual([]);
  });

  it('uses the known terminal status if awaiting the export rejects after completion', async () => {
    vi.mocked(URL.createObjectURL).mockImplementationOnce(() => { throw new Error('Object URL unavailable'); });
    const render = holdRender();
    const { call, events } = setup();
    const renderId = started(await call(exportCall));
    render.resolve(output);
    await expect(awaitExport(renderId)).rejects.toThrow('Object URL unavailable');
    expect(events()).toEqual([notice({ renderId, downloadUrl: null, ...completedFields })]);
  });
});
