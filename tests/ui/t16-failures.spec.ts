// SPDX-License-Identifier: AGPL-3.0-only
// T16 A20 (ticket l.186 "every failure class reproducible") and the failure dialog (T16 W10, error codes §12): triggers T16a could not
// reach, and the §12 dialog text per code through the editor's real Export button. The file holds:
//   W8   CONTAINER_CODEC_MISMATCH: AAC in WebM (T16 plan K5, A20).
//   W10  A20 OOM; A20 CODEC_RECLAIMED from the encoder and from the decoder worker (no WASM retry); R27 WEBGL_UNSUPPORTED (T16a notes O12)
//        and CANVAS_TAINTED; R28 WebGPU device loss mid-export, no blank frame (T16a notes O10); the "Export failed" dialog per code through
//        the Export button (R2 LOCAL_STORAGE_UNAVAILABLE, UNRESOLVED_MEDIA, MISSING_LOCAL_FILES, R6 ASSETS_STILL_UPLOADING, UNSUPPORTED_INPUT,
//        R7 DECODE_ERROR), and R2 SUPERSEDED, which opens no dialog.
// Oracles:
//   "EC §12" = error codes §12 row CONTAINER_CODEC_MISMATCH: matched on the text "cannot be contained within"; user_error, user_fixable;
//              dialog text "The chosen file format cannot hold this video codec. Export as MP4 instead."
//   "K5"     = T16 plan K5: WebM audio is Opus; AAC in WebM makes CONTAINER_CODEC_MISMATCH reachable.
//   "EC §12 table" = `Cutframe error codes (C).md` §12 l.313ff, one row per code: category and kind are the literals in EC12 below; the dialog
//              text is the table's text (EXPORT_FAILURES in apps/web/src/export/errors.ts, imported); the dialog shows the message and Close
//              (l.39, l.315), with no code and no "Try again" (lane A, 07:58, from Xapp's client).
//   "Chromium text" = blink third_party/blink/renderer/modules/webcodecs/reclaimable_codec.cc l.192 at aba14550ed0b4620deb59e7c5f551cbde8970fb3:
//              a reclaimed codec fails with a QuotaExceededError "Codec reclaimed due to inactivity."
//   "O10" / "O12" = T16a export pipeline core notes §5 O10 (a device loss must never write a blank frame) and O12 (the WEBGL_UNSUPPORTED recipe).
// W8 trigger: in the page, AudioEncoder.isConfigSupported refuses Opus and accepts AAC-LC, so the WebM export negotiates AAC and the WebM
// muxer refuses the track before anything is encoded (apps/web/src/export/webm.ts negotiateContainerAudio).
// Not run by the author (lane rule: Playwright runs need lane A's heavy slot).
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EXPORT_FAILURES } from '../../apps/web/src/export/errors';
import { ffmpegAvailable, media } from '../media-fixtures';
import { openEditor, skipTour } from './t02-support';
import { grayscale } from './t10-failures-support';
import { completed, decodeRgba, imageDoc, makeAudioClip, makeClip, mkDoc, runExport, setup, type Run } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

const noOpus = `
  const isSupported = AudioEncoder.isConfigSupported.bind(AudioEncoder);
  AudioEncoder.isConfigSupported = async c => c.codec === 'opus' ? { supported: false, config: c } : c.codec === 'mp4a.40.2' ? { supported: true, config: c } : isSupported(c);
  return {};
`;

test('A20 CONTAINER_CODEC_MISMATCH: WebM with AAC audio (no Opus encoder) fails with the §12 class and text (EC §12, K5)', async ({ page }) => {
  const { id } = await setup(page, mkDoc([{ id: 'vid', from: 0, to: 1000, sourceDuration: 3000 }], { fps: 30, size: { width: 320, height: 180 } }), { vid: makeAudioClip(3) });
  const run = await runExport(page, id, { format: 'webm' }, noOpus);
  expect(run.status).toBe('failed');
  expect(run.error).toMatchObject({
    code: 'CONTAINER_CODEC_MISMATCH', category: 'user_error', kind: 'user_fixable', message: 'The chosen file format cannot hold this video codec. Export as MP4 instead.',
  });
  expect(run.error!.detail).toContain('cannot be contained within WebM');
});

