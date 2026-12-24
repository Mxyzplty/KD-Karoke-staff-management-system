// SPDX-License-Identifier: AGPL-3.0-only
// T16a: runExport (export/pipeline.ts) hands its abort signal to ExportDecoders, so a cancel ends the wait before a load retry
// (export/decoders.ts). t16a-decoders.test.ts stubs the pipeline, so it cannot show this. The stubs are the ones of t16-o10-redraw.test.ts
// that runExport needs to get as far as its decoders; the stub decoders keep their arguments and stop the run there.
import { expect, it, vi } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { runExport } from '../apps/web/src/export/pipeline';

const h = vi.hoisted(() => ({ args: [] as unknown[][], stop: new Error('stopped at the decoders') }));
vi.mock('../apps/web/src/text/fonts', () => ({ loadTextFonts: async () => [] }));
vi.mock('../apps/web/src/captions/fonts', () => ({ loadCaptionFonts: async () => [] }));
vi.mock('../apps/web/src/export/prep', async orig => ({
  ...await orig<object>(),
  prepare: (doc: unknown) => ({ doc, plan: { first: 0, count: 1, fps: 10 }, repaired: [] }),
  precheck: async () => new Map(),
  outputSize: () => ({ width: 2, height: 2 }),
}));
vi.mock('../apps/web/src/export/audio', async orig => ({ ...await orig<object>(), hasAudioStream: () => false }));
vi.mock('../apps/web/src/export/webm', async orig => ({ ...await orig<object>(), negotiateOutput: async () => ({ container: 'mp4', messages: [] }) }));
vi.mock('../apps/web/src/export/decoders', async orig => ({
  ...await orig<object>(),
  ExportDecoders: class { constructor(...args: unknown[]) { h.args.push(args); throw h.stop; } },
}));

it('T16a: runExport passes its abort signal to the export decoders', async () => {
  const { signal } = new AbortController();
  await expect(runExport({ store: {} as never, doc: { items: [] } as unknown as ProjectDocument, remux: false, signal })).rejects.toBe(h.stop);
  expect(h.args).toHaveLength(1);
  expect(h.args[0][2]).toBe(signal);
});
