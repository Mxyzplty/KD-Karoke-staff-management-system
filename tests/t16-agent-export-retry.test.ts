// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16: an agent export's failure dialog retry (apps/web/src/agent/export.ts exportProject → deps.track's retry).
// Oracle: "Xapp client (lane A pick 2, 15 Nov 08:21)" = an agent-started failure reaches the same failure dialog; its "Save to a file"
// depends only on the code, canRetry and the picker, so an agent export has a retry as a UI export has. Ours: the retry runs the same
// export again (same settings, range and document) through launchExport with the save picker forced, as the UI's retry does
// (editor/export-job.tsx launchExport). The dialog's button rule is W10's (t16-failure-dialog-xapp.test.ts) and is not retested here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const job = vi.hoisted(() => ({ launchExport: vi.fn(async () => true) }));
vi.mock('../apps/web/src/editor/export-job', () => job);
// finalContainer's probes stubbed: by default each container encodes (the requested one is final).
const probe = vi.hoisted(() => ({ finalContainer: vi.fn(async (c: string) => c) }));
vi.mock('../apps/web/src/export/webm', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/webm')>()), finalContainer: probe.finalContainer }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { exportProject } from '../apps/web/src/agent/export';
import { rememberExport } from '../apps/web/src/export/last-used';
import { emptyDocument } from '../apps/web/src/store/model';

const store = { putRow: async () => undefined } as never;
let seq = 0;
type Retry = (() => void) | undefined;
/** exportProject with a fake start and a fake track that keeps the retry it is given. */
function call(input: Record<string, unknown>, ms = 10_000) {
  const doc = { ...emptyDocument(), id: `retry-doc-${++seq}`, duration: ms };
  const start = vi.fn((_o: unknown) => `render_${++seq}`), retries: Retry[] = [];
  const track = vi.fn((_title: string, retry?: () => void) => { retries.push(retry); return { progress: () => undefined, start: () => undefined }; });
  const r = exportProject({ doc: doc as never, store, start: start as never, track: track as never }, input);
  return { r, doc, start, track, retry: retries[0], sent: start.mock.calls[0]?.[0] as Record<string, unknown> };
}
const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => { job.launchExport.mockClear(); probe.finalContainer.mockReset(); probe.finalContainer.mockImplementation(async (c: string) => c); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Xapp client (lane A pick 2): an agent export has a retry, the same export again with the save picker forced', () => {
  it('the job UI is given a retry (a function), so the dialog can offer "Save to a file"', () => {
    const { r, retry } = call({ filename: 'clip' });
    expect(r).toMatchObject({ success: true, status: 'started' });
    expect(typeof retry).toBe('function');
  });
  it('the retry runs launchExport once, force true, with the same settings, range and document the agent export was started with', async () => {
    rememberExport({ resolution: '720p', format: 'mp4', filename: '', bitrate: 10, preset: 'balanced', range: { startS: 1, endS: 4 } });
    const { retry, sent, doc } = call({ filename: 'clip', resolution: '1080p' });
    expect(job.launchExport).not.toHaveBeenCalled();
    retry!(); await flush();
    expect(job.launchExport).toHaveBeenCalledTimes(1);
    const [options, out] = job.launchExport.mock.calls[0] as unknown as [Record<string, unknown>, { force?: boolean; suggestedName: string }];
    expect(options).toMatchObject({ store, doc, title: 'clip', filename: 'clip', format: 'mp4', resolution: '1080p', range: { startS: 1, endS: 4 } });
    expect(options.bitrate).toBe(sent.bitrate);
    expect(options.doc).toBe(doc);
    expect(out).toMatchObject({ force: true, suggestedName: 'clip.mp4' });
  });
  it('a WebM agent export retries as WebM, the picker named <base>.webm', async () => {
    const { retry } = call({ filename: 'cut', format: 'webm' });
    retry!(); await flush();
    const [options, out] = job.launchExport.mock.calls[0] as unknown as [Record<string, unknown>, { suggestedName: string }];
    expect(options).toMatchObject({ format: 'webm', filename: 'cut' }); expect(out.suggestedName).toBe('cut.webm');
  });
  it('review r3 R3-2: a WebM retry whose encoders fall back to MP4 names the picker <base>.mp4, as the UI does (finalContainer before the picker)', async () => {
    probe.finalContainer.mockImplementation(async () => 'mp4');
    const { retry, sent } = call({ filename: 'cut', format: 'webm', resolution: '720p' });
    retry!(); await flush();
    const [options, out] = job.launchExport.mock.calls[0] as unknown as [Record<string, unknown>, { suggestedName: string }];
    expect(out.suggestedName).toBe('cut.mp4');
    // The export still asks for WebM; its own negotiation reports the fallback (export-dialog.tsx, r1 F8).
    expect(options.format).toBe('webm');
    // emptyDocument is 1080×1920, so 720p is 720×1280.
    expect(probe.finalContainer).toHaveBeenCalledWith('webm', expect.objectContaining({ width: 720, height: 1280, fps: 30, bitrate: sent.bitrate }));
  });
  it('a generated export_<ms> name is retried under that same name', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(4321);
    rememberExport({ resolution: 'original', format: 'mp4', filename: '', bitrate: 20, preset: 'balanced' });
    const { retry, sent } = call({});
    retry!(); await flush();
    expect((job.launchExport.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ filename: sent.filename, title: sent.title });
  });
  it('no retry runs until the dialog calls it, and the started export itself never forces the picker', () => {
    const { sent } = call({ filename: 'clip' });
    expect(job.launchExport).not.toHaveBeenCalled();
    expect(sent).not.toHaveProperty('handle');
  });
});
