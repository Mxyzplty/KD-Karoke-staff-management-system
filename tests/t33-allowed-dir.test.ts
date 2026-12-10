// SPDX-License-Identifier: AGPL-3.0-only
// T33 gap 2, allowed-folder classing: a file's kind is its MIME type prefix, else one of Xapp's 18 extensions. Listing
// classes the raw type; import normalises the type first (T33 ticket, Spec gap 2). The folder is a fake read-only
// directory handle; the store and upload path are T14's (tests/t14-ingest.test.ts).
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProjectStore } from '../apps/web/src/store/database';
import type { Asset } from '../apps/web/src/store/model';
import type { MediaStore } from '../apps/web/src/store/media';
import { mediaError } from '../apps/web/src/media/codes';
import { importFromAllowedDir, listAllowedDir } from '../apps/web/src/media/folders';
import type { DirRecord } from '../apps/web/src/media/folders';

const opened: ProjectStore[] = [];
let tick = Date.parse('2026-11-17T00:00:00Z');
const OCTET = 'application/octet-stream';
const file = (name: string, type = '') => new File([`synthetic ${name}`], name, { type });
/** A read-only directory handle over in-memory files: `entries`, `getFileHandle`, `getFile` with the file's chosen type. */
function fakeDir(name: string, files: File[]): FileSystemDirectoryHandle {
  const handle = (f: File) => ({ kind: 'file', name: f.name, getFile: async () => f });
  return {
    kind: 'directory', name, queryPermission: async () => 'granted',
    async *entries() { for (const f of files) yield [f.name, handle(f)]; },
    getFileHandle: async (n: string) => { const f = files.find(x => x.name === n); if (!f) throw new DOMException('gone', 'NotFoundError'); return handle(f); },
  } as unknown as FileSystemDirectoryHandle;
}
/** T14's store over in-memory media, with one connected folder (a handle with functions can't be cloned into fake-indexeddb, so the `dirs` read is stubbed). */
function setup(files: File[]) {
  const blobs = new Map<string, Blob>();
  const media: MediaStore = {
    write: vi.fn(async (id, blob) => { blobs.set(id, blob); }), read: vi.fn(async id => { const b = blobs.get(id); if (!b) throw mediaError('WORKSPACE_FILE_MISSING'); return b; }),
    remove: vi.fn(async (kind, id) => { if (kind === 'asset') blobs.delete(id); }), list: vi.fn(async () => [...blobs.keys()]),
    writeProxy: vi.fn(async () => {}), readProxy: vi.fn(async () => { throw mediaError('WORKSPACE_FILE_MISSING'); }),
  };
  const store = new ProjectStore(crypto.randomUUID(), () => tick++, media); opened.push(store);
  const record: DirRecord = { id: 'Clips', name: 'Clips', handle: fakeDir('Clips', files), added_at: new Date(tick).toISOString() };
  const rows = store.rows.bind(store);
  vi.spyOn(store, 'rows').mockImplementation(async s => (s === 'dirs' ? [record] : rows(s)) as never);
  return store;
}
afterEach(async () => { vi.restoreAllMocks(); for (const s of opened.splice(0)) await s.close(); });

describe('T33 allowed-folder classing (gap 2)', () => {
  it("listAllowedDir classes by MIME prefix, else Xapp's 18 extensions, without normalising", async () => {
    const store = setup([file('blank.tiff'), file('octet.tiff', OCTET), file('typed.tiff', 'image/tiff'), file('blank.heic'),
      file('blank.svg'), file('blank.bmp'), file('blank.opus'), file('typed.svg', 'image/svg+xml')]);
    const listed = async (filter?: Parameters<typeof listAllowedDir>[2]) => {
      const r = await listAllowedDir(store, 'Clips', filter); if (!r.success) throw new Error(r.error);
      return Object.fromEntries(r.entries.map(e => [e.name, e.type]));
    };
    // Default filter: the blank and octet-stream .tiff, and the blank .svg, .bmp and .opus, are left out.
    expect(await listed()).toEqual({ 'typed.tiff': 'image', 'blank.heic': 'image', 'typed.svg': 'image' });
    expect(await listed(['video', 'image', 'audio', 'other'])).toEqual({ 'blank.tiff': 'other', 'octet.tiff': 'other', 'typed.tiff': 'image', 'blank.heic': 'image',
      'blank.svg': 'other', 'blank.bmp': 'other', 'blank.opus': 'other', 'typed.svg': 'image' });
  });
  it('importFromAllowedDir normalises, then classes, like Xapp', async () => {
    const store = setup([file('blank.tiff'), file('octet.tiff', OCTET), file('typed.tiff', 'image/tiff'), file('blank.opus'), file('blank.heic'), file('octet.heic', OCTET)]);
    const p = await store.create(), got: Record<string, unknown> = {}, stored: Record<string, unknown> = {};
    // One path per call, so each file's result is the whole outer result.
    for (const name of ['blank.tiff', 'octet.tiff', 'typed.tiff', 'blank.opus', 'blank.heic', 'octet.heic']) {
      const r = got[name] = await importFromAllowedDir(store, p.id, [`Clips/${name}`], { prepare: false });
      if (r.success && r.imported.length) {
        const asset = (await store.rows<Asset>('assets')).find(a => a.name === name);
        stored[name] = [asset?.type, asset?.mimeType];
      }
    }
    const refused = (name: string, message: unknown) => ({ success: true, imported: [], failed: [{ path: `Clips/${name}`, error: 'unsupported_type', message }] });
    const imported = (name: string) => ({ success: true, imported: [{ path: `Clips/${name}`, status: 'queued' }], failed: [] });
    const text = 'Cutframe only imports video, image, and audio files (got application/octet-stream).';
    // One assertion, so a red run shows every result and both stored .heic types at once.
    expect({ got, heic: { 'blank.heic': stored['blank.heic'], 'octet.heic': stored['octet.heic'] } }).toEqual({
      got: { 'blank.tiff': refused('blank.tiff', text), 'octet.tiff': refused('octet.tiff', text), 'typed.tiff': imported('typed.tiff'),
        'blank.opus': refused('blank.opus', expect.any(String)), 'blank.heic': imported('blank.heic'), 'octet.heic': imported('octet.heic') },
      heic: { 'blank.heic': ['image', 'image/heic'], 'octet.heic': ['image', 'image/heic'] } });
  });
});
