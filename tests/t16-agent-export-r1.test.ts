// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16 review round 1 (r1 F4, F6, M2, M3): an agent export's filename and range from the last-used settings
// (apps/web/src/export/last-used.ts, agent/export.ts exportProject, agent/executor.ts). Oracles:
//   "Author, 14 Nov" = the last-used ruling (typed as literals in t16-last-used.test.ts): the call's value, else last-used, else
//                      original / mp4 / "export_<ms>" / 20 Mbps / the whole timeline; not cleared when another project opens.
//   "D26 (lane C, r1)" = the defaults lane C set until lane R answers: a blank or whitespace filename is no value (F6, lane A
//                      accepted); a last-used range that does not fit the open timeline is dropped and the whole timeline is
//                      exported (F4 / M3). M2 is replaced by (d): Xapp's client stores the generated export_<ms> (lane A, 15 Nov 08:21).
// Module state lives for the page load, so every test re-imports fresh modules (vi.resetModules).
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

const store = { putRow: async () => undefined } as never;
const fakeStorage = () => { const data = new Map<string, string>(); return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); } }; };
const dialogLast = { resolution: '720p', format: 'mp4', filename: '', bitrate: 10, preset: 'balanced' } as const;
let seq = 0;

const fresh = async () => {
  vi.resetModules();
  const [lu, ex, executor, runtime, autosave, model] = await Promise.all([
    import('../apps/web/src/export/last-used'), import('../apps/web/src/agent/export'), import('../apps/web/src/agent/executor'),
    import('../apps/web/src/timeline/runtime'), import('../apps/web/src/store/autosave'), import('../apps/web/src/store/model'),
  ]);
  return { ...lu, exportProject: ex.exportProject, Executor: executor.Executor, installRuntime: runtime.installRuntime, AutosaveSession: autosave.AutosaveSession, emptyDocument: model.emptyDocument };
};
type M = Awaited<ReturnType<typeof fresh>>;
type Sent = { doc: { duration: number }; filename: string; range?: { startS: number; endS: number }; resolution: string; bitrate: number };
const doc = (m: M, ms: number) => ({ ...m.emptyDocument(), duration: ms });
const call = (m: M, input: Record<string, unknown> = {}, d: unknown = doc(m, 10_000)) => {
  const start = vi.fn((_o: unknown) => `render_${++seq}`);
  const r = m.exportProject({ doc: d as never, store, start: start as never }, input);
  return { r, sent: start.mock.calls[0]?.[0] as Sent };
};
const at = (ms: number) => vi.spyOn(Date, 'now').mockReturnValue(ms);

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('F6 (D26, lane C r1; lane A accepted): a blank or whitespace filename in the call counts as not given', () => {
  for (const filename of ['', '   ', '\t \n']) {
    it(`filename ${JSON.stringify(filename)} with nothing last-used: export_<now>`, async () => {
      const m = await fresh(); at(1234);
      expect(call(m, { filename }).sent.filename).toBe('export_1234');
    });
  }
  it('filename "  " with a last-used name "clip": the last-used name (the call gave none)', async () => {
    const m = await fresh(); m.rememberExport({ ...dialogLast, filename: 'clip' });
    expect(call(m, { filename: '  ' }).sent.filename).toBe('clip');
  });
  it('a real name is kept as given (no trim of the call value): " My cut "', async () => {
    const m = await fresh();
    expect(call(m, { filename: ' My cut ' }).sent.filename).toBe(' My cut ');
  });
});

describe('(d) (Xapp client, lane A 15 Nov 08:21): the agent\'s generated export_<ms> is stored as last-used, as a given name is', () => {
  it('exportProject {} twice: export_1000, then export_1000 again (the stored name, not a fresh one)', async () => {
    const m = await fresh();
    at(1000); expect(call(m).sent.filename).toBe('export_1000');
    expect(m.lastUsed()?.filename).toBe('export_1000');
    at(2000); expect(call(m).sent.filename).toBe('export_1000');
  });
  it('the rest of the started export is last-used with it (resolution from the call, 20 Mbps)', async () => {
    const m = await fresh(); at(1000); call(m, { resolution: '1080p' });
    expect(m.lastUsed()).toMatchObject({ resolution: '1080p', format: 'mp4', bitrate: 20, filename: 'export_1000' });
    at(2000); expect(call(m).sent).toMatchObject({ resolution: '1080p', filename: 'export_1000' });
  });
  it('an agent-given name is stored: {filename: "clip"}, then {} reuses "clip"', async () => {
    const m = await fresh(); call(m, { filename: 'clip' });
    expect(m.lastUsed()?.filename).toBe('clip');
    expect(call(m).sent.filename).toBe('clip');
  });
  it('a dialog-given name stays stored through an agent call that takes it: "clip" → {} → {} still "clip"', async () => {
    const m = await fresh(); m.rememberExport({ ...dialogLast, filename: 'clip' });
    call(m); expect(m.lastUsed()?.filename).toBe('clip');
    expect(call(m).sent.filename).toBe('clip');
  });
});

