// SPDX-License-Identifier: AGPL-3.0-only
// T16a export failures with a real trigger in Chromium (ledger L8; the classifier-only classes are in tests/t16a-errors.test.ts;
// USER_CANCELLED and SUPERSEDED are in t16a-budgets.spec.ts; MG_RENDER_FAILED is in t16a-render.spec.ts). Oracle: "written-spec oracle" = error
// codes §12 / findings §7 l.110: each failure ends the export as status 'failed' with its class code, category and kind, and the
// specific text in `detail`. Every export goes through startExport / getExportStatus (L12). No test skips on the audio encoder (Opus is the
// fallback, Q-F). Failures that are stubbed (store, encoder, sink) say so in the title.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegAvailable, media } from '../media-fixtures';
import { FAILURE_TABLE, type FailureCode } from '../t16a-failure-table';
import { skipTour } from './t02-support';
import { imageDoc, makeClip, mkDoc, runExport, setup, type Run } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source media');
test.setTimeout(180_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });
const failed = (run: Run, code: FailureCode, detail?: RegExp) => {
  expect(run.status, 'the export should have failed').toBe('failed');
  expect(run.error, JSON.stringify(run.error)).toMatchObject({ code, ...FAILURE_TABLE[code] });
  expect(run.error!.message.length).toBeGreaterThan(10);
  if (detail) expect(run.error!.detail ?? '').toMatch(detail);
  return run.error!;
};
const imageProject = (page: Page, ms = 2000, fps = 30) => setup(page, imageDoc(ms, fps), { img: media('pattern.png') });
const garbage = (name: string, bytes: Buffer) => { const dir = path.join(tmpdir(), 'cutframe-t16a-media'); mkdirSync(dir, { recursive: true }); const f = path.join(dir, name); writeFileSync(f, bytes); return f; };

// ---- Preconditions -----------------------------------------------------------------------------------------------------------------
test('UNRESOLVED_MEDIA: an item with no asset id, and an item whose asset id is not in the library', async ({ page }) => {
  const { id } = await imageProject(page);
  const noId = await runExport(page, id, {}, 'return { doc: { ...ctx.doc, items: ctx.doc.items.map(i => ({ ...i, metadata: {} })) } };', false);
  failed(noId, 'UNRESOLVED_MEDIA', /Reconnect or re-add the media/);
  const unknown = await runExport(page, id, {}, "return { doc: { ...ctx.doc, items: ctx.doc.items.map(i => ({ ...i, metadata: { assetId: 'not-in-the-library' } })) } };", false);
  failed(unknown, 'UNRESOLVED_MEDIA');
});
test('LOCAL_STORAGE_UNAVAILABLE: store.media.read fails with anything but a missing file (read stubbed to throw a plain Error)', async ({ page }) => {
  const { id } = await imageProject(page);
  const hook = "const media = Object.assign(Object.create(ctx.store.media), { read: async () => { throw new Error('disk exploded'); } }); return { store: Object.create(ctx.store, { media: { value: media } }) };";
  failed(await runExport(page, id, {}, hook, false), 'LOCAL_STORAGE_UNAVAILABLE', /could not read/);
});
test('MISSING_LOCAL_FILES: the OPFS file of a used asset is gone (removed through store.media.remove before the export)', async ({ page }) => {
  const { id, assets } = await imageProject(page);
  const hook = `await ctx.store.media.remove('asset', '${assets.img}'); return {};`;
  failed(await runExport(page, id, {}, hook, false), 'MISSING_LOCAL_FILES', /MISSING_LOCAL_FILES/);
});
test('ASSETS_STILL_UPLOADING: an asset whose processing_status is "uploading" (set through store.updateAsset)', async ({ page }) => {
  const { id, assets } = await imageProject(page);
  const hook = `await ctx.store.updateAsset('${assets.img}', a => ({ ...a, processing_status: 'uploading' })); return {};`;
  failed(await runExport(page, id, {}, hook, false), 'ASSETS_STILL_UPLOADING', /SYNCING_ASSETS/);
});
test('INVALID_MEDIA_TIMING: a video item whose trim is inverted (trim.from 500 ms, trim.to 100 ms) aborts before any work', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: makeClip(1, 160, 90) });
  const hook = "return { doc: { ...ctx.doc, items: ctx.doc.items.map(i => ({ ...i, trim: { from: 500, to: 100 } })) } };";
  const run = await runExport(page, id, {}, hook, false);
  failed(run, 'INVALID_MEDIA_TIMING', /trim\.to before trim\.from/);
  expect(run.samples).toEqual([]); // no frame was rendered
});
test('CLIENT_BUG: a range outside the composition, and an empty composition', async ({ page }) => {
  const { id } = await imageProject(page, 2000, 10);
  failed(await runExport(page, id, { range: { startS: 0, endS: 99 } }, undefined, false), 'CLIENT_BUG', /not inside the composition/);
  failed(await runExport(page, id, { range: { startS: 1, endS: 1 } }, undefined, false), 'CLIENT_BUG');
  const empty = await runExport(page, id, {}, 'return { doc: { ...ctx.doc, items: [], duration: 0 } };', false);
  failed(empty, 'CLIENT_BUG');
});

