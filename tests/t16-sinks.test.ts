// SPDX-License-Identifier: AGPL-3.0-only
// T16 W4 R40: the stale-export sweep skips export files whose download link is live (apps/web/src/export/sinks.ts keepExportFile /
// releaseExportFile) and export/index.ts's wiring of them, against a fake OPFS, without a browser. Oracles:
//   "written-spec oracle" = D30 Q-G (`Cutframe decisions for Author (C).md` l.374): the sweep skips export files whose download link is
//                           still live; other export-*.mp4 files older than 2 min are still deleted (findings §7 step 2 (ii)).
//   "provisional"         = the link is live from completion until releaseExport (T16 W4 choice); a 'memory' result registers nothing.
//   "D26 (W10b)"          = releaseExport runs when a newer export of the same project completes (review r1 F9; tests/t16-release.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EncodedPacket, EncodedVideoPacketSource, Mp4OutputFormat, Output } from 'mediabunny';

const run = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/export/pipeline', () => ({ runExport: run }));
vi.mock('../apps/web/src/export/integrity', () => ({ verifyOutput: async () => undefined }));
vi.mock('../apps/web/src/settings/meter', () => ({ countExport: () => undefined }));
vi.mock('../apps/web/src/export/job', () => ({ exportRecord: () => ({}), recordExport: async () => undefined }));

import { cleanStaleExports, keepExportFile, openSink, releaseExportFile } from '../apps/web/src/export/sinks';
import { RETRY_TO_FILE_CODES } from '../apps/web/src/export/output';
import { awaitExport, getExportStatus, releaseExport, startExport } from '../apps/web/src/export/index';

const NOW = 10_000_000, OLD = NOW - 3 * 60_000, RECENT = NOW - 30_000;
let files: Map<string, number>; // name -> lastModified
let fault: { getFileHandle?: Error; createWritable?: Error; write?: Error };

function fakeOpfs() {
  const dir = {
    async *entries() { for (const [name, lm] of [...files]) yield [name, { kind: 'file', getFile: async () => ({ lastModified: lm }) }]; },
    removeEntry: async (name: string) => { files.delete(name); },
  };
  const exports = {
    getDirectoryHandle: async () => dir, ...dir,
    getFileHandle: async (name: string) => {
      if (fault.getFileHandle) throw fault.getFileHandle;
      files.set(name, NOW);
      return {
        createWritable: async () => {
          if (fault.createWritable) throw fault.createWritable;
          return new WritableStream({ write() { if (fault.write) throw fault.write; } });
        },
        getFile: async () => new File([new Uint8Array(1)], name),
      };
    },
  };
  const app = { getDirectoryHandle: async () => exports };
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle: async () => app }) } });
}

