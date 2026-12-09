// SPDX-License-Identifier: AGPL-3.0-only
// Output sinks in findings §7 order: a file handle (written in 16 MiB chunks) → OPFS `cutframe/exports/export-<ts>.mp4`
// whenever it opens (stale export files older than 2 min deleted first) → memory only when OPFS is missing or its file cannot be
// opened. The sink has no room test (RC 5.7 §1; Author, 14 Nov 21:5x, "Match Xapp"): the 2.5 × check is the save-picker decision's
// (output.ts), and a write that runs out of room later fails as STORAGE_QUOTA. Stream sinks write without fast start, so a long
// export is never held in memory; the memory sink moves the index to the front.
import { BufferTarget, StreamTarget } from 'mediabunny';
import type { StreamTargetChunk, Target } from 'mediabunny';
import { ExportError } from './errors';

export const CHUNK_BYTES = 16 * 2 ** 20, STALE_MS = 2 * 60_000;
/** Findings §7: (video bitrate + 192 kb/s) / 8 × duration × 1.1, in bytes. */
export const estimateBytes = (bitrate: number, durationS: number) => (bitrate + 192_000) / 8 * durationS * 1.1;

export type SinkKind = 'handle' | 'opfs' | 'memory';
/** Anything with createWritable (a FileSystemFileHandle from the picker, or a test double). */
export type WritableHandle = { name?: string; createWritable(): Promise<WritableStream<StreamTargetChunk>>; getFile?(): Promise<File> };
export type SinkResult = { kind: SinkKind; blob: Blob; name?: string };
/** `finish` commits the file (only after the output finalized; a close from mediabunny never commits, audit F1 R2) and returns
 *  it. `abort` discards the partial file (never committed); with `remove` the OPFS sink also deletes its entry (a stopped export,
 *  audit F1). The handle sink never removes the user's file and the memory sink has nothing to release. */
export type Sink = { kind: SinkKind; target: Target; fastStart: false | 'in-memory'; message: string; finish(): Promise<SinkResult>; abort(remove?: boolean): Promise<void> };
/** estimate and storage are no longer read (no room test, RC 5.7 §1); pipeline.ts still passes them. */
export type SinkOptions = { handle?: WritableHandle | null; estimate: number; now?: number; storage?: () => Promise<{ quota?: number; usage?: number }> };

/** OPFS export files whose download link is live in this tab (export/index.ts holds one from completion until releaseExport). */
const liveFiles = new Set<string>();
export const keepExportFile = (name: string) => { liveFiles.add(name); };
export const releaseExportFile = (name: string) => { liveFiles.delete(name); };
/** OPFS export files an open sink is still writing: until its writer closes, a file keeps its creation time, so an export longer
 *  than 2 min looks stale (lane A, 17 Nov 04:20). Added at open, removed at finish or abort. */
const writing = new Set<string>();

/** Exports the open success modal shows (editor/export-job.tsx; review r1 F9 × F12, D26 lane C): a release asked for while one is
 *  held waits until the modal lets go of it. Kept here, not in export/index.ts, so the editor's tests that mock that module still hold. */
const shown = new Map<string, (() => void) | null>();
export const holdExport = (id: string) => { if (!shown.has(id)) shown.set(id, null); };
/** Ends the hold; a release deferred meanwhile runs now. */
export const unholdExport = (id: string) => { const release = shown.get(id); shown.delete(id); release?.(); };
/** True when `id` is held: `release` then runs once the hold ends. */
export const deferRelease = (id: string, release: () => void) => { if (!shown.has(id)) return false; shown.set(id, release); return true; };

async function exportsDir() {
  const root = await navigator.storage.getDirectory(), app = await root.getDirectoryHandle('cutframe', { create: true });
  return app.getDirectoryHandle('exports', { create: true });
}
/** Deletes `export-*.mp4` files in OPFS exports older than 2 min, with the `.crswap` swap file Chromium leaves when a
 *  write fails (it holds the partial data); returns the names it removed (a file still locked by a writer stays). D30 Q-G: a file
 *  whose download link is still live (keepExportFile) is skipped, at any age. */
export async function cleanStaleExports(now = Date.now()): Promise<string[]> {
  const dir = await exportsDir(), removed: string[] = [];
  for await (const [name, entry] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (entry.kind !== 'file' || !/^export-.*\.mp4(\.crswap)?$/.test(name)) continue;
    if (liveFiles.has(name) || writing.has(name.replace(/\.crswap$/, ''))) continue;
    const file = await (entry as FileSystemFileHandle).getFile().catch(() => null);
    if (file && now - file.lastModified > STALE_MS && await dir.removeEntry(name).then(() => true, () => false)) removed.push(name);
  }
  return removed;
}
/** A write that fails is STORAGE_QUOTA when the disk is full, WORKSPACE_FILE_MISSING when the file is gone (a NotFoundError),
 *  else OUTPUT_STREAM_FAILED (§12). */
