// SPDX-License-Identifier: AGPL-3.0-only
// T16 review round 1 for W8 (review of record: t16-review-r1-opus/review.md). Oracles:
//   "r1 F8"  = a WebM → MP4 fallback must not write MP4 bytes into a picked .webm file: the file the user saves carries the container
//              that is actually written, so the codec is negotiated before the picker opens (lane C, review round 1 fixes, item 1).
//   "r1 F10" = a double-click on Export starts one export and opens one picker (item 2).
//   "D26"    = the name rule, a T16 pick: a trailing extension that is one of our containers (.mp4, .webm) is dropped before the
//              final one is added; any other extension is kept.
// No DOM (no jsdom): the dialog is called as a function with a stubbed useState and its element tree is read (as t16-last-used).
// launchExport and chooseOutput are the real ones; only startExport is stubbed, so the handle the picker returns is what reaches it.
// Every test re-imports fresh modules: the dialog's busy guard is module state.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';

const start = vi.hoisted(() => vi.fn((_o: unknown) => 'render_1'));
const state = vi.hoisted(() => ({ over: {} as Record<string, unknown> }));
vi.mock('../apps/web/src/export', () => ({ startExport: start, awaitExport: () => new Promise(() => undefined), cancelExport: () => undefined }));
vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()),
  useState: (init: unknown) => [{ ...(typeof init === 'function' ? (init as () => object)() : init as object), ...state.over }, () => undefined] }));

const handle = { createWritable: async () => ({}) };
/** VideoEncoder.isConfigSupported answers false for codecs starting with `refuse`; every probed codec string is logged. */
function encoders(refuse: string[]) {
  const probes: string[] = [];
  vi.stubGlobal('VideoEncoder', { isConfigSupported: async (c: VideoEncoderConfig) => { probes.push(c.codec); return { supported: !refuse.some(p => c.codec.startsWith(p)), config: c }; } });
  return probes;
}
/** The save picker; node has no navigator.storage, so opfsHasRoom says no and the picker is asked (output.ts). */
function picker(answer: () => Promise<unknown> = async () => handle) {
  const f = vi.fn((_o: { suggestedName: string; types: unknown[] }) => answer());
  vi.stubGlobal('showSaveFilePicker', f);
  return f;
}
async function dialog(over: Record<string, unknown>) {
  vi.resetModules(); start.mockClear(); state.over = over;
  // trackExport arms the leave-page warning (window listeners); node has none.
  vi.stubGlobal('addEventListener', () => undefined); vi.stubGlobal('removeEventListener', () => undefined);
  const [{ ExportDialog }, { PICKER_TYPE_TABLE }] = await Promise.all([import('../apps/web/src/editor/export-dialog'), import('../apps/web/src/export/output')]);
  const close = vi.fn(), doc = { id: 'd', size: { width: 1920, height: 1080 }, duration: 10_000, fps: 30 };
  const tree = (ExportDialog as unknown as (p: unknown) => ReactElement)({ doc, title: 'T', close });
  const find = (n: unknown): ReactElement[] => {
    if (Array.isArray(n)) return n.flatMap(find);
    if (!n || typeof n !== 'object') return [];
    const e = n as ReactElement<{ children?: unknown; className?: string }>;
    return [...(e.type === 'button' && e.props.className === 'primary' ? [e] : []), ...find(e.props?.children)];
  };
  return { click: (find(tree)[0].props as { onClick: () => void }).onClick, close, types: PICKER_TYPE_TABLE };
}
const tick = () => new Promise(r => setTimeout(r, 0));
afterEach(() => { vi.unstubAllGlobals(); });