// ---- Encoder, audio, decoders ------------------------------------------------------------------------------------------------------
test('ENCODE_ERROR: no H.264 profile is supported (VideoEncoder.isConfigSupported stubbed to say no)', async ({ page }) => {
  const { id } = await imageProject(page);
  const run = await runExport(page, id, {}, 'VideoEncoder.isConfigSupported = async () => ({ supported: false }); return {};', false);
  failed(run, 'ENCODE_ERROR', /cannot be encoded/);
});
test('ENCODE_ERROR: the VideoEncoder reports an error part-way (page-level VideoEncoder stand-in whose third frame calls the error callback)', async ({ page }) => {
  const { id } = await imageProject(page, 3000, 30);
  const hook = `
    const Real = window.VideoEncoder;
    window.VideoEncoder = class extends Real {
      constructor(init) { super(init); this.n = 0; this.fail = init.error; }
      encode(f, o) { if (++this.n === 3) { this.fail(new DOMException('boom', 'EncodingError')); return; } super.encode(f, o); }
    };
    return {};`;
  const run = await runExport(page, id, {}, hook, false);
  failed(run, 'ENCODE_ERROR', /VideoEncoder error: boom/);
});
test('AUDIO_FAILED: the audio stage throws (audio option stubbed to throw "boom")', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: makeClip(1, 160, 90) });
  const run = await runExport(page, id, {}, "return { audio: async () => { throw new Error('boom'); } };", false);
  failed(run, 'AUDIO_FAILED', /Audio mix failed: boom/);
});
test('AUDIO_FAILED: neither AAC-LC nor Opus encodes (AudioEncoder.isConfigSupported stubbed to supported:false for every config)', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: makeClip(1, 160, 90) });
  await page.evaluate(() => { AudioEncoder.isConfigSupported = async (config: AudioEncoderConfig) => ({ supported: false, config }); });
  const run = await runExport(page, id, {}, undefined, false);
  test.info().annotations.push({ type: 'outcome', description: JSON.stringify({ status: run.status, code: run.error?.code, message: run.error?.message, detail: run.error?.detail }) });
  failed(run, 'AUDIO_FAILED');
  expect(`${run.error!.message} ${run.error!.detail ?? ''}`).toMatch(/neither AAC-LC nor Opus/);
});
test('AUDIO_FAILED: a corrupt audio file (random bytes named .wav) fails the plain mix', async ({ page }) => {
  const bad = garbage('t16a-corrupt.wav', Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) & 255)));
  const doc = mkDoc([{ id: 'aud', type: 'audio', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { aud: bad });
  const run = await runExport(page, id, {}, undefined, false);
  test.info().annotations.push({ type: 'outcome', description: JSON.stringify({ status: run.status, code: run.error?.code, detail: run.error?.detail }) });
  failed(run, 'AUDIO_FAILED');
});
test('TIMEOUT: the decoder does not answer twice (exportFaults.timeouts = 2): one restart, then TIMEOUT', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: makeClip(1, 160, 90) });
  const hook = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.timeouts = 2; return {};";
  failed(await runExport(page, id, {}, hook, false), 'TIMEOUT', /timed out/);
});
test('TIMEOUT recovers: one lost decoder answer (exportFaults.timeouts = 1) is restarted once and the export completes', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: makeClip(1, 160, 90) });
  const hook = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.timeouts = 1; return {};";
  const run = await runExport(page, id, {}, hook, false);
  expect(run.status, `${run.error?.code}: ${run.error?.detail}`).toBe('completed');
  expect(run.result!.stats.decoders.timeouts).toBe(1);
});
// A broken video file is first met by the audio stage (it runs about 1 s ahead of the first frame). The audio stage (export/audio.ts)
// reports a video item's demux error as UNSUPPORTED_INPUT, and audioFailure (pipeline.ts) keeps that code; the tests below stub the audio stage with silence so the video path is the one
// that meets the file, and the last of the group runs the real audio stage.
const SILENCE = 'return { audio: async (d, r) => ({ sampleRate: 48000, channels: 2, data: [new Float32Array(r.frames), new Float32Array(r.frames)] }) };';
const notAVideo = () => garbage('t16a-not-a-video.mp4', Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 37 + 11) & 255)));
/** A real MP4 whose index (moov) is intact but whose sample data (mdat) is overwritten with noise after its first 32 bytes. */
const brokenData = () => {
  const b = Buffer.from(readFileSync(makeClip(2, 160, 90))), at = b.indexOf('mdat', 0, 'latin1') - 4, end = at + b.readUInt32BE(at);
  for (let i = at + 8 + 32; i < end; i++) b[i] = (i * 2654435761) >>> 24;
  return garbage('t16a-broken-data.mp4', b);
};
test('UNSUPPORTED_INPUT: a "video" whose bytes no demuxer reads (audio stage stubbed with silence)', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: notAVideo() });
  const run = await runExport(page, id, {}, SILENCE, false);
  test.info().annotations.push({ type: 'outcome', description: JSON.stringify({ status: run.status, code: run.error?.code, detail: run.error?.detail }) });
  failed(run, 'UNSUPPORTED_INPUT');
});
test('UNSUPPORTED_INPUT: an MP4 cut off before its index (moov) cannot be opened (audio stage stubbed with silence)', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 2000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: garbage('t16a-truncated.mp4', readFileSync(makeClip(2, 160, 90)).subarray(0, 14_000)) });
  failed(await runExport(page, id, {}, SILENCE, false), 'UNSUPPORTED_INPUT');
});
test('DECODE_ERROR: an MP4 with a good index but noise for sample data fails in WebCodecs and again in WASM (audio stage stubbed with silence)', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 2000, sourceDuration: 2000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: brokenData() });
  const run = await runExport(page, id, {}, SILENCE, false);
  test.info().annotations.push({ type: 'outcome', description: JSON.stringify({ status: run.status, code: run.error?.code, detail: run.error?.detail }) });
  failed(run, 'DECODE_ERROR');
});
test('UNSUPPORTED_INPUT with the real audio stage: bytes no demuxer reads report the video class, not AUDIO_FAILED (the audio stage meets the file first)', async ({ page }) => {
  const doc = mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { vid: notAVideo() });
  const run = await runExport(page, id, {}, undefined, false);
  test.info().annotations.push({ type: 'outcome', description: JSON.stringify({ status: run.status, code: run.error?.code, message: run.error?.message, detail: run.error?.detail }) });
  failed(run, 'UNSUPPORTED_INPUT', /could not be opened/);
});
test('WORKSPACE_FILE_MISSING: the file of a later clip is deleted while the export runs', async ({ page }) => {
  const doc = mkDoc([{ id: 'a', from: 0, to: 3000, sourceDuration: 3000 }, { id: 'b', track: 'v2', from: 3000, to: 4000, sourceDuration: 1000 }], { fps: 10, size: { width: 160, height: 90 } });
  const { id, assets } = await setup(page, doc, { a: makeClip(3, 160, 90), b: makeClip(1, 160, 90) });
  const hook = `
    window.__t16prog = undefined;
    (async () => { while (!window.__t16prog) await new Promise(r => setTimeout(r, 5)); await ctx.store.media.remove('asset', '${assets.b}'); })();
    return {};`;
  failed(await runExport(page, id, {}, hook, false), 'WORKSPACE_FILE_MISSING');
});

