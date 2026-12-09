// SPDX-License-Identifier: AGPL-3.0-only
// T16 W5 startExport writes the Library → Exports record (apps/web/src/export/index.ts), without a browser: runExport and the integrity
// check are stubbed, so only the wiring is under test. Oracles:
//   "written-spec oracle" = ticket l.185: every export is recorded in Library → Exports (T01)
//   "provisional"         = a T16 choice: the record is written before the status turns 'completed'; a failed write never fails the export
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', () => ({ runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { awaitExport, getExportStatus, startExport } from '../apps/web/src/export/index';

const result = { blob: new Blob([new Uint8Array(2048)]), filename: 'Cut.mp4', frames: 60, fps: 30, size: { width: 1280, height: 720 }, codec: 'avc1.640028', messages: [] };
const doc = { id: 'doc1' } as never;

beforeEach(() => { run.mockReset(); run.mockResolvedValue(result); vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test'); });
afterEach(() => { vi.restoreAllMocks(); });

describe('B7 / R1 startExport records the finished export (written-spec oracle: ticket l.185)', () => {
  it('writes one "export:<render id>" row to the settings table, still "rendering" while it is written, then completes', async () => {
    const seen: { table: string; row: any; status: string }[] = [];
    let id = '';
    const store = { putRow: async (table: string, row: unknown) => { seen.push({ table, row, status: getExportStatus(id).status }); } };
    id = startExport({ store, doc, title: 'Summer Cut' } as never);
    const st = await awaitExport(id);
    expect(st.status).toBe('completed'); expect(st.downloadUrl).toBe('blob:test');
    expect(seen).toHaveLength(1);
    expect(seen[0].table).toBe('settings'); expect(seen[0].status).toBe('rendering');
    expect(seen[0].row).toMatchObject({ id: `export:${id}`, renderId: id, projectId: 'doc1', title: 'Summer Cut', filename: 'Cut.mp4', bytes: 2048, frames: 60, fps: 30, durationS: 2, width: 1280, height: 720, codec: 'avc1.640028' });
  });
  it('uses the given project key as the project id, and an empty title when none is given', async () => {
    const rows: any[] = [], store = { putRow: async (_t: string, row: unknown) => { rows.push(row); } };
    await awaitExport(startExport({ store, doc, projectKey: 'key-9' } as never));
    expect(rows[0]).toMatchObject({ projectId: 'key-9', title: '' });
  });
  it('a failing record write is caught: the export still completes and the failure is logged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const st = await awaitExport(startExport({ store: { putRow: async () => { throw new Error('disk full'); } }, doc, projectKey: 'k-fail' } as never));
    expect(st.status).toBe('completed'); expect(st.downloadUrl).toBe('blob:test'); expect(st.error).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1); expect(String(warn.mock.calls[0][0])).toContain('Export record not saved');
  });
  it('a failed export writes no record', async () => {
    run.mockRejectedValue(new Error('boom'));
    const rows: unknown[] = [];
    const st = await awaitExport(startExport({ store: { putRow: async (_t: string, r: unknown) => { rows.push(r); } }, doc, projectKey: 'k-bad' } as never));
    expect(st.status).toBe('failed'); expect(rows).toEqual([]);
  });
});