// ---- W10 ---------------------------------------------------------------------------------------------------------------------------
/** "EC §12 table": category and kind per code as literals. EC gives no kind for UNRESOLVED_MEDIA and LOCAL_STORAGE_UNAVAILABLE ("generic
 *  fallback"): their kinds are the product's (provisional, errors.ts); the dialog text is the table's text for every code. */
const EC12: Record<string, { category: string; kind: string }> = {
  OOM: { category: 'system_error', kind: 'user_fixable' },
  CODEC_RECLAIMED: { category: 'system_error', kind: 'user_fixable' },
  WEBGL_UNSUPPORTED: { category: 'precondition', kind: 'user_fixable' },
  CANVAS_TAINTED: { category: 'system_error', kind: 'our_bug' },
  LOCAL_STORAGE_UNAVAILABLE: { category: 'precondition', kind: 'retry' },
  UNRESOLVED_MEDIA: { category: 'precondition', kind: 'user_fixable' },
  MISSING_LOCAL_FILES: { category: 'precondition', kind: 'user_fixable' },
  ASSETS_STILL_UPLOADING: { category: 'precondition', kind: 'retry' },
  UNSUPPORTED_INPUT: { category: 'system_error', kind: 'our_bug' },
  DECODE_ERROR: { category: 'system_error', kind: 'our_bug' },
};
const textOf = (code: string) => EXPORT_FAILURES.find(r => r.code === code)!.text;
const failed = (run: Run, code: string, detail?: string) => {
  expect(run.status, 'the export should have failed').toBe('failed');
  expect(run.error, JSON.stringify(run.error)).toMatchObject({ code, ...EC12[code], message: textOf(code) });
  if (detail) expect(run.error!.detail ?? '').toContain(detail);
  return run.error!;
};
const imageProject = (page: Page, ms = 2000, fps = 30) => setup(page, imageDoc(ms, fps), { img: media('pattern.png') });
const videoProject = (page: Page, file: string, ms = 1000) => setup(page, mkDoc([{ id: 'vid', from: 0, to: ms, sourceDuration: ms }], { fps: 10, size: { width: 160, height: 90 } }), { vid: file });
const garbage = (name: string, bytes: Buffer) => { const dir = path.join(tmpdir(), 'cutframe-t16a-media'); mkdirSync(dir, { recursive: true }); const f = path.join(dir, name); writeFileSync(f, bytes); return f; };
const notAVideo = () => garbage('t16a-not-a-video.mp4', Buffer.from(Array.from({ length: 8192 }, (_, i) => (i * 37 + 11) & 255)));
/** A real MP4 whose index (moov) is intact but whose sample data (mdat) is overwritten with noise after its first 32 bytes (as t16a-failures). */
const brokenData = () => {
  const b = Buffer.from(readFileSync(makeClip(2, 160, 90))), at = b.indexOf('mdat', 0, 'latin1') - 4, end = at + b.readUInt32BE(at);
  for (let i = at + 8 + 32; i < end; i++) b[i] = (i * 2654435761) >>> 24;
  return garbage('t16a-broken-data.mp4', b);
};

test('A20 OOM: getImageData throws RangeError "Array buffer allocation failed" → OOM, system_error, user_fixable, the §12 text (EC §12 table; page stub)', async ({ page }) => {
  const { id } = await imageProject(page);
  const hook = "OffscreenCanvasRenderingContext2D.prototype.getImageData = () => { throw new RangeError('Array buffer allocation failed'); }; return {};";
  failed(await runExport(page, id, {}, hook, false), 'OOM', 'Array buffer allocation failed');
});

test('A20 CODEC_RECLAIMED, encoder: the VideoEncoder error callback gets a QuotaExceededError "Codec reclaimed due to inactivity." on the third frame → CODEC_RECLAIMED (EC §12 table; Chromium text; page-level VideoEncoder stand-in)', async ({ page }) => {
  const { id } = await imageProject(page, 3000, 30);
  const hook = `
    const Real = window.VideoEncoder;
    window.VideoEncoder = class extends Real {
      constructor(init) { super(init); this.n = 0; this.fail = init.error; }
      encode(f, o) { if (++this.n === 3) { this.fail(new DOMException('Codec reclaimed due to inactivity.', 'QuotaExceededError')); return; } super.encode(f, o); }
    };
    return {};`;
  failed(await runExport(page, id, {}, hook, false), 'CODEC_RECLAIMED', 'Codec reclaimed');
});