// ---- Output sinks --------------------------------------------------------------------------------------------------------------------
const handleHook = (error: string) => `
  const handle = { name: 'broken.mp4', getFile: async () => new File([], 'broken.mp4'), createWritable: async () => new WritableStream({ write() { throw ${error}; } }) };
  return { handle };`;
test('STORAGE_QUOTA: a file handle whose write fails with a QuotaExceededError (handle stubbed)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, handleHook("new DOMException('The quota has been exceeded.', 'QuotaExceededError')"), false), 'STORAGE_QUOTA');
});
test('OUTPUT_STREAM_FAILED: a file handle whose write fails with any other error (handle stubbed)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, handleHook("new Error('disk exploded')"), false), 'OUTPUT_STREAM_FAILED', /errored writable stream/);
});
test('STORAGE_QUOTA: the OPFS export file refuses a write with QuotaExceededError (createWritable of export-*.mp4 returns a stream that throws on write, close and abort go to the real one)', async ({ page }) => {
  const { id } = await imageProject(page);
  const hook = `
    const orig = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function (o) {
      const w = await orig.call(this, o);
      if (!this.name.startsWith('export-')) return w;
      // An errored stand-in never forwards abort() to the real stream, which would stay open and lock the file: release it here.
      return new WritableStream({ write() { w.abort().catch(() => undefined); throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); }, close: () => w.close(), abort: r => w.abort(r) });
    };
    return {};`;
  failed(await runExport(page, id, {}, hook, false), 'STORAGE_QUOTA');
  // The partial export file (and Chromium's swap file) is still there right after the failure; the next export's cleanup (files older
  // than 2 min, so called with a clock 3 min ahead) removes both.
  const { left, removed, after, errors } = await page.evaluate(async () => {
    const s = '/src/export/sinks.ts', { cleanStaleExports } = await import(s);
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
    const list = async () => { const n: string[] = []; for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) n.push(name); return n; };
    const left = await list(), removed = await cleanStaleExports(Date.now() + 180_000), after = await list(), errors: Record<string, string> = {};
    // cleanStaleExports swallows a refused removal; ask the browser directly why a file is still there.
    for (const n of after) await dir.removeEntry(n).then(() => { errors[n] = 'removed by the probe'; }, (e: Error) => { errors[n] = `${e.name}: ${e.message}`; });
    return { left, removed, after, errors };
  });
  test.info().annotations.push({ type: 'export-files-left-after-failure', description: JSON.stringify({ left, removed, after, errors }) });
  expect(left.some(n => /^export-.*\.mp4$/.test(n)), `a partial export file is left right after the failure: ${JSON.stringify(left)}`).toBe(true);
  expect(after.filter(n => /^export-.*\.mp4(\.crswap)?$/.test(n)), `export files left after cleanStaleExports (removed: ${JSON.stringify(removed)}; removeEntry errors: ${JSON.stringify(errors)})`).toEqual([]);
});

