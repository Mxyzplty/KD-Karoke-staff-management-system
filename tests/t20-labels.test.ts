// SPDX-License-Identifier: AGPL-3.0-only
// T20 slice 1, tool-call labels (plan §1 row 7; findings part 3 §43.5; gap G1). The words are Cutframe's own, in the shape of the
// tracked examples: a present-progressive running label, a past-tense done label with a count, and "Used <tool>" for a tool with no label.
import { describe, expect, it } from 'vitest';
import { addRow, doneLabel, runningLabel, type ToolRow } from '../apps/web/src/chat/labels';

const ok = { success: true };

describe('running and done labels (row 7)', () => {
  it('a running and a done label for each known tool; the done label counts the objects', () => {
    expect(runningLabel('deleteItems')).toBe('Deleting items');
    expect(runningLabel('splitItem')).toBe('Splitting item');
    expect(runningLabel('moveItem')).toBe('Moving item');
    expect(doneLabel('deleteItems', { itemIds: ['v1', 't1'] }, ok)).toBe('Deleted 2 items');
    expect(doneLabel('splitItem', { itemId: 'v1', timestampS: 2 }, ok)).toBe('Split 1 item');
    expect(doneLabel('moveItem', { itemId: 't1', to: 4 }, ok)).toBe('Moved 1 item');
  });

  it('three splitItem calls merge into one row with a count of 3', () => {
    let rows: ToolRow[] = [];
    for (const n of [1, 2, 3]) rows = addRow(rows, { callId: `s${n}`, tool: 'splitItem', input: { itemId: 'v1', timestampS: n }, result: ok });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ tool: 'splitItem', count: 3, label: 'Split 3 items', status: 'done' });
  });

  it('a tool with no label of its own shows "Used <tool>"', () => {
    expect(doneLabel('probeUnknownTool', {}, ok)).toBe('Used probeUnknownTool');
  });

  it('L4 (rows 7, 8): a merged row lists every call id', () => {
    let rows: ToolRow[] = [];
    for (const n of [1, 2, 3]) rows = addRow(rows, { callId: `s${n}`, tool: 'splitItem', input: { itemId: 'v1', timestampS: n }, result: ok });
    expect(rows[0]?.callIds).toEqual(['s1', 's2', 's3']);
    expect(rows).toHaveLength(1);
  });
});
