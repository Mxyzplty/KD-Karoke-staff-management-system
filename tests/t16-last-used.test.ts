// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16 last-used export settings (apps/web/src/export/last-used.ts, agent/export.ts exportProject, editor/export-dialog.tsx run()).
// Oracle for every test: "Author, 14 Nov" = his four-point ruling, typed here as literals:
//   1. exportProject reads 7 settings. Resolution, format, filename: the call's value, else last-used, else original / mp4 / export_<ms>.
//      Bitrate, preset, range start and end: last-used, else 20 Mbps / default / whole timeline.
//   2. Last used = the settings of the last export started in this page load (Export button or agent call). Starts empty, not kept across
//      reloads; opening the dialog or changing a control without exporting does not write it.
//   3. No export yet: original, 20 Mbps, mp4, whole timeline.
//   4. Not cleared when another project opens.
// No DOM here (no jsdom): the dialog is driven by calling ExportDialog as a function with a stubbed useState and reading its element tree.
// Module state lives for the page load, so every test re-imports fresh modules (vi.resetModules).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

const launch = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/editor/export-job', () => ({ launchExport: launch }));
vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, setS] }));
const setS = vi.hoisted(() => vi.fn());

const store = { putRow: async () => undefined } as never;
const docA = { id: 'doc-a' } as never, docB = { id: 'doc-b' } as never;
const fresh = async () => {
  vi.resetModules();
  const [lu, ex, settings] = await Promise.all([import('../apps/web/src/export/last-used'), import('../apps/web/src/agent/export'), import('../apps/web/src/export/settings')]);
  return { ...lu, exportProject: ex.exportProject, settings };
};
type Sent = Record<string, unknown>;
const call = (m: Awaited<ReturnType<typeof fresh>>, input: Record<string, unknown> = {}, doc: never = docA) => {
  const start = vi.fn((_o: unknown) => 'render_x');
  const r = m.exportProject({ doc, store, start: start as never }, input);
  return { r, start, sent: start.mock.calls[0]?.[0] as Sent };
};
const last = { resolution: '720p', format: 'mp4', filename: '', bitrate: 10, preset: 'balanced', range: { startS: 1, endS: 3 } } as const;

beforeEach(() => { launch.mockReset(); setS.mockReset(); });

describe('Author, 14 Nov: fallbacks with nothing last-used (points 1 and 3)', () => {
  it('lastUsed() is null at load', async () => { expect((await fresh()).lastUsed()).toBeNull(); });
  it('agentSettings: original, mp4, export_<now> (exact), 20 Mbps, preset null, no range', async () => {
    const { agentSettings } = await fresh();
    const s = agentSettings({}, 1_700_000_000_123);
    expect(s).toEqual({ resolution: 'original', format: 'mp4', filename: 'export_1700000000123', bitrate: 20, preset: null });
    expect(s).not.toHaveProperty('range');
  });
  it('exportProject {}: start gets original, mp4, export_<ms>, 20e6 and no range', async () => {
    const { sent } = call(await fresh());
    expect(sent).toMatchObject({ resolution: 'original', format: 'mp4', bitrate: 20e6, filename: expect.stringMatching(/^export_\d+$/) });
    expect(sent.range).toBeUndefined();
  });
});

describe('Author, 14 Nov: the call wins for resolution, format, filename; bitrate, preset, range are always last-used (point 1)', () => {
  it('call values beat last-used', async () => {
    const m = await fresh(); m.rememberExport({ ...last, filename: 'Old', format: 'webm', resolution: '1080p' });
    const s = m.agentSettings({ resolution: '4k', format: 'mp4', filename: 'New' });
    expect(s).toMatchObject({ resolution: '4k', format: 'mp4', filename: 'New' });
  });
  it('bitrate, preset and range come from last-used whatever the call says', async () => {
    const m = await fresh(); m.rememberExport({ ...last, resolution: '1080p' });
    const s = m.agentSettings({ resolution: '4k', format: 'webm', filename: 'x' });
    expect(s).toMatchObject({ bitrate: 10, preset: 'balanced', range: { startS: 1, endS: 3 } });
  });
  it('a call that leaves a setting out uses the last-used one', async () => {
    const m = await fresh(); m.rememberExport({ ...last, filename: 'Named', format: 'webm', resolution: '1080p' });
    expect(m.agentSettings({})).toMatchObject({ resolution: '1080p', format: 'webm', filename: 'Named' });
  });
  it('a blank last-used filename (the dialog field left empty) falls back to export_<ms>', async () => {
    const m = await fresh(); m.rememberExport({ ...last, filename: '' });
    expect(m.agentSettings({}, 42).filename).toBe('export_42');
  });
  it('a last-used preset of null stays null; no last-used preset falls back to null', async () => {
    const m = await fresh(); m.rememberExport({ ...last, preset: null });
    expect(m.agentSettings({}).preset).toBeNull();
  });
});