// ---- Clean-up when the setup fails (review-1 N5) ---------------------------------------------------------------------------------------
// exportFaults.failSetup fails the export once the sink and the output exist, before the output starts. The sink's writable must be
// released: a stub handle records abort / close, and the OPFS file must not stay locked by a writer nobody closed.
const SETUP_FAULT = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.failSetup = true;";
const SINK_LOG = `
  window.__sink = { writes: 0, closed: 0, aborted: 0 };
  const handle = { name: 'setup.mp4', getFile: async () => new File([], 'setup.mp4'), createWritable: async () => new WritableStream({ write() { window.__sink.writes++; }, close() { window.__sink.closed++; }, abort() { window.__sink.aborted++; } }) };`;
test('N5 encode: a failure after the sink is set up (exportFaults.failSetup) fails the export and aborts the handle writable, never closes it', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${SETUP_FAULT}${SINK_LOG} return { handle };`, false), 'CLIENT_BUG', /exportFaults\.failSetup/);
  expect(await page.evaluate(() => (window as unknown as { __sink: unknown }).__sink)).toEqual({ writes: 0, closed: 0, aborted: 1 });
});
test('N5 encode, OPFS: after a failure in the setup the export-*.mp4 it created is not locked (removeEntry resolves)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${SETUP_FAULT} return {};`, false), 'CLIENT_BUG', /exportFaults\.failSetup/);
  const { left, errors } = await page.evaluate(async () => {
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
    const left: string[] = [], errors: Record<string, string> = {};
    for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) left.push(name);
    for (const n of left) await dir.removeEntry(n).then(() => { errors[n] = 'removed'; }, (e: Error) => { errors[n] = `${e.name}: ${e.message}`; });
    return { left, errors };
  });
  expect(left.some(n => /^export-.*\.mp4$/.test(n)), `the OPFS sink was used: ${JSON.stringify(left)}`).toBe(true);
  expect(Object.values(errors), JSON.stringify(errors)).toEqual(left.map(() => 'removed'));
});

