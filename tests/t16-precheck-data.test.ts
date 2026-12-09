// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 A and B: the precheck carries the assets it names as data (apps/web/src/export/prep.ts precheck), and the classified failure
// keeps that data (apps/web/src/export/errors.ts classifyExportError), so the relink dialog (A) gets the asset ids and the uploading
// notice (B) an exact count. The texts stay as they were. Oracles:
//   "lane C ruling (W10 A/B)" = MISSING_LOCAL_FILES gets { assetIds, names }, ASSETS_STILL_UPLOADING { names }, one entry per asset;
//                               ExportFailure.data is set only when the error has data.
import { describe, expect, it } from 'vitest';
import type { ProjectDocument } from '../apps/web/src/store/model';
import { precheck } from '../apps/web/src/export/prep';
import { classifyExportError, ExportError } from '../apps/web/src/export/errors';

const clip = (id: string, assetId: string) => ({ id, type: 'video', trackId: 'v1', display: { from: 0, to: 5000 }, trim: { from: 0, to: 5000 }, sourceDuration: 5000, details: { name: id }, metadata: { assetId } });
const doc = (items: unknown[]) => ({
  schemaVersion: 4, rev: 0, groups: {}, duration: 5000, fps: 30, size: { width: 640, height: 360 }, background: { type: 'color', value: 'transparent' },
  transitions: [], markers: [], tracks: [{ id: 'v1', kind: 'video', name: 'v1', muted: false, solo: false, locked: false, hidden: false, volume: 1 }],
  layerOrder: [{ type: 'track', id: 'v1' }], items,
}) as unknown as ProjectDocument;
const asset = (id: string, name: string, processing_status = 'ready') => ({ id, name, processing_status });
const store = (assets: ReturnType<typeof asset>[], missing: string[] = []) => ({
  library: async () => ({ assets }),
  media: { read: async (id: string) => { if (missing.includes(id)) throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); return new Blob(); } },
}) as never;
const failOf = (s: never, d: ProjectDocument) => precheck(s, d).then(() => { throw new Error('passed'); }, e => e as ExportError);

describe('the precheck data (lane C ruling, W10 A/B)', () => {
  it('MISSING_LOCAL_FILES: { assetIds, names }, one per missing asset, in the order used; the text is unchanged', async () => {
    const e = await failOf(store([asset('a1', 'Intro.mp4'), asset('a2', 'b, final.mov'), asset('a3', 'ok.png')], ['a2', 'a1']), doc([clip('x', 'a1'), clip('y', 'a2'), clip('z', 'a3'), clip('w', 'a1')]));
    expect(e.code).toBe('MISSING_LOCAL_FILES');
    expect(e.data).toEqual({ assetIds: ['a1', 'a2'], names: ['Intro.mp4', 'b, final.mov'] });
    expect(e.detail).toBe("MISSING_LOCAL_FILES: Intro.mp4, b, final.mov aren't on this device — re-add them and export again.");
  });
  it('ASSETS_STILL_UPLOADING: { names }, one per uploading asset (two assets with one name count twice); the text is unchanged', async () => {
    const e = await failOf(store([asset('a1', 'same.mp4', 'uploading'), asset('a2', 'same.mp4', 'uploading'), asset('a3', 'c.png', 'uploading')]), doc([clip('x', 'a1'), clip('y', 'a2'), clip('z', 'a3')]));
    expect(e.code).toBe('ASSETS_STILL_UPLOADING');
    expect(e.data).toEqual({ names: ['same.mp4', 'same.mp4', 'c.png'] });
    expect(e.detail).toBe('SYNCING_ASSETS: same.mp4, c.png');
  });
});

describe('classifyExportError keeps the data (lane C ruling, W10 A/B)', () => {
  it('an ExportError with data: the failure carries it', () => {
    expect(classifyExportError(new ExportError('ASSETS_STILL_UPLOADING', 'SYNCING_ASSETS: a', { names: ['a'] })).data).toEqual({ names: ['a'] });
  });
  it('without data: no data key, so the failure is as before', () => {
    expect('data' in classifyExportError(new ExportError('ENCODE_ERROR', 'x'))).toBe(false);
    expect('data' in classifyExportError(new Error('x'))).toBe(false);
    expect('data' in classifyExportError(null)).toBe(false);
  });
});
