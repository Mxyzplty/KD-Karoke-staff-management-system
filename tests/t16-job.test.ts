// SPDX-License-Identifier: AGPL-3.0-only
// T16 W5 export job texts and records (apps/web/src/export/job.ts), the parts that need no browser. Each test starts with its plan row id
// and names its oracle:
//   "written-spec oracle" = a string or rule in findings §7 l.120 (steps), part 3 §45.6 l.322 (top bar), part 3 §44.8 l.258 (success modal),
//                           ticket l.177-187, typed here as a literal
//   "formula oracle"      = a number computed here by hand (MiB = bytes ÷ 2^20, tenths rounded), not read back from the code
//   "provisional"         = a T16 choice that is not Xapp parity (the "m:ss left" ETA form, the record fields)
// The success modal and the top bar markup are tests/t16-job-ui.test.ts; startExport's record is tests/t16-job-record.test.ts; the running
// editor is tests/ui/t16-runtime.spec.ts.
import { describe, expect, it } from 'vitest';
import type { ExportResult, Progress } from '../apps/web/src/export/pipeline';
import { STEP_LABELS, durationLabel, etaLabel, exportRecord, exportSteps, listExports, recordExport, sizeLabel, stepStates, topBarLabel, userMessages } from '../apps/web/src/export/job';
import { OPUS_MESSAGE } from '../apps/web/src/export/probe';
import { isSinkMessage, openSink } from '../apps/web/src/export/sinks';
import type { ExportRecord, StepId } from '../apps/web/src/export/job';

const progress = (phase: Progress['phase'], percent: number, etaMs: number | null = null): Progress => ({ phase, frame: 1, frames: 10, percent, elapsedMs: 1000, etaMs, fps: 30 });

describe('B8 / A12 durationLabel (formula oracle: m:ss.d, tenths rounded, carry into the seconds; part 3 §44.8)', () => {
  it('rounds the tenths and carries instead of printing ".10"', () => {
    expect(durationLabel(4.96)).toBe('0:05.0');   // 49.6 tenths -> 50 -> 5.0 s
    expect(durationLabel(59.96)).toBe('1:00.0');  // 599.6 -> 600 -> 1 min
    expect(durationLabel(0.95)).toBe('0:01.0');   // 9.5 -> 10, not "0:00.10"
    expect(durationLabel(65.04)).toBe('1:05.0');  // 650.4 -> 650
    expect(durationLabel(9.99)).toBe('0:10.0');   // 99.9 -> 100
  });
  it('plain values keep their tenth and a leading zero in the seconds', () => {
    expect(durationLabel(0)).toBe('0:00.0');
    expect(durationLabel(4.04)).toBe('0:04.0');
    expect(durationLabel(4.1)).toBe('0:04.1');
    expect(durationLabel(125.3)).toBe('2:05.3');
    expect(durationLabel(20)).toBe('0:20.0');
    expect(durationLabel(600)).toBe('10:00.0');
  });
});

describe('B7 / A12 sizeLabel (formula oracle: MiB, one decimal, labelled "MB"; part 3 §44.8)', () => {
  it('divides by 2^20 and prints one decimal', () => {
    expect(sizeLabel(1048576)).toBe('1.0 MB');
    expect(sizeLabel(5_000_000)).toBe('4.8 MB');    // 4.768 MiB
    expect(sizeLabel(1_000_000)).toBe('1.0 MB');    // 0.954 MiB
    expect(sizeLabel(1572864)).toBe('1.5 MB');
    expect(sizeLabel(10 * 2 ** 20)).toBe('10.0 MB');
    expect(sizeLabel(52_428_800)).toBe('50.0 MB');
    expect(sizeLabel(0)).toBe('0.0 MB');
  });
});

describe('B8 exportSteps (written-spec oracle: findings §7 l.120 order; ticket l.184 cloud step only with cloud sync)', () => {
  const labels = (ids: StepId[]) => ids.map(id => STEP_LABELS[id]);
  it('cloud sync off: Load fonts, Download assets, Render motion graphics, Mix audio, Encode video', () => {
    expect(labels(exportSteps(false))).toEqual(['Load fonts', 'Download assets', 'Render motion graphics', 'Mix audio', 'Encode video']);
  });
  it('cloud sync on: the same five, then Upload to cloud', () => {
    expect(labels(exportSteps(true))).toEqual(['Load fonts', 'Download assets', 'Render motion graphics', 'Mix audio', 'Encode video', 'Upload to cloud']);
  });
  it('no "Upload to cloud" anywhere when sync is off', () => {
    expect(labels(exportSteps(false))).not.toContain('Upload to cloud');
  });
});