// ---- Clean-up after the output has started (audit F1, F10; lane A ruling 19 Nov 04:26, D115) ------------------------------------------
// A cancel, a supersede or a failure once output.start() has taken the writer lock must abort the sink's writable, never close it (a close
// commits the partial file), and leave no export-*.mp4 or .crswap in OPFS. Oracle: error codes §12 (USER_CANCELLED, SUPERSEDED) and the
// audit's fix (landed-audit-t16a l.149: abort the writable, or delete the OPFS file afterwards). The stub's writes are not pinned: with
// 16 MiB chunks a short export may write nothing before it stops.
const START_FAULT = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.failStart = true;";
/** Records the OPFS export files the run creates (getFileHandle wrapped; the real call is still made), to show the OPFS sink was used. */
const OPFS_LOG = `
  window.__opfs = [];
  const getFileHandle = FileSystemDirectoryHandle.prototype.getFileHandle;
  FileSystemDirectoryHandle.prototype.getFileHandle = function (name, o) { if (o?.create && /^export-/.test(name)) window.__opfs.push(name); return getFileHandle.call(this, name, o); };`;
type Stop = { status: string; code?: string; frame?: number; other?: { status: string; code?: string } };
/** Starts an export (hook: the body of an async function returning extra options, as in runExport), waits for its first progress event
 *  (frame 5, after output.start()), then stops it: cancelExport, or a second startExport of the same project (no hook, 0.5 s). */