test('A20 CODEC_RECLAIMED, decoder: the export decoder worker answers its first frame with "Codec reclaimed due to inactivity." → CODEC_RECLAIMED, one export decoder, no WASM request (EC §12 table; Chromium text; page-level Worker wrapper)', async ({ page }) => {
  const { id } = await videoProject(page, makeClip(1, 160, 90));
  // Only a worker that receives an export request (exportColour: true; the preview pool's workers never do) is counted, and only its first
  // ok:true reply is rewritten. The wrapper records every export request's forceWasm flag: a WASM retry would be a second worker or a true flag.
  const hook = `
    const Real = window.Worker, desc = Object.getOwnPropertyDescriptor(Real.prototype, 'onmessage'), log = window.__t16w = { exportWorkers: 0, requests: [], rewritten: 0 };
    window.Worker = class extends Real {
      constructor(url, opts) {
        super(url, opts);
        if (!String(url).includes('decoder.worker')) return;
        let handler = null, isExport = false;
        const post = this.postMessage.bind(this);
        this.postMessage = (m, t) => { if (m && m.exportColour === true) { if (!isExport) log.exportWorkers++; isExport = true; log.requests.push({ forceWasm: m.forceWasm }); } return post(m, t); };
        Object.defineProperty(this, 'onmessage', { configurable: true, get: () => handler, set: fn => {
          handler = fn;
          desc.set.call(this, fn && (e => {
            if (isExport && e.data && e.data.ok === true && !log.rewritten) { log.rewritten++; return fn.call(this, { data: { id: e.data.id, ok: false, message: 'Codec reclaimed due to inactivity.' } }); }
            return fn.call(this, e);
          }));
        } });
      }
    };
    return {};`;
  const run = await runExport(page, id, { remux: false }, hook, false);
  failed(run, 'CODEC_RECLAIMED', 'Codec reclaimed');
  const log = await page.evaluate(() => (window as unknown as { __t16w: { exportWorkers: number; requests: { forceWasm: boolean }[]; rewritten: number } }).__t16w);
  expect(log.rewritten, 'the first reply was rewritten').toBe(1);
  expect(log.exportWorkers, 'one export decoder worker: none was opened again').toBe(1);
  expect(log.requests.length, 'only the request that was answered with the failure').toBeGreaterThanOrEqual(1);
  expect(log.requests.filter(r => r.forceWasm), 'no request went to the WASM decoder').toEqual([]);
});

/** Init script (runs before the app): no WebGL2 context on any canvas and no WebGPU; counts the webgl2 asks in window.__gl2Asks. */
const NO_GPU = `
  window.__gl2Asks = 0;
  for (const C of [OffscreenCanvas, HTMLCanvasElement]) {
    const orig = C.prototype.getContext;
    C.prototype.getContext = function (type, ...rest) { if (type === 'webgl2') { window.__gl2Asks++; return null; } if (type === 'webgpu') return null; return orig.call(this, type, ...rest); };
  }
  try { delete Navigator.prototype.gpu; } catch { /* kept */ }
  Object.defineProperty(navigator, 'gpu', { get: () => undefined, configurable: true });`;

test('R27 WEBGL_UNSUPPORTED: no WebGL2 context and no WebGPU, one T10 effect on an image item → failed at frame 0, WEBGL_UNSUPPORTED, detail names the item (O12 recipe; EC §12 table)', async ({ page }) => {
  await page.addInitScript(NO_GPU);
  const doc = mkDoc([{ id: 'fx', type: 'image', from: 0, to: 2000, effects: [grayscale()] }], { fps: 30, size: { width: 160, height: 90 } });
  const { id } = await setup(page, doc, { fx: media('pattern.png') });
  const asks0 = await page.evaluate('window.__gl2Asks') as number;
  const run = await runExport(page, id, {}, undefined, false);
  const asks = (await page.evaluate('window.__gl2Asks') as number) - asks0;
  failed(run, 'WEBGL_UNSUPPORTED', '(item fx)');
  // First try: no frame was finished (a progress sample comes every 5 frames, so frame 0 failing leaves none) and the export asked for a
  // WebGL2 context at most once (the stage's own retry window is 1 s after the preview's failed ask).
  expect(run.samples, 'it failed on the first frame').toEqual([]);
  expect(asks, 'no extra retry of the context').toBeLessThanOrEqual(1);
});