describe('B8 stepStates (provisional: Cutframe renders, mixes and encodes in one frame loop, so those three run together until finalize)', () => {
  const off = exportSteps(false), on = exportSteps(true);
  it('before the first progress event only Load fonts is active', () => {
    expect(stepStates(off, null, false)).toEqual({ fonts: 'active', assets: 'pending', graphics: 'pending', audio: 'pending', encode: 'pending' });
  });
  it('while rendering: fonts and assets done, graphics, audio and encode active', () => {
    expect(stepStates(off, progress('render', 40), false)).toEqual({ fonts: 'done', assets: 'done', graphics: 'active', audio: 'active', encode: 'active' });
  });
  it('while remuxing: the same as rendering', () => {
    expect(stepStates(off, progress('remux', 40), false)).toEqual({ fonts: 'done', assets: 'done', graphics: 'active', audio: 'active', encode: 'active' });
  });
  it('at finalize only Encode video is still active', () => {
    expect(stepStates(off, progress('finalize', 100), false)).toEqual({ fonts: 'done', assets: 'done', graphics: 'done', audio: 'done', encode: 'active' });
  });
  it('finished: every step done, null progress or not', () => {
    const all = { fonts: 'done', assets: 'done', graphics: 'done', audio: 'done', encode: 'done' };
    expect(stepStates(off, progress('finalize', 100), true)).toEqual(all);
    expect(stepStates(off, null, true)).toEqual(all);
  });
  it('with cloud sync the upload step stays pending until the job is finished', () => {
    expect(stepStates(on, null, false).upload).toBe('pending');
    expect(stepStates(on, progress('render', 40), false).upload).toBe('pending');
    expect(stepStates(on, progress('finalize', 100), false).upload).toBe('pending');
    expect(stepStates(on, progress('finalize', 100), true).upload).toBe('done');
  });
  it('the result has exactly the steps asked for', () => {
    expect(Object.keys(stepStates(off, null, false))).toEqual(['fonts', 'assets', 'graphics', 'audio', 'encode']);
    expect(Object.keys(stepStates(on, null, false))).toEqual(['fonts', 'assets', 'graphics', 'audio', 'encode', 'upload']);
  });
});

describe('B6 topBarLabel (written-spec oracle: part 3 §45.6 "Exporting N %"; whole percent rounded down)', () => {
  it('reads "Exporting N %" with a space before the percent sign', () => {
    expect(topBarLabel(null)).toBe('Exporting 0 %');
    expect(topBarLabel(progress('render', 0))).toBe('Exporting 0 %');
    expect(topBarLabel(progress('render', 37))).toBe('Exporting 37 %');
  });
  it('floors: 37.9 shows 37, 99.9 shows 99, only 100 shows 100', () => {
    expect(topBarLabel(progress('render', 37.9))).toBe('Exporting 37 %');
    expect(topBarLabel(progress('render', 99.9))).toBe('Exporting 99 %');
    expect(topBarLabel(progress('finalize', 100))).toBe('Exporting 100 %');
  });
});

describe('B8 etaLabel (provisional: "m:ss left"; null until the pipeline has an ETA)', () => {
  it('is null without progress or without an ETA', () => {
    expect(etaLabel(null)).toBeNull();
    expect(etaLabel(progress('render', 0, null))).toBeNull();
  });
  it('rounds up to whole seconds and pads the seconds to two digits', () => {
    expect(etaLabel(progress('render', 10, 0))).toBe('0:00 left');
    expect(etaLabel(progress('render', 10, 1))).toBe('0:01 left');
    expect(etaLabel(progress('render', 10, 59_000))).toBe('0:59 left');
    expect(etaLabel(progress('render', 10, 59_001))).toBe('1:00 left');
    expect(etaLabel(progress('render', 10, 125_000))).toBe('2:05 left');
    expect(etaLabel(progress('render', 10, 3_600_000))).toBe('60:00 left');
  });
});