async function stopAfterProgress(page: Page, id: string, hook: string, how: 'cancel' | 'supersede'): Promise<Stop> {
  return page.evaluate(async ({ id, hook, how }) => {
    const s = '/src/store/database.ts', e = '/src/export/index.ts', { projectStore } = await import(s), ex = await import(e), { document } = await projectStore.read(id);
    const AF = Object.getPrototypeOf(async function () { /* */ }).constructor, extra = (await new AF(hook)()) ?? {};
    const rid = ex.startExport({ store: projectStore, doc: document, title: 'F1', ...extra });
    while (!ex.getExportStatus(rid).progress) await new Promise(r => setTimeout(r, 10));
    let other: string | undefined;
    if (how === 'cancel') ex.cancelExport(rid); else other = ex.startExport({ store: projectStore, doc: document, title: 'F1 B', range: { startS: 0, endS: 0.5 } });
    const st = await ex.awaitExport(rid), so = other ? await ex.awaitExport(other) : undefined;
    return { status: st.status, code: st.error?.code, frame: st.progress?.frame, ...(so ? { other: { status: so.status, code: so.error?.code } } : {}) };
  }, { id, hook, how });
}
const sinkLog = (page: Page) => page.evaluate(() => (window as unknown as { __sink: { writes: number; closed: number; aborted: number } }).__sink);
/** The OPFS export files the run created, the names left in cutframe/exports, and why each left name cannot be removed (probe). */
const opfsAfter = (page: Page) => page.evaluate(async () => {
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
  const left: string[] = [], errors: Record<string, string> = {};
  for await (const [name] of (dir as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) left.push(name);
  for (const n of left) await dir.removeEntry(n).then(() => { errors[n] = 'removed by the probe'; }, (e: Error) => { errors[n] = `${e.name}: ${e.message}`; });
  return { created: (window as unknown as { __opfs: string[] }).__opfs, left, errors };
});
const exportFiles = (names: string[]) => names.filter(n => /^export-.*\.mp4(\.crswap)?$/.test(n));

test('F1 cancel, handle: cancelExport after the first progress event fails the export as USER_CANCELLED and aborts the handle writable, never closes it (written-spec oracle: error codes §12; audit F1 fix)', async ({ page }) => {
  const { id } = await imageProject(page, 10_000);
  const out = await stopAfterProgress(page, id, `${SINK_LOG} return { handle };`, 'cancel');
  expect(out, JSON.stringify(out)).toMatchObject({ status: 'failed', code: 'USER_CANCELLED' });
  const sink = await sinkLog(page);
  expect({ closed: sink.closed, aborted: sink.aborted }, `the handle writable after the cancel: ${JSON.stringify(sink)}`).toEqual({ closed: 0, aborted: 1 });
});
test('F1 cancel, OPFS: cancelExport after the first progress event fails the export as USER_CANCELLED and leaves no export-*.mp4 or .crswap in cutframe/exports (written-spec oracle: error codes §12; audit F1 fix)', async ({ page }) => {
  const { id } = await imageProject(page, 10_000);
  const out = await stopAfterProgress(page, id, `${OPFS_LOG} return {};`, 'cancel');
  expect(out, JSON.stringify(out)).toMatchObject({ status: 'failed', code: 'USER_CANCELLED' });
  const { created, left, errors } = await opfsAfter(page);
  expect(created, 'the OPFS sink was used: one export-<ts>.mp4 was created').toEqual([expect.stringMatching(/^export-\d+\.mp4$/)]);
  expect(exportFiles(left), `export files left after the cancel (removeEntry probe: ${JSON.stringify(errors)})`).toEqual([]);
});
test('F1 supersede, handle: a second startExport of the project after the first progress event fails the first as SUPERSEDED and aborts its handle writable, never closes it (written-spec oracle: error codes §12; audit F1 fix)', async ({ page }) => {
  const { id } = await imageProject(page, 10_000);
  const out = await stopAfterProgress(page, id, `${SINK_LOG} return { handle };`, 'supersede');
  expect(out, JSON.stringify(out)).toMatchObject({ status: 'failed', code: 'SUPERSEDED' });
  const sink = await sinkLog(page);
  expect({ closed: sink.closed, aborted: sink.aborted }, `the first export's handle writable after the supersede: ${JSON.stringify(sink)}`).toEqual({ closed: 0, aborted: 1 });
});
// exportFaults.failStart throws once output.start() has returned (the writer lock is taken in start), before the export counts as started:
// the place of a failure inside start() after the lock (audit F10).
test('F10 handle: a failure after output.start() took the writer lock, before the export counts as started (exportFaults.failStart), fails the export and aborts the handle writable, never closes it (audit F10 fix)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${START_FAULT}${SINK_LOG} return { handle };`, false), 'CLIENT_BUG', /exportFaults\.failStart/);
  const sink = await sinkLog(page);
  expect({ closed: sink.closed, aborted: sink.aborted }, `the handle writable after the failure: ${JSON.stringify(sink)}`).toEqual({ closed: 0, aborted: 1 });
});
test('F10 OPFS: a failure after output.start() took the writer lock (exportFaults.failStart) fails the export and aborts the OPFS writable: one 0-byte, unlocked export-*.mp4 stays for the sweep, no .crswap (audit F10 fix; lane A ruling 19 Nov 04:38, option i, as N5 OPFS)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${START_FAULT}${OPFS_LOG} return {};`, false), 'CLIENT_BUG', /exportFaults\.failStart/);
  // Committed sizes, read before the probe removes anything (getFile() reads the committed file, never the swap file).
  const sizes = await page.evaluate(async () => {
    const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
    const out: Record<string, number | string> = {};
    for await (const [name, entry] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) {
      if (/^export-/.test(name)) out[name] = await entry.getFile().then(f => f.size, (e: Error) => `${e.name}: ${e.message}`);
    }
    return out;
  });
  const { created, left, errors } = await opfsAfter(page);
  expect(created, 'the OPFS sink was used: one export-<ts>.mp4 was created').toEqual([expect.stringMatching(/^export-\d+\.mp4$/)]);
  // One check, the probe first: a writer left open shows as a refused removeEntry (and a .crswap) in the same diff as the sizes.
  const name = created[0];
  expect({ probe: errors, left: exportFiles(left), sizes }, `export files after the failure: removeEntry probe ${JSON.stringify(errors)}, committed sizes ${JSON.stringify(sizes)}`)
    .toEqual({ probe: { [name]: 'removed by the probe' }, left: [name], sizes: { [name]: 0 } });
});
// exportFaults.failFinalize throws from the muxer's onMoov inside output.finalize(); mediabunny's finally then closes every unfinalized
// target before the export's catch runs (audit F1, review R2; lane A rulings 19 Nov 05:05, 05:09). The flag is read when the Output is built.
const FINALIZE_FAULT = "const d = '/src/export/decoders.ts'; (await import(d)).exportFaults.failFinalize = true;";
/** Option (d), this spec only: createWritable of export-*.mp4 returns a stream that forwards write, close and abort to the real
 *  FileSystemWritableFileStream's writer and counts close and abort in window.__opfsSink (the product only calls getWriter on it). */