describe('Author, 14 Nov: exportProject writes last-used when the export starts (point 2)', () => {
  it('after a successful start, lastUsed() equals the settings sent', async () => {
    const m = await fresh();
    const { sent } = call(m, { resolution: '1080p', format: 'webm', filename: 'Reel' });
    expect(m.lastUsed()).toEqual({ resolution: sent.resolution, format: sent.format, filename: sent.filename, bitrate: (sent.bitrate as number) / 1e6, preset: null });
    expect(m.lastUsed()).toMatchObject({ resolution: '1080p', format: 'webm', filename: 'Reel', bitrate: 20 });
  });
  it('a start that throws writes nothing', async () => {
    const m = await fresh();
    const r = m.exportProject({ doc: docA, store, start: () => { throw new Error('boom'); } }, { resolution: '1080p' });
    expect(r).toMatchObject({ success: false });
    expect(m.lastUsed()).toBeNull();
  });
  it('a throwing start leaves an earlier last-used value untouched', async () => {
    const m = await fresh(); m.rememberExport(last);
    m.exportProject({ doc: docA, store, start: () => { throw new Error('boom'); } }, { resolution: '4k', filename: 'Z' });
    expect(m.lastUsed()).toEqual(last);
  });
  it('a second agent export with nothing in the call repeats the first one, filename included', async () => {
    const m = await fresh();
    const a = call(m, { filename: 'Same', resolution: '1080p' }).sent, b = call(m, {}).sent;
    expect(b).toMatchObject({ filename: 'Same', resolution: '1080p', bitrate: a.bitrate });
  });
});

describe('Author, 14 Nov: not kept across reloads (point 2)', () => {
  it('rememberExport, then a module reload: lastUsed() is null', async () => {
    const m = await fresh(); m.rememberExport(last);
    expect(m.lastUsed()).not.toBeNull();
    vi.resetModules();
    expect((await import('../apps/web/src/export/last-used')).lastUsed()).toBeNull();
  });
  it('lastUsed() returns a copy: editing it does not change the stored value', async () => {
    const m = await fresh(); m.rememberExport(last);
    const got = m.lastUsed()!; got.bitrate = 99; got.range!.startS = 9;
    expect(m.lastUsed()).toEqual(last);
  });
});

describe('Author, 14 Nov: opening or changing the dialog without exporting does not write (point 2)', () => {
  const find = (n: unknown, pred: (e: ReactElement) => boolean): ReactElement[] => {
    if (Array.isArray(n)) return n.flatMap(c => find(c, pred));
    if (!n || typeof n !== 'object') return [];
    const e = n as ReactElement<{ children?: unknown }>;
    return [...(pred(e) ? [e] : []), ...find(e.props?.children, pred)];
  };
  const dialog = async (m: Awaited<ReturnType<typeof fresh>>) => {
    const { ExportDialog } = await import('../apps/web/src/editor/export-dialog');
    const doc = { id: 'd', size: { width: 1920, height: 1080 }, duration: 10_000, fps: 30 } as never;
    return (ExportDialog as unknown as (p: unknown) => ReactElement)({ doc, title: 'T', close }) as ReactElement;
  };
  const close = vi.fn();
  const byLabel = (tree: ReactElement, label: string) => find(tree, e => (e.props as { 'aria-label'?: string })['aria-label'] === label)[0].props as { onChange: (ev: unknown) => void };
  const exportButton = (tree: ReactElement) => find(tree, e => e.type === 'button' && (e.props as { className?: string }).className === 'primary')[0].props as { onClick: () => void };

  it('rendering the dialog and firing every control (preset, resolution, bitrate, format, filename, range start and end) leaves lastUsed() null', async () => {
    const m = await fresh(); const tree = await dialog(m);
    byLabel(tree, 'Preset').onChange({ target: { value: 'small-file' } });
    byLabel(tree, 'Resolution').onChange({ target: { value: '1080p' } });
    byLabel(tree, 'Bitrate (Mbps)').onChange({ target: { valueAsNumber: 12 } });
    byLabel(tree, 'Format').onChange({ target: { value: 'webm' } });
    byLabel(tree, 'Filename').onChange({ target: { value: 'abc' } });
    byLabel(tree, 'Range start').onChange({ target: { valueAsNumber: 2 } });
    byLabel(tree, 'Range end').onChange({ target: { valueAsNumber: 5 } });
    expect(setS).toHaveBeenCalledTimes(7);
    expect(m.lastUsed()).toBeNull();
  });
  it('the settings.ts edit functions are pure: lastUsed() stays null', async () => {
    const m = await fresh(); const { applyPreset, setResolution, setBitrate, setStart, setEnd, defaultSettings } = m.settings;
    let s = defaultSettings(10);
    s = applyPreset(s, 'small-file'); s = setResolution(s, '1080p'); s = setBitrate(s, 12); s = setStart(s, 2); s = setEnd(s, 5, 10);
    expect(m.lastUsed()).toBeNull();
  });
  it('Export clicked and launchExport resolves true: lastUsed() is the dialog settings (range undefined for the whole timeline), then it closes', async () => {
    launch.mockResolvedValue(true); close.mockReset();
    const m = await fresh(); const tree = await dialog(m);
    exportButton(tree).onClick(); await vi.waitFor(() => expect(close).toHaveBeenCalled());
    expect(m.lastUsed()).toEqual({ resolution: '1080p', format: 'mp4', filename: '', bitrate: 20, preset: 'instagram' });
    expect(m.lastUsed()!.range).toBeUndefined();
  });
  it('launchExport resolves false (picker cancelled): lastUsed() stays null and the dialog stays open', async () => {
    launch.mockResolvedValue(false); close.mockReset();
    const m = await fresh(); const tree = await dialog(m);
    exportButton(tree).onClick(); await vi.waitFor(() => expect(launch).toHaveBeenCalled()); await new Promise(r => setTimeout(r, 0));
    expect(m.lastUsed()).toBeNull(); expect(close).not.toHaveBeenCalled();
  });
});