describe('B7 / R1 exportRecord (provisional: the Library → Exports row fields, ticket l.185)', () => {
  const result = { blob: new Blob([new Uint8Array(1000)]), filename: 'Summer Cut.mp4', frames: 90, fps: 30, size: { width: 1920, height: 1080 }, codec: 'avc1.640028' } as unknown as ExportResult;
  const at = new Date(Date.UTC(2026, 10, 14, 2, 58, 0));
  it('copies the result into one flat row keyed "export:<render id>"', () => {
    expect(exportRecord('render_abc', 'proj1', 'Summer Cut', result, at)).toEqual({
      id: 'export:render_abc', renderId: 'render_abc', projectId: 'proj1', title: 'Summer Cut', filename: 'Summer Cut.mp4', bytes: 1000, frames: 90, fps: 30,
      durationS: 3, width: 1920, height: 1080, codec: 'avc1.640028', created_at: '2026-11-14T02:58:00.000Z',
    });
  });
  it('the duration is frames ÷ fps (63 frames at 30 fps = 2.1 s)', () => {
    expect(exportRecord('r', 'p', 't', { ...result, frames: 63 } as ExportResult, at).durationS).toBe(2.1);
  });
  it('recordExport puts the row in the "settings" table', async () => {
    const calls: [string, unknown][] = [], rec = exportRecord('r1', 'p', 't', result, at);
    await recordExport({ putRow: async (table: string, row: unknown) => { calls.push([table, row]); } } as never, rec);
    expect(calls).toEqual([['settings', rec]]);
  });
});

describe('B7 / R1 listExports (provisional: only "export:" rows of the settings table, newest first)', () => {
  const row = (renderId: string, created_at: string): ExportRecord => ({
    id: `export:${renderId}`, renderId, projectId: 'p', title: 't', filename: `${renderId}.mp4`, bytes: 1, frames: 1, fps: 30, durationS: 0, width: 1, height: 1, codec: 'c', created_at,
  });
  // As IndexedDB: string keys inside the bounds, both ends included. The table also holds chat files, so reading all of it is refused.
  const store = (rows: unknown[]) => ({
    rows: async () => { throw new Error('the whole settings table was read'); },
    rowsIn: async (table: string, lower: string, upper: string) => {
      expect(table).toBe('settings');
      return (rows as { id?: unknown }[]).filter(({ id }) => typeof id === 'string' && id >= lower && id <= upper);
    },
  }) as never;
  it('keeps only export rows and orders them newest first', async () => {
    const rows = [row('old', '2026-11-13T10:00:00.000Z'), { id: 'journal:x', created_at: '2026-11-14T00:00:00.000Z' }, row('new', '2026-11-14T09:00:00.000Z'), { id: 7 }, { theme: 'dark' }, row('mid', '2026-11-14T01:00:00.000Z')];
    expect((await listExports(store(rows))).map(r => r.renderId)).toEqual(['new', 'mid', 'old']);
  });
  it('an empty or export-free table gives an empty list', async () => {
    expect(await listExports(store([]))).toEqual([]);
    expect(await listExports(store([{ id: 'journal:1' }]))).toEqual([]);
  });
});

describe('B10 sink lines stay out of the success modal (provisional: lane C ruling, the destination line is an internal storage name)', () => {
  const SINK = [
    'Writing to My Cut.mp4.', 'Writing to the chosen file.', 'Writing to browser storage (export-1794614989529.mp4).',
    'Browser storage has 12 MiB free, under 2.5 × the 40 MiB estimate: building the file in memory.', 'Building the file in memory.',
  ];
  const KEEP = [
    OPUS_MESSAGE, 'H.264 High is not supported by this browser at 1920×1080, 30 fps, 20 Mb/s; trying the next profile.',
    'Trims of a, b were clamped into their source before the export.',
  ];
  it('isSinkMessage recognises each of the four sink lines (five texts) and none of the other messages', () => {
    for (const m of SINK) expect(isSinkMessage(m), m).toBe(true);
    for (const m of KEEP) expect(isSinkMessage(m), m).toBe(false);
  });
  it('userMessages drops the sink lines, keeps the others in order, and does not change its input', () => {
    const all = [SINK[2], KEEP[1], KEEP[0], SINK[4], KEEP[2]], before = [...all];
    expect(userMessages(all)).toEqual([KEEP[1], KEEP[0], KEEP[2]]);
    expect(all).toEqual(before);
    expect(userMessages(SINK)).toEqual([]); expect(userMessages([])).toEqual([]);
  });
  it('a message that only mentions a sink phrase later in the text is kept (the match is at the start)', () => {
    expect(isSinkMessage('The export was Writing to a file')).toBe(false);
    expect(isSinkMessage('Check that Browser storage has room.')).toBe(false);
  });
  it('wiring: the messages openSink really produces on the memory paths are recognised', async () => {
    const memory = await openSink({ estimate: 1000, storage: async () => ({ quota: 10 ** 12, usage: 0 }) });
    expect(memory.message).toBe('Building the file in memory.'); expect(isSinkMessage(memory.message)).toBe(true);
  });
});
