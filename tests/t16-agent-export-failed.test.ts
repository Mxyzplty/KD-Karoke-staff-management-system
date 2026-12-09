// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16: the failed getExportStatus row of an agent export (apps/web/src/agent/export.ts exportStatus, export/index.ts job state).
// Oracle: "Xapp client (lane R, C l.11464; lane A 15 Nov 07:58)" = a failed agent export posts the original error.message cut to 500
// characters, or "Unknown error" when there is none; no code, no remedy. The rest of the failed row is D26 (t16-agent-export.test.ts).
// The literals are typed here. A cancel keeps its own text (lane A ruling, 14 Nov: "Export cancelled").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', async importOriginal => ({ ...(await importOriginal<typeof import('../apps/web/src/export/pipeline')>()), runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { exportProject, exportStatus } from '../apps/web/src/agent/export';
import { awaitExport, cancelExport } from '../apps/web/src/export/index';
import { ExportError } from '../apps/web/src/export/errors';

const store = { putRow: async () => undefined } as never;
let seq = 0;
const mkDoc = () => ({ id: `failed-doc-${++seq}` }) as never;
const flush = () => new Promise(r => setTimeout(r, 0));
/** The failed row's error after the render rejects with `thrown`. */
async function failedWith(thrown: unknown) {
  run.mockImplementation(async () => { throw thrown; });
  const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
  await awaitExport(renderId); await flush();
  return exportStatus({ renderId }) as unknown as Record<string, unknown>;
}

beforeEach(() => { run.mockReset(); vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:failed'); });
afterEach(() => { vi.restoreAllMocks(); });

describe('Xapp client (C l.11464): a failed agent export posts the original error.message, cut to 500, else "Unknown error"', () => {
  it('an ExportError: its own message ("encoder died"), not the failure dialog text; no code key', async () => {
    const st = await failedWith(new ExportError('ENCODE_ERROR', 'encoder died'));
    expect(st).toMatchObject({ success: true, status: 'failed', error: 'encoder died' });
    expect(st).not.toHaveProperty('code');
  });
  it('a plain Error: its message as is', async () => {
    expect((await failedWith(new TypeError('x.draw is not a function'))).error).toBe('x.draw is not a function');
  });
  it('a 600-character message: its first 500 characters', async () => {
    const text = `${'a'.repeat(499)}bc${'d'.repeat(99)}`;
    expect((await failedWith(new Error(text))).error).toBe(`${'a'.repeat(499)}b`);
  });
  it('exactly 500 characters: unchanged', async () => {
    expect((await failedWith(new Error('e'.repeat(500)))).error).toBe('e'.repeat(500));
  });
  for (const [name, thrown] of [['an empty message', new Error('')], ['a thrown string', 'boom'], ['a thrown object without message', {}], ['undefined', undefined], ['a non-string message', { message: 42 }]] as const) {
    it(`${name}: "Unknown error"`, async () => {
      expect((await failedWith(thrown)).error).toBe('Unknown error');
    });
  }
  it('a cancel keeps "Export cancelled" (lane A ruling, 14 Nov), not the abort reason\'s message', async () => {
    run.mockImplementation((o: { signal: AbortSignal }) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted')))));
    const { renderId } = exportProject({ doc: mkDoc(), store }, {}) as unknown as { renderId: string };
    cancelExport(renderId); await awaitExport(renderId); await flush();
    expect(exportStatus({ renderId })).toMatchObject({ status: 'failed', error: 'Export cancelled' });
  });
});