function writeFailure(e: unknown) {
  const name = (e as { name?: string })?.name ?? '', text = (e as { message?: string })?.message ?? String(e);
  return name === 'QuotaExceededError' || /quota/i.test(text) ? new ExportError('STORAGE_QUOTA', `The disk is full: ${text}`)
    : new ExportError(name === 'NotFoundError' ? 'WORKSPACE_FILE_MISSING' : 'OUTPUT_STREAM_FAILED', `Writing the export failed (errored writable stream): ${text}`);
}
/** The destination writable behind one that maps its write failures to the §12 classes. Its close commits nothing: mediabunny
 *  also closes it when finalize fails (audit F1 R2), so `commit` (closing the destination, failures mapped the same way) is the
 *  only commit. `abort` aborts the destination through the writer held here, so it works while the StreamTarget holds the lock
 *  on the outer stream (audit F1). */
function guarded(inner: WritableStream<StreamTargetChunk>): { writable: WritableStream<StreamTargetChunk>; abort(): Promise<void>; commit(): Promise<void> } {
  const w = inner.getWriter();
  return {
    writable: new WritableStream<StreamTargetChunk>({
      write: async c => { try { await w.write(c); } catch (e) { throw writeFailure(e); } },
      close: async () => { /* committed by Sink.finish */ },
      abort: async r => { await w.abort(r).catch(() => undefined); },
    }),
    abort: () => w.abort().catch(() => undefined),
    commit: async () => { try { await w.close(); } catch (e) { throw writeFailure(e); } },
  };
}
const streamSink = (kind: SinkKind, inner: WritableStream<StreamTargetChunk>, message: string, done: () => Promise<SinkResult>, remove?: () => Promise<void>): Sink => {
  const g = guarded(inner);
  return {
    kind, message, fastStart: false, target: new StreamTarget(g.writable, { chunked: true, chunkSize: CHUNK_BYTES }),
    finish: async () => { await g.commit(); return done(); }, abort: async r => { await g.abort(); if (r && remove) await remove().catch(() => undefined); },
  };
};
/** Deletes a finished OPFS export file: a job cancelled or superseded after its file was closed leaves none behind (review r1 F2).
 *  A file cut off by a failure stays for the stale sweep, as before. */
export async function removeExportFile(name: string) { releaseExportFile(name); await (await exportsDir()).removeEntry(name); }

/** The fixed starts of the destination line each sink adds to the export's messages, defined once: the lines below are built from
 *  them and isSinkMessage matches only them (never the file name or the MiB figures), so the success modal can leave the line out
 *  (T16 W5, lane C ruling) while result.messages keeps it. */
export const SINK_PREFIXES = { stream: 'Writing to ', memory: 'Building the file in memory', short: 'Browser storage has ' } as const;
const SINK_LINES = {
  handle: (name: string) => `${SINK_PREFIXES.stream}${name}.`,
  opfs: (name: string) => `${SINK_PREFIXES.stream}browser storage (${name}).`,
  memory: () => `${SINK_PREFIXES.memory}.`,
};
// SINK_PREFIXES.short is no longer produced (the sink has no room test, RC 5.7 §1); it stays so isSinkMessage keeps its three prefixes.
export const isSinkMessage = (message: string) => Object.values(SINK_PREFIXES).some(p => message.startsWith(p));

/** The first sink that can take the export, in §7 order. */
export async function openSink(o: SinkOptions): Promise<Sink> {
  if (o.handle) {
    const handle = o.handle, writable = await handle.createWritable();
    return streamSink('handle', writable, SINK_LINES.handle(handle.name ?? 'the chosen file'), async () => ({ kind: 'handle', name: handle.name, blob: handle.getFile ? await handle.getFile() : new Blob([]) }));
  }
  if (typeof navigator.storage?.getDirectory === 'function') {
    try {
      const now = o.now ?? Date.now(); await cleanStaleExports(now);
      const dir = await exportsDir(), name = `export-${now}.mp4`, fh = await dir.getFileHandle(name, { create: true });
      const writable = await fh.createWritable() as unknown as WritableStream<StreamTargetChunk>;
      const sink = streamSink('opfs', writable, SINK_LINES.opfs(name), async () => ({ kind: 'opfs', name, blob: await fh.getFile() }), () => dir.removeEntry(name));
      writing.add(name);
      return { ...sink, finish: () => sink.finish().finally(() => writing.delete(name)), abort: (r?: boolean) => sink.abort(r).finally(() => writing.delete(name)) };
    } catch { /* OPFS refused: memory below */ }
  }
  const target = new BufferTarget();
  return {
    kind: 'memory', target, fastStart: 'in-memory',
    message: SINK_LINES.memory(),
    finish: async () => ({ kind: 'memory', blob: new Blob([target.buffer ?? new ArrayBuffer(0)], { type: 'video/mp4' }) }), abort: async () => undefined,
  };
}