test('R27 CANVAS_TAINTED: getImageData throws a SecurityError "The canvas has been tainted by cross-origin data." → CANVAS_TAINTED, system_error, our_bug (EC §12 table; page stub)', async ({ page }) => {
  const { id } = await imageProject(page);
  const hook = "OffscreenCanvasRenderingContext2D.prototype.getImageData = () => { throw new DOMException('The canvas has been tainted by cross-origin data.', 'SecurityError'); }; return {};";
  failed(await runExport(page, id, {}, hook, false), 'CANVAS_TAINTED', 'tainted');
});

test.describe('R28 / O10 device loss', () => {
  // The default test Chromium has no WebGPU: this group runs the browser as t10-render-webgpu.spec.ts does and skips when the page's effect
  // backend is not 'webgpu' (no adapter, or a fallback adapter the stage refuses).
  test.use({ channel: 'chromium', launchOptions: { args: ['--enable-unsafe-webgpu'] } });
  const LIT = 24; // a pixel counts as picture when its largest channel is above this (decoded black is 0–3 after H.264)
  test('R28 O10: loseEffectsDevice() (not awaited) at frame ≥ 10 of a 90-frame effect export → completed, and no frame is blank (lit fraction ≥ 0.5 × the median frame\'s; median > 0.1)', async ({ page }) => {
    const doc = mkDoc([{ id: 'fx', type: 'image', from: 0, to: 3000, effects: [grayscale()] }], { fps: 30, size: { width: 160, height: 90 } });
    const { id } = await setup(page, doc, { fx: media('pattern.png') });
    const probe = await page.evaluate(async () => { const e = '/src/render/effects.ts', fx = await import(e); return { backend: await fx.setEffectsBackend('auto') as string | null, refusal: fx.webgpuRefusal() as string | null }; });
    test.skip(probe.backend !== 'webgpu', `the effect stage does not run on WebGPU here (backend ${probe.backend}, refusal ${probe.refusal})`);
    const hook = `
      const f = '/src/render/effects.ts', fx = await import(f);
      window.__lost = { before: fx.effectsDeviceLosses() };
      window.__t16prog = undefined;
      (async () => {
        while (!window.__t16prog || window.__t16prog.frame < 10) await new Promise(r => setTimeout(r, 1));
        window.__lost.backend = fx.effectsBackend(); window.__lost.frame = window.__t16prog.frame;
        void fx.loseEffectsDevice();
      })();
      return {};`;
    const run = await runExport(page, id, {}, hook);
    const result = completed(run);
    const lost = await page.evaluate(async () => { const e = '/src/render/effects.ts', fx = await import(e); return { ...(window as unknown as { __lost: { before: number; backend?: string; frame?: number } }).__lost, after: fx.effectsDeviceLosses() as number }; });
    expect(lost.backend, 'the loss hit a WebGPU frame').toBe('webgpu');
    expect(lost.after, `a loss was reported (at progress frame ${lost.frame})`).toBeGreaterThan(lost.before);
    const { width, height } = result.size, frames = decodeRgba(run.file!, width, height);
    expect(frames.length).toBe(result.frames);
    const lit = frames.map(f => { let n = 0; for (let i = 0; i < f.length; i += 4) if (Math.max(f[i], f[i + 1], f[i + 2]) > LIT) n++; return n / (width * height); });
    const median = [...lit].sort((a, b) => a - b)[lit.length >> 1];
    expect(median, 'the picture is on screen in a normal frame').toBeGreaterThan(0.1);
    expect(lit.map((v, k) => ({ frame: k, lit: v })).filter(x => x.lit < median * 0.5), 'frames with the effect item blank').toEqual([]);
  });
});

