// SPDX-License-Identifier: AGPL-3.0-only
// T16 W16 export range refusals (apps/web/src/export/prep.ts prepare(), errors.ts EXPORT_FAILURES).
// Equal endpoints use the composition guard, including the G-06 sample [n, n] that Lane R recorded as CLIENT_BUG.
// The W16 default for strictly inverted in-bounds ranges remains INVALID_RANGE (precondition / user_fixable).
import { describe, expect, it, vi } from 'vitest';

vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));

import { prepare } from '../apps/web/src/export/prep';
import { EXPORT_FAILURES, ExportError, classifyExportError } from '../apps/web/src/export/errors';
import { awaitExport, startExport } from '../apps/web/src/export/index';
import { emptyDocument } from '../apps/web/src/store/model';

const DIALOG_TEXT = 'The export time range is empty. Choose an end after the start.';
const doc = (ms: number) => ({ ...emptyDocument(), duration: ms });
const thrown = (fn: () => unknown) => { try { fn(); } catch (e) { return e as ExportError; } throw new Error('no throw'); };
const n = 541 / 60; // 9.016666666666667, the G-06 sample

describe('prepare(): equal endpoints are CLIENT_BUG, including bounds and the G-06 case', () => {
  for (const [t, ms] of [[n, 92_000], [0, 10_000], [10, 10_000], [2, 5000]] as const) {
    it(`[${t}, ${t}] on ${ms / 1000} s: CLIENT_BUG, system_error / our_bug, the detail names the range`, () => {
      const e = thrown(() => prepare(doc(ms), { startS: t, endS: t }));
      expect(e).toBeInstanceOf(ExportError);
      expect({ code: e.code, category: e.category, recovery: e.recovery }).toEqual({ code: 'CLIENT_BUG', category: 'system_error', recovery: 'our_bug' });
      expect(e.message).toBe(`Export range ${t}-${t}s is not inside the composition (0-${ms / 1000}s).`);
    });
  }
  it('the G-06 request gets the composition guard detail', () => {
    expect(thrown(() => prepare(doc(92_000), { startS: n, endS: n })).message).toBe('Export range 9.016666666666667-9.016666666666667s is not inside the composition (0-92s).');
  });
});

it('prepare(): a strictly inverted in-bounds range remains INVALID_RANGE', () => {
  const e = thrown(() => prepare(doc(10_000), { startS: 5, endS: 4 }));
  expect(e).toBeInstanceOf(ExportError);
  expect({ code: e.code, category: e.category, recovery: e.recovery }).toEqual({ code: 'INVALID_RANGE', category: 'precondition', recovery: 'user_fixable' });
  expect(e.message).toBe('Export range 5-4s holds no frames: the end must be after the start.');
});

describe('prepare(): a range outside the composition or not finite stays CLIENT_BUG with its text', () => {
  for (const [startS, endS] of [[-1, 2], [1, 5.5], [-2, -3], [7, 7], [6, 3], [NaN, 2], [1, NaN], [1, Infinity], [-Infinity, 1]] as const) {
    it(`[${startS}, ${endS}] on 5 s: CLIENT_BUG "… is not inside the composition (0-5s)."`, () => {
      const e = thrown(() => prepare(doc(5000), { startS, endS }));
      expect(e.code).toBe('CLIENT_BUG');
      expect(e.message).toBe(`Export range ${startS}-${endS}s is not inside the composition (0-5s).`);
    });
  }
  it('a range that holds frames still passes: [0, 5], [n, n + 1/60] on 92 s, and the end within the 0.01 ms tolerance', () => {
    expect(() => prepare(doc(5000), { startS: 0, endS: 5 })).not.toThrow();
    expect(() => prepare(doc(92_000), { startS: n, endS: n + 1 / 60 })).not.toThrow();
    expect(() => prepare(doc(5000), { startS: 1, endS: 5.000_005 })).not.toThrow();
  });
});

describe('classifyExportError: INVALID_RANGE is a row matched by code only', () => {
  it('the row: precondition / user_fixable, the dialog text, no text match', () => {
    const row = EXPORT_FAILURES.find(r => r.code === 'INVALID_RANGE');
    expect(row).toEqual({ code: 'INVALID_RANGE', category: 'precondition', kind: 'user_fixable', text: DIALOG_TEXT });
  });
  it('the inverted range classifies as INVALID_RANGE with the dialog text and the detail', () => {
    const e = thrown(() => prepare(doc(10_000), { startS: 3, endS: 2 }));
    expect(classifyExportError(e)).toEqual({ code: 'INVALID_RANGE', category: 'precondition', kind: 'user_fixable', message: DIALOG_TEXT, detail: 'Export range 3-2s holds no frames: the end must be after the start.' });
  });
  it('a text alone never classifies as INVALID_RANGE (no code: the text rows decide)', () => {
    expect(classifyExportError(new Error('Export range 3-2s holds no frames: the end must be after the start.')).code).not.toBe('INVALID_RANGE');
  });
});

describe('startExport with the G-06 range [n, n] (lane R G-06 run)', () => {
  it('the job ends failed with CLIENT_BUG and the composition guard detail', async () => {
    const id = startExport({ store: { putRow: async () => undefined } as never, doc: doc(92_000), title: 'G-06', range: { startS: n, endS: n } });
    const st = await awaitExport(id);
    expect(st.status).toBe('failed');
    expect(st.error).toMatchObject({ code: 'CLIENT_BUG', category: 'system_error', kind: 'our_bug', detail: 'Export range 9.016666666666667-9.016666666666667s is not inside the composition (0-92s).' });
  });
});