const OPFS_COUNT = `
  window.__opfsSink = { closed: 0, aborted: 0 };
  const createWritable = FileSystemFileHandle.prototype.createWritable;
  FileSystemFileHandle.prototype.createWritable = async function (o) {
    const real = await createWritable.call(this, o);
    if (!/^export-.*\\.mp4$/.test(this.name)) return real;
    const w = real.getWriter();
    return new WritableStream({ write: c => w.write(c), close: () => { window.__opfsSink.closed++; return w.close(); }, abort: r => { window.__opfsSink.aborted++; return w.abort(r); } });
  };`;
/** Committed size of each export-* entry in cutframe/exports (getFile() reads the committed file, never the swap file). */
const opfsSizes = (page: Page) => page.evaluate(async () => {
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe', { create: true })).getDirectoryHandle('exports', { create: true });
  const out: Record<string, number | string> = {};
  for await (const [name, entry] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemFileHandle]> }).entries()) {
    if (/^export-/.test(name)) out[name] = await entry.getFile().then(f => f.size, (e: Error) => `${e.name}: ${e.message}`);
  }
  return out;
});

test('F1 finalize fault, handle: a failure inside output.finalize() (exportFaults.failFinalize) fails the export and aborts the handle writable, never closes it (audit F1, review R2 fix)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${FINALIZE_FAULT}${SINK_LOG} return { handle };`, false), 'CLIENT_BUG', /exportFaults\.failFinalize/);
  const sink = await sinkLog(page);
  expect({ closed: sink.closed, aborted: sink.aborted }, `the handle writable after the failure: ${JSON.stringify(sink)}`).toEqual({ closed: 0, aborted: 1 });
});
test('F1 finalize fault, OPFS: a failure inside output.finalize() (exportFaults.failFinalize) aborts the OPFS writable, never closes it: one 0-byte, unlocked export-*.mp4 stays for the sweep, no .crswap (audit F1, review R2 fix; lane A ruling 19 Nov 05:09, option d)', async ({ page }) => {
  const { id } = await imageProject(page);
  failed(await runExport(page, id, {}, `${FINALIZE_FAULT}${OPFS_LOG}${OPFS_COUNT} return {};`, false), 'CLIENT_BUG', /exportFaults\.failFinalize/);
  // The counters first: under 16 MiB nothing reached the file, so a commit and an abort both leave 0 bytes; only close vs abort tells them apart.
  const counts = await page.evaluate(() => (window as unknown as { __opfsSink: { closed: number; aborted: number } }).__opfsSink);
  expect(counts, `the OPFS writable after the failure: ${JSON.stringify(counts)}`).toEqual({ closed: 0, aborted: 1 });
  const sizes = await opfsSizes(page), { created, left, errors } = await opfsAfter(page);
  expect(created, 'the OPFS sink was used: one export-<ts>.mp4 was created').toEqual([expect.stringMatching(/^export-\d+\.mp4$/)]);
  const name = created[0];
  expect({ probe: errors, left: exportFiles(left), sizes }, `export files after the failure: removeEntry probe ${JSON.stringify(errors)}, committed sizes ${JSON.stringify(sizes)}`)
    .toEqual({ probe: { [name]: 'removed by the probe' }, left: [name], sizes: { [name]: 0 } });
});