describe('Author, 14 Nov: a UI export carries into an agent export on another project (point 4)', () => {
  // The project open is the real one: timeline/runtime installRuntime on an AutosaveSession, the call editor.tsx makes when a project
  // opens; the Executor follows activeRuntime as in the tab. A reset added to that path fails this test.
  it('last-used from the dialog on project A, then project B opened and exportProject {}: range 1–3 s, 720p, 10 Mbps, export_<ms>', async () => {
    const target = { addEventListener: () => undefined, removeEventListener: () => undefined };
    vi.stubGlobal('document', { ...target, visibilityState: 'visible' }); vi.stubGlobal('window', target);
    try {
      const m = await fresh();
      const [{ installRuntime }, { AutosaveSession }, { Executor }, { emptyDocument }] = await Promise.all([import('../apps/web/src/timeline/runtime'),
        import('../apps/web/src/store/autosave'), import('../apps/web/src/agent/executor'), import('../apps/web/src/store/model')]);
      const rtStore = { row: async () => undefined, putRow: async () => undefined, library: async () => ({ assets: [], links: [] }) } as never;
      const open = (id: string) => installRuntime(new AutosaveSession({ save: async () => undefined, read: async () => undefined } as never, id, { ...emptyDocument(), duration: 5000 }), rtStore, id);
      const start = vi.fn((_o: unknown) => 'render_x'), data = new Map<string, string>();
      const ex = new Executor({ storage: { getItem: k => data.get(k) ?? null, setItem: (k, v) => { data.set(k, v); } }, exportDeps: async () => ({ store, start: start as never }), ui: () => ({ selection: [], playheadMs: 0 }) });
      const closeA = open('project-a'); m.rememberExport(last); closeA();
      const closeB = open('project-b');
      expect(await ex.execute({ type: 'call', callId: 'c1', executionKey: 'k1', toolName: 'exportProject', input: {} })).toMatchObject({ success: true, status: 'started' });
      const sent = start.mock.calls[0][0] as Sent & { doc: { duration: number } };
      expect(sent.doc.duration).toBe(5000); // project B's document
      expect(sent).toMatchObject({ range: { startS: 1, endS: 3 }, resolution: '720p', bitrate: 10e6, format: 'mp4', filename: expect.stringMatching(/^export_\d+$/) });
      closeB();
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('Author, 14 Nov: bitrate is lowered to the resolution cap (own choice, kept from W16)', () => {
  it('last-used 35 Mbps at original, then exportProject {resolution: "720p"} sends 15e6', async () => {
    const m = await fresh(); m.rememberExport({ ...last, resolution: 'original', bitrate: 35, preset: 'high-quality', range: undefined });
    expect(call(m, { resolution: '720p' }).sent.bitrate).toBe(15e6);
  });
  it('the clamped value is what is remembered next', async () => {
    const m = await fresh(); m.rememberExport({ ...last, resolution: 'original', bitrate: 35 });
    call(m, { resolution: '720p' });
    expect(m.lastUsed()?.bitrate).toBe(15);
  });
});