// ---- The failure dialog through the real Export button ------------------------------------------------------------------------------
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Export Video' });
const successOf = (page: Page) => page.getByRole('dialog', { name: 'Rendering Success!' });
const failedOf = (page: Page) => page.getByRole('dialog', { name: 'Export failed' });
const barOf = (page: Page) => page.getByRole('status', { name: 'Export progress' });
async function pressExport(page: Page) {
  await page.getByRole('button', { name: 'Export', exact: true }).click(); await expect(dialogOf(page)).toBeVisible();
  await dialogOf(page).getByRole('button', { name: 'Export', exact: true }).click();
}
/** The "Export failed" dialog (EC §12 l.39, l.315; lane A, from Xapp's client): the text and Close; no code shown, no "Try again". */
async function expectDialog(page: Page, code: string, shown = textOf(code)) {
  const dialog = failedOf(page); await expect(dialog).toBeVisible({ timeout: 90_000 });
  const { kind } = EC12[code], error = dialog.getByTestId('export-error');
  await expect(error).toHaveText(shown);
  await expect(error).toHaveAttribute('data-code', code);
  await expect(error).toHaveAttribute('data-kind', kind);
  await expect(dialog.getByTestId('export-error-code')).toHaveCount(0); await expect(dialog).not.toContainText('Error code');
  await expect(dialog.getByRole('button', { name: 'Try again', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Save to a file', exact: true }), 'only write failures offer a file').toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toHaveCount(1);
}
/** The stored name of an asset (the precheck names files by it). */
const assetName = (page: Page, id: string) => page.evaluate(async id => { const p = '/src/store/database.ts', { projectStore } = await import(p); return (await projectStore.library()).assets.find((a: { id: string }) => a.id === id)!.name as string; }, id);
/** open() returns a name the dialog must not show: the precheck dialogs show the fixed §12 row text, with no names (EC §12 l.319,
 *  l.320, l.323; lane A 08:21, pick 3; lane R a5). MISSING_LOCAL_FILES opens the relink dialog instead (its own test below). */
const cases: { code: string; name: string; open: (page: Page) => Promise<string | void> }[] = [
  { code: 'LOCAL_STORAGE_UNAVAILABLE', name: 'R2: store.media.read of the live store throws a plain Error (stubbed after the editor opened); the row text, no file name', open: async page => {
    const { assets } = await imageProject(page);
    await page.evaluate(async () => { const p = '/src/store/database.ts', { projectStore } = await import(p); projectStore.media.read = async () => { throw new Error('disk exploded'); }; });
    return assetName(page, assets.img);
  } },
  { code: 'UNRESOLVED_MEDIA', name: 'R2: an image item that was never linked to an asset; the row text, no item name', open: async page => {
    await openEditor(page, imageDoc(2000, 30), 'T16 unresolved');
    return 'for img'; // mkDoc names an item by its id (t16a-support.ts)
  } },
  { code: 'UNSUPPORTED_INPUT', name: 'R7: a "video" whose bytes no demuxer reads (the real audio stage meets it first and keeps the code)', open: async page => { await videoProject(page, notAVideo()); } },
  { code: 'DECODE_ERROR', name: 'R7: an MP4 with a good index and noise for sample data fails in WebCodecs and again in WASM', open: async page => { await videoProject(page, brokenData(), 2000); } },
];
for (const c of cases) {
  test(`W10 dialog ${c.code} (${c.name}): "Export failed" shows the §12 text and Close, no code and no "Try again" (EC §12 table l.39, l.315; lane A)`, async ({ page }) => {
    const name = await c.open(page);
    await pressExport(page);
    await expectDialog(page, c.code);
    if (name) await expect(failedOf(page)).not.toContainText(name);
  });
}

test('W10 A MISSING_LOCAL_FILES: the OPFS file of the used asset is removed after the editor opened; the relink dialog (no "Export failed") names it, 1 of 1; Locate file with the same original closes it and starts nothing; the next export succeeds (lane A 08:21; lane R a5; own words)', async ({ page }) => {
  const { assets } = await imageProject(page), file = await assetName(page, assets.img);
  await page.evaluate(async id => { const p = '/src/store/database.ts', { projectStore } = await import(p); await projectStore.media.remove('asset', id); }, assets.img);
  await pressExport(page);
  const relink = page.getByRole('dialog', { name: 'Relink missing file' });
  await expect(relink).toBeVisible({ timeout: 90_000 }); await expect(failedOf(page)).toHaveCount(0);
  await expect(relink.getByTestId('relink-name')).toHaveText(file); await expect(relink).toContainText('File 1 of 1');
  await expect(relink.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(1);
  const chooser = page.waitForEvent('filechooser');
  await relink.getByRole('button', { name: 'Locate file', exact: true }).click();
  await (await chooser).setFiles(media('pattern.png'));
  await expect(relink).toHaveCount(0, { timeout: 30_000 });
  await expect(barOf(page)).toHaveCount(0); await expect(successOf(page)).toHaveCount(0); await expect(failedOf(page)).toHaveCount(0); // no automatic retry
  await pressExport(page);
  await expect(successOf(page)).toBeVisible({ timeout: 90_000 }); // relinked: the export reads the file again
});

test('R6 ASSETS_STILL_UPLOADING: the used asset\'s processing_status is "uploading"; no "Export failed" dialog, an 8000 ms notice with the count and the name, and no automatic retry (lane A 08:21, B; own words)', async ({ page }) => {
  const { assets } = await imageProject(page), file = await assetName(page, assets.img);
  await page.evaluate(async id => { const p = '/src/store/database.ts', { projectStore } = await import(p); await projectStore.updateAsset(id, (a: object) => ({ ...a, processing_status: 'uploading' })); }, assets.img);
  await pressExport(page);
  const notice = page.getByText(`1 clip is still uploading: ${file}. Export again once it has finished uploading.`, { exact: true });
  await expect(notice).toBeVisible({ timeout: 90_000 });
  await expect(failedOf(page)).toHaveCount(0); await expect(barOf(page)).toHaveCount(0);
  await expect(notice).toHaveCount(0, { timeout: 12_000 }); // dismissed after 8000 ms
  await expect(barOf(page)).toHaveCount(0); await expect(successOf(page)).toHaveCount(0); // nothing started again
});

test('R2 SUPERSEDED: a second export of the project started while the first runs ends the first as SUPERSEDED, which opens no "Export failed" dialog and no notice (EC §12 table: user_error, retry; no dialog)', async ({ page }) => {
  await imageProject(page);
  // The first export is held at frame 0 (the encoder reports a full queue until __hold is cleared), so it is still running when the second starts.
  await page.evaluate(`(() => {
    window.__hold = true;
    const d = Object.getOwnPropertyDescriptor(VideoEncoder.prototype, 'encodeQueueSize');
    Object.defineProperty(VideoEncoder.prototype, 'encodeQueueSize', { configurable: true, get() { return window.__hold ? 99 : d.get.call(this); } });
  })()`);
  await pressExport(page);
  await expect(barOf(page)).toBeVisible();
  // Second export: the editor's Export button when the UI offers it while a job runs; else the same project's startExport (same project key).
  const button = page.getByRole('button', { name: 'Export', exact: true }), viaUi = await button.count() > 0 && await button.isEnabled();
  test.info().annotations.push({ type: 'second-export', description: viaUi ? 'through the Export button' : 'through startExport (the button is not offered while a job runs)' });
  if (viaUi) await pressExport(page);
  else await page.evaluate(`(async () => {
    const s = '/src/store/database.ts', e = '/src/export/index.ts', { projectStore } = await import(s), ex = await import(e);
    const id = location.pathname.split('/').pop(), { document } = await projectStore.read(id);
    ex.startExport({ store: projectStore, doc: document, title: 'T16 second export' });
  })()`);
  await page.evaluate('window.__hold = false');
  if (viaUi) await expect(successOf(page)).toBeVisible({ timeout: 90_000 });
  else await expect(barOf(page)).toHaveCount(0, { timeout: 90_000 });
  await page.waitForTimeout(500);
  await expect(failedOf(page)).toHaveCount(0);
  await expect(page.getByText(/^Export failed: /)).toHaveCount(0);
});