beforeEach(() => { files = new Map(); fault = {}; fakeOpfs(); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('R40 cleanStaleExports (written-spec oracle: D30 Q-G l.374)', () => {
  it('removes an old export-*.mp4, keeps a recent one, leaves non-export names alone', async () => {
    files.set('export-1.mp4', OLD); files.set('export-2.mp4', RECENT); files.set('notes.txt', OLD); files.set('other.mp4', OLD);
    expect(await cleanStaleExports(NOW)).toEqual(['export-1.mp4']);
    expect([...files.keys()].sort()).toEqual(['export-2.mp4', 'notes.txt', 'other.mp4']);
  });
  it('an old file held by keepExportFile survives; other old exports are still deleted', async () => {
    files.set('export-held.mp4', OLD); files.set('export-gone.mp4', OLD);
    keepExportFile('export-held.mp4');
    try {
      expect(await cleanStaleExports(NOW)).toEqual(['export-gone.mp4']);
      expect([...files.keys()]).toEqual(['export-held.mp4']);
    } finally { releaseExportFile('export-held.mp4'); }
  });
  it('after releaseExportFile the old file is removed', async () => {
    files.set('export-rel.mp4', OLD);
    keepExportFile('export-rel.mp4');
    expect(await cleanStaleExports(NOW)).toEqual([]);
    releaseExportFile('export-rel.mp4');
    expect(await cleanStaleExports(NOW)).toEqual(['export-rel.mp4']);
    expect(files.size).toBe(0);
  });
  it('releasing a name that was never kept is harmless', async () => {
    releaseExportFile('export-never.mp4');
    files.set('export-x.mp4', OLD);
    expect(await cleanStaleExports(NOW)).toEqual(['export-x.mp4']);
  });
});

// Lane A ruling, 17 Nov 04:20 (W11's G-07 diagnosis, Q3): until its writer closes, an export file keeps its creation time, so an
// export longer than 2 min looks stale to the sweep. Chromium's write lock refuses the delete; this fake's removeEntry does not,
// so the rows below hold only when sinks.ts itself skips the file. "provisional" = the skip ends at finish or abort.
describe('R40 the sweep skips a file an open sink is still writing (provisional: lane A, 17 Nov 04:20)', () => {
  const LATER = NOW + 3 * 60_000, name = `export-${NOW}.mp4`, swap = `${name}.crswap`;
  it('more than 2 min after it opened, the file and its swap file survive a sweep; after abort both are swept', async () => {
    const sink = await openSink({ estimate: 1, now: NOW });
    files.set(swap, NOW);
    expect(await cleanStaleExports(LATER)).toEqual([]);
    expect([...files.keys()]).toEqual([name, swap]);
    await sink.abort();
    expect(await cleanStaleExports(LATER)).toEqual([name, swap]);
  });
  it('a second sink that opens more than 2 min into the first export leaves the first export\'s file', async () => {
    const first = await openSink({ estimate: 1, now: NOW }), second = await openSink({ estimate: 1, now: LATER });
    expect([...files.keys()]).toEqual([name, `export-${LATER}.mp4`]);
    await first.abort(); await second.abort();
  });
  it('after finish the file is the sweep\'s again: old and not kept, it is removed', async () => {
    const sink = await openSink({ estimate: 1, now: NOW });
    expect((await sink.finish()).name).toBe(name);
    expect(await cleanStaleExports(LATER)).toEqual([name]);
  });
});

describe('R40 export/index.ts keeps the OPFS file while its download link lives (provisional: T16 W4)', () => {
  const resultOf = (sink: string, sinkName?: string) => ({ blob: new Blob([new Uint8Array(8)]), filename: 'Cut.mp4', frames: 30, fps: 30, size: { width: 640, height: 360 }, codec: 'avc1', messages: [], sink, sinkName });
  const doc = { id: 'doc-w4' } as never;
  beforeEach(() => {
    run.mockReset();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:w4'); vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  });

  it("an 'opfs' result is kept from completion: the sweep skips it; once a newer export of the same project completes it is released and removed (review r1 F9, D26)", async () => {
    run.mockResolvedValueOnce(resultOf('opfs', 'export-1.mp4')).mockResolvedValueOnce(resultOf('opfs', 'export-1b.mp4'));
    files.set('export-1.mp4', OLD);
    const id = startExport({ store: {}, doc, projectKey: 'k-opfs' } as never);
    expect((await awaitExport(id)).status).toBe('completed');
    expect(await cleanStaleExports(NOW)).toEqual([]);
    expect(files.has('export-1.mp4')).toBe(true);
    // The release point is the product's: the next completed export of 'k-opfs' (no releaseExport call here).
    files.set('export-1b.mp4', OLD);
    const newer = startExport({ store: {}, doc, projectKey: 'k-opfs' } as never);
    expect((await awaitExport(newer)).status).toBe('completed');
    expect(await cleanStaleExports(NOW)).toEqual(['export-1.mp4']);
    expect([...files.keys()]).toEqual(['export-1b.mp4']);
    expect(getExportStatus(id).status).toBe('completed'); expect(getExportStatus(id).downloadUrl).toBeUndefined();
    releaseExport(newer); // tidy: the last one is still live until something releases it
  });
  it('releaseExport keeps the job known: status "completed", no downloadUrl (review r1 F9)', async () => {
    run.mockResolvedValue(resultOf('opfs', 'export-k.mp4'));
    const id = startExport({ store: {}, doc, projectKey: 'k-keep' } as never);
    expect((await awaitExport(id)).status).toBe('completed'); expect(getExportStatus(id).downloadUrl).toBe('blob:w4');
    releaseExport(id);
    expect(getExportStatus(id).status).toBe('completed'); expect(getExportStatus(id).downloadUrl).toBeUndefined();
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:w4');
  });
  it("a 'memory' result registers nothing: an old export file with the same name is swept", async () => {
    run.mockResolvedValue(resultOf('memory', 'export-2.mp4'));
    files.set('export-2.mp4', OLD);
    const id = startExport({ store: {}, doc, projectKey: 'k-mem' } as never);
    expect((await awaitExport(id)).status).toBe('completed');
    expect(await cleanStaleExports(NOW)).toEqual(['export-2.mp4']);
    releaseExport(id);
  });
  it('a failed export keeps nothing', async () => {
    run.mockRejectedValue(new Error('boom'));
    files.set('export-3.mp4', OLD);
    const id = startExport({ store: {}, doc, projectKey: 'k-fail' } as never);
    expect((await awaitExport(id)).status).toBe('failed');
    expect(await cleanStaleExports(NOW)).toEqual(['export-3.mp4']);
  });
});

// T16 W4 (Author, 14 Nov 21:5x, RC 5.7 §1): openSink has no room test. OPFS takes the file whenever it exists and opens; memory only when
// OPFS is missing or opening it throws. A later write failure keeps its class (§12) so the failure dialog can offer a retry to a file.
const AVCC = new Uint8Array([1, 0x4d, 0x40, 0x1f, 0xff, 0xe1, 0, 4, 0x67, 0x4d, 0x40, 0x1f, 1, 0, 2, 0x68, 0xee]);
const decoderConfig = { codec: 'avc1.4d401f', codedWidth: 64, codedHeight: 36, description: AVCC } as VideoDecoderConfig;
async function writeOne(sink: Awaited<ReturnType<typeof openSink>>) {
  const data = new Uint8Array(1000); new DataView(data.buffer).setUint32(0, 996);
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: sink.fastStart }), target: sink.target }), video = new EncodedVideoPacketSource('avc');
  output.addVideoTrack(video, { frameRate: 30 });
  await output.start();
  await video.add(new EncodedPacket(data, 'key', 0, 1 / 30), { decoderConfig });
  video.close();
  await output.finalize();
}
describe('R40 openSink picks OPFS whenever it opens (written-spec oracle: RC 5.7 §1 (Author, 14 Nov 21:5x))', () => {
  it('no room reported (quota 0) but OPFS present: kind opfs, and the storage function is never called', async () => {
    const storage = vi.fn(async () => ({ quota: 0, usage: 0 }));
    const sink = await openSink({ estimate: 10 ** 12, storage, now: 777 });
    expect(sink.kind).toBe('opfs');
    expect(sink.message).toBe('Writing to browser storage (export-777.mp4).');
    expect(files.has('export-777.mp4')).toBe(true);
    expect(storage).not.toHaveBeenCalled();
  });
  it('OPFS getFileHandle throws: memory', async () => {
    fault.getFileHandle = new Error('refused');
    const sink = await openSink({ estimate: 1, now: 1 });
    expect(sink.kind).toBe('memory'); expect(sink.message).toBe('Building the file in memory.');
  });
  it('OPFS createWritable throws: memory', async () => {
    fault.createWritable = new Error('locked');
    const sink = await openSink({ estimate: 1, now: 2 });
    expect(sink.kind).toBe('memory'); expect(sink.message).toBe('Building the file in memory.');
  });
  it('no navigator.storage.getDirectory: memory', async () => {
    vi.stubGlobal('navigator', { storage: {} });
    const sink = await openSink({ estimate: 1, now: 3 });
    expect(sink.kind).toBe('memory');
  });
  it('a later write failure with QuotaExceededError is STORAGE_QUOTA, a code the failure dialog retries to a file', async () => {
    fault.write = Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' });
    const sink = await openSink({ estimate: 1, now: 4 });
    expect(sink.kind).toBe('opfs');
    await expect(writeOne(sink)).rejects.toMatchObject({ code: 'STORAGE_QUOTA' });
    expect([...RETRY_TO_FILE_CODES]).toContain('STORAGE_QUOTA');
  });
});