describe('r1 F8: the picker is offered the container that is actually written', () => {
  it('format webm, no VP9 or AV1 encoder: the picker gets "clip.mp4" with the MP4 type only, and that handle reaches the export', async () => {
    const probes = encoders(['vp09', 'av01']), pick = picker(), d = await dialog({ format: 'webm', filename: 'clip' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick).toHaveBeenCalledTimes(1);
    expect(pick.mock.calls[0][0]).toEqual({ suggestedName: 'clip.mp4', types: [d.types.mp4] });
    // Default settings: Instagram, 1080p (1920×1080 here), 20 Mb/s, 30 fps; VP9 is probed before AV1, as negotiateOutput does.
    expect(probes).toEqual(['vp09.00.41.08', 'av01.0.09M.08']);
    // The export still asks for WebM, so the pipeline's own negotiation writes the fallback messages (findings §7 step 3).
    expect(start.mock.calls[0][0]).toMatchObject({ format: 'webm', filename: 'clip', handle });
  });
  it('format webm, VP9 encodes: the picker gets "clip.webm" with the WebM type only, and AV1 is not probed', async () => {
    const probes = encoders([]), pick = picker(), d = await dialog({ format: 'webm', filename: 'clip' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0][0]).toEqual({ suggestedName: 'clip.webm', types: [d.types.webm] });
    expect(probes).toEqual(['vp09.00.41.08']);
  });
  it('format webm, only AV1 encodes: still "clip.webm"', async () => {
    encoders(['vp09']); const pick = picker(), d = await dialog({ format: 'webm', filename: 'clip' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0][0].suggestedName).toBe('clip.webm');
  });
  it('format mp4: no video encoder is probed before the picker', async () => {
    const probes = encoders([]), pick = picker(), d = await dialog({ format: 'mp4', filename: 'clip' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0][0]).toEqual({ suggestedName: 'clip.mp4', types: [d.types.mp4] });
    expect(probes).toEqual([]);
  });
  it('a typed "clip.mp4" with format webm (VP9 encodes) is offered as "clip.webm", and a typed "x.webm" that falls back as "x.mp4" (D26)', async () => {
    encoders([]); let pick = picker(), d = await dialog({ format: 'webm', filename: 'clip.mp4' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0][0].suggestedName).toBe('clip.webm');
    encoders(['vp09', 'av01']); pick = picker(); d = await dialog({ format: 'webm', filename: 'x.webm' });
    d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    expect(pick.mock.calls[0][0].suggestedName).toBe('x.mp4');
  });
});

describe('r1 F8 names (D26: a trailing .mp4 or .webm is dropped before the final extension)', () => {
  it('"x.webm" written as MP4 is x.mp4; "clip.mp4" written as WebM is clip.webm; the same extension is not doubled; case-insensitive', async () => {
    const { exportFilename } = await import('../apps/web/src/export/pipeline');
    expect(exportFilename('x.webm', undefined, 'mp4')).toBe('x.mp4');
    expect(exportFilename('clip.mp4', undefined, 'webm')).toBe('clip.webm');
    expect(exportFilename('clip.webm', undefined, 'webm')).toBe('clip.webm');
    expect(exportFilename('clip.mp4', undefined, 'mp4')).toBe('clip.mp4');
    expect(exportFilename('X.WEBM', undefined, 'mp4')).toBe('X.mp4');
  });
  it('another extension is part of the name and kept: "a.mov" → a.mov.mp4; only the last extension is dropped: "a.mp4.webm" → a.mp4.mp4', async () => {
    const { exportFilename } = await import('../apps/web/src/export/pipeline');
    expect(exportFilename('a.mov', undefined, 'mp4')).toBe('a.mov.mp4');
    expect(exportFilename('a.mp4.webm', undefined, 'mp4')).toBe('a.mp4.mp4');
  });
});

describe('r1 F8 finalContainer (webm.ts): the container negotiateOutput will write', () => {
  const target = { width: 1920, height: 1080, fps: 30, bitrate: 20e6 };
  it('mp4 is mp4, with no probe', async () => {
    const { finalContainer } = await import('../apps/web/src/export/webm'), probe = vi.fn(async () => true);
    expect(await finalContainer('mp4', target, probe)).toBe('mp4');
    expect(probe).not.toHaveBeenCalled();
  });
  it('webm: webm when VP9 or AV1 encodes at the real settings, else mp4; a probe that throws counts as no', async () => {
    const { finalContainer } = await import('../apps/web/src/export/webm');
    expect(await finalContainer('webm', target, async c => c.codec.startsWith('vp09'))).toBe('webm');
    expect(await finalContainer('webm', target, async c => c.codec.startsWith('av01'))).toBe('webm');
    expect(await finalContainer('webm', target, async () => false)).toBe('mp4');
    expect(await finalContainer('webm', target, async () => { throw new Error('probe failed'); })).toBe('mp4');
  });
  it('agrees with negotiateOutput on every probe outcome (the same configs, in the same order)', async () => {
    const { finalContainer, negotiateOutput } = await import('../apps/web/src/export/webm');
    for (const ok of [['vp09'], ['av01'], [], ['vp09', 'av01']]) {
      const seen: VideoEncoderConfig[][] = [[], []];
      const probe = (i: number) => async (c: VideoEncoderConfig) => { seen[i].push(c); return ok.some(p => c.codec.startsWith(p)) || c.codec.startsWith('avc'); };
      const container = await finalContainer('webm', target, probe(0)), n = await negotiateOutput('webm', target, probe(1));
      expect(container, ok.join()).toBe(n.container);
      expect(seen[0], ok.join()).toEqual(seen[1].filter(c => !c.codec.startsWith('avc')));
    }
  });
});

describe('r1 F10: a double-click on Export starts one export', () => {
  it('two clicks before the picker answers open one picker and start one export', async () => {
    encoders([]); let answer!: (h: unknown) => void;
    const pick = picker(() => new Promise(r => { answer = r; })), d = await dialog({ format: 'mp4', filename: 'clip' });
    d.click(); d.click(); await vi.waitFor(() => expect(pick).toHaveBeenCalled()); await tick();
    expect(pick).toHaveBeenCalledTimes(1);
    answer(handle); await vi.waitFor(() => expect(start).toHaveBeenCalled()); await tick();
    expect(start).toHaveBeenCalledTimes(1);
    expect(d.close).toHaveBeenCalledTimes(1);
  });
  it('with room (no picker): two clicks start one export', async () => {
    encoders([]); vi.stubGlobal('showSaveFilePicker', undefined); const d = await dialog({ format: 'webm', filename: 'clip' });
    d.click(); d.click(); await vi.waitFor(() => expect(start).toHaveBeenCalled()); await tick();
    expect(start).toHaveBeenCalledTimes(1);
  });
  it('after the picker is cancelled the dialog stays open and the next click opens the picker again', async () => {
    encoders([]); const pick = picker(async () => { throw Object.assign(new Error('cancelled'), { name: 'AbortError' }); });
    const d = await dialog({ format: 'mp4', filename: 'clip' });
    d.click(); await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(1)); await tick();
    expect(start).not.toHaveBeenCalled(); expect(d.close).not.toHaveBeenCalled();
    d.click(); await vi.waitFor(() => expect(pick).toHaveBeenCalledTimes(2));
  });
});