describe('F4 / M3 (D26, lane C r1): a last-used range that does not fit the open timeline is dropped', () => {
  const range = { startS: 5, endS: 8 };
  it('range 5–8 s on a 2 s timeline: no range (the whole timeline); the rest of last-used still applies', async () => {
    const m = await fresh(); m.rememberExport({ ...dialogLast, range });
    const { r, sent } = call(m, {}, doc(m, 2000));
    expect(r).toMatchObject({ success: true, status: 'started' });
    expect(sent.range).toBeUndefined();
    expect(sent).toMatchObject({ resolution: '720p', bitrate: 10e6 });
  });
  it('the export started is the whole timeline, so last-used then has no range', async () => {
    const m = await fresh(); m.rememberExport({ ...dialogLast, range }); call(m, {}, doc(m, 2000));
    expect(m.lastUsed()?.range).toBeUndefined();
  });
  it('a range that fits is kept: 5–8 s on 8 s (end = duration) and on 10 s', async () => {
    for (const ms of [8000, 10_000]) {
      const m = await fresh(); m.rememberExport({ ...dialogLast, range });
      expect(call(m, {}, doc(m, ms)).sent.range, String(ms)).toEqual(range);
    }
  });
  it('the end just past the timeline (8.5 s on 8 s) is dropped', async () => {
    const m = await fresh(); m.rememberExport({ ...dialogLast, range: { startS: 5, endS: 8.5 } });
    expect(call(m, {}, doc(m, 8000)).sent.range).toBeUndefined();
  });
});

describe('F4 / M3 through the real project open (timeline/runtime installRuntime, the call editor.tsx makes on open)', () => {
  const browser = () => {
    const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal('document', { ...target, visibilityState: 'visible' }); vi.stubGlobal('window', target);
  };
  const runtimeStore = { row: async () => undefined, putRow: async () => undefined, library: async () => ({ assets: [], links: [] }) } as never;
  const saveStore = { save: async () => undefined, read: async () => undefined } as never;
  const exec = (m: M, start: (o: unknown) => string) => new m.Executor({ storage: fakeStorage(), exportDeps: async () => ({ store, start: start as never }), ui: () => ({ selection: [], playheadMs: 0 }) });
  const exportCall = () => ({ type: 'call' as const, callId: `c${++seq}`, executionKey: `k${++seq}`, toolName: 'exportProject', input: {} });

  it('a 5–8 s export on project A (10 s), then project B (2 s) opened: exportProject {} exports the whole of B, at last-used 720p', async () => {
    browser(); const m = await fresh();
    const open = (id: string, ms: number) => m.installRuntime(new m.AutosaveSession(saveStore, id, doc(m, ms)), runtimeStore, id);
    const start = vi.fn((_o: unknown) => `render_${++seq}`), ex = exec(m, start);
    let close = open('project-a', 10_000);
    // The dialog's Export on A writes these settings (editor/export-dialog.tsx run()); an agent call on A then takes the range.
    m.rememberExport({ ...dialogLast, range: { startS: 5, endS: 8 } });
    expect(await ex.execute(exportCall())).toMatchObject({ success: true, status: 'started' });
    expect(start.mock.calls[0][0]).toMatchObject({ doc: { duration: 10_000 }, range: { startS: 5, endS: 8 } });
    close(); close = open('project-b', 2000);
    expect(await ex.execute(exportCall())).toMatchObject({ success: true, status: 'started' });
    const sent = start.mock.calls[1][0] as Sent;
    expect(sent.doc.duration).toBe(2000);
    expect(sent.range).toBeUndefined();
    expect(sent).toMatchObject({ resolution: '720p', bitrate: 10e6 }); // point 4: the rest carries across the project open
    close();
  });
  it('a range that fits project B is kept across the open (point 4): 0.5–1.5 s from A, B is 2 s', async () => {
    browser(); const m = await fresh();
    const open = (id: string, ms: number) => m.installRuntime(new m.AutosaveSession(saveStore, id, doc(m, ms)), runtimeStore, id);
    const start = vi.fn((_o: unknown) => `render_${++seq}`), ex = exec(m, start);
    let close = open('project-a', 10_000);
    m.rememberExport({ ...dialogLast, range: { startS: 0.5, endS: 1.5 } });
    close(); close = open('project-b', 2000);
    await ex.execute(exportCall());
    expect(start.mock.calls[0][0]).toMatchObject({ doc: { duration: 2000 }, range: { startS: 0.5, endS: 1.5 } });
    close();
  });
});
