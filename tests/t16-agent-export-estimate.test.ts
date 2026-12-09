// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16: an agent export's storage estimate reaches its failure dialog (agent/export.ts exportProject → deps.track, and
// agent/executor.ts storeExportDeps → editor/export-job.tsx trackExport's estimate). Oracle: "lane R s3" = Xapp computes the estimate in
// the catch UI and agent exports share (C l.11464 @68777), so an agent STORAGE_QUOTA / OUTPUT_STREAM_FAILED failure gets the sized advice;
// the estimate is storageEstimate(bitrate in bps, doc.duration), the whole timeline even for a range (lane R s2). The dialog text itself
// is W10's (t16-storage-advice.test.ts); here only that the agent path passes the same estimate the UI path does.
import { afterEach, describe, expect, it, vi } from 'vitest';

const ui = vi.hoisted(() => ({ trackExport: vi.fn((..._a: unknown[]) => ({ progress: () => undefined, start: () => undefined })) }));
vi.mock('../apps/web/src/editor/export-job', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/editor/export-job')>()), trackExport: ui.trackExport }));
const exp = vi.hoisted(() => ({ startExport: vi.fn((_o: unknown) => 'render-est') }));
vi.mock('../apps/web/src/export', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export')>()), startExport: exp.startExport, awaitExport: () => new Promise(() => undefined) }));
vi.mock('../apps/web/src/store/database', () => ({ projectStore: { putRow: async () => undefined } }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { exportProject } from '../apps/web/src/agent/export';
import { Executor } from '../apps/web/src/agent/executor';
import { storageEstimate } from '../apps/web/src/editor/export-job';
import { rememberExport } from '../apps/web/src/export/last-used';
import { installRuntime } from '../apps/web/src/timeline/runtime';
import { AutosaveSession } from '../apps/web/src/store/autosave';
import { emptyDocument } from '../apps/web/src/store/model';

let seq = 0;
const doc = (ms: number) => ({ ...emptyDocument(), id: `est-doc-${++seq}`, duration: ms });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); ui.trackExport.mockClear(); exp.startExport.mockClear(); });

describe('lane R s3: exportProject gives track the storage estimate the UI path computes', () => {
  it('track gets the estimate\'s inputs: the bitrate startExport gets (bps) and doc.duration', () => {
    const d = doc(10_000), start = vi.fn((_o: unknown) => 'r-1'), track = vi.fn((..._a: unknown[]) => ({ progress: () => undefined, start: () => undefined }));
    exportProject({ doc: d as never, store: {} as never, start: start as never, track: track as never }, { filename: 'clip', resolution: '1080p' });
    const bitrate = (start.mock.calls[0][0] as { bitrate: number }).bitrate;
    expect(bitrate).toBeGreaterThan(0);
    expect(track.mock.calls[0][2]).toEqual({ bitrate, durationMs: 10_000 });
  });
  it('a range export still uses the whole timeline, not end − start (lane R s2)', () => {
    rememberExport({ resolution: '720p', format: 'mp4', filename: 'cut', bitrate: 8, preset: 'balanced', range: { startS: 2, endS: 4 } });
    const d = doc(10_000), start = vi.fn((_o: unknown) => 'r-2'), track = vi.fn((..._a: unknown[]) => ({ progress: () => undefined, start: () => undefined }));
    exportProject({ doc: d as never, store: {} as never, start: start as never, track: track as never }, {});
    expect(start.mock.calls[0][0]).toMatchObject({ range: { startS: 2, endS: 4 }, bitrate: 8_000_000 });
    expect(track.mock.calls[0][2]).toEqual({ bitrate: 8_000_000, durationMs: 10_000 });
    rememberExport({ resolution: 'original', format: 'mp4', filename: '', bitrate: 20, preset: 'balanced' });
  });
});

describe('lane R s3 through the real Executor: storeExportDeps forwards the estimate to trackExport (modal off)', () => {
  it('exportProject {} on an open 10 s project: trackExport(title, retry, { modal: false, estimate })', async () => {
    const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal('document', { ...target, visibilityState: 'visible' }); vi.stubGlobal('window', target);
    const data = new Map<string, string>(), storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } };
    const runtimeStore = { row: async () => undefined, putRow: async () => undefined, library: async () => ({ assets: [], links: [] }) } as never;
    const close = installRuntime(new AutosaveSession({ save: async () => undefined, read: async () => undefined } as never, 'est-p', doc(10_000)), runtimeStore, 'est-p');
    const ex = new Executor({ storage, ui: () => ({ selection: [], playheadMs: 0 }) });
    expect(await ex.execute({ type: 'call', callId: `c${++seq}`, executionKey: `k${++seq}`, toolName: 'exportProject', input: {} } as never)).toMatchObject({ success: true, status: 'started' });
    const bitrate = (exp.startExport.mock.calls[0][0] as { bitrate: number }).bitrate;
    expect(ui.trackExport).toHaveBeenCalledTimes(1);
    const [, retry, opts] = ui.trackExport.mock.calls[0] as [string, unknown, unknown];
    expect(typeof retry).toBe('function');
    expect(opts).toEqual({ modal: false, estimate: storageEstimate(bitrate, 10_000) });
    expect((opts as { estimate: number }).estimate).toBe(Math.round(bitrate / 8 * 10));
    close();
  });
});
