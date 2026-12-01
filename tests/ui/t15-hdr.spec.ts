// SPDX-License-Identifier: AGPL-3.0-only
// T15 (deferred from T14, audit F-15 item 3): an HDR10 PQ and an HLG clip "show" in the preview without error (T14 acceptance l.81).
// Written-spec oracle: no page error; the paused stage paints frame 15 exactly (data-exact="true"); the picture is not black (luma
// spread of the stage crop > 20, as the L10 export check). Logged only, never asserted: the worst ΔE2000 of the stage against
// referencePixel (tests/colour-reference.ts) of ffmpeg's decode of source frame 15, on 8 × 4 patch means, when the stage is the
// source's size. The S5 file is used when the fixture store has it, else the media-fixtures stand-in (320×180, 30 fps, 1 s).
import { test, expect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { deltaE2000, lab, referencePixel } from '../colour-reference';
import { ffmpegAvailable, ffprobe, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { canvasSizeOf, crop, fixture, hasStore, haveFile, openWithVideos, seekMs, shown, videoDoc } from './t15-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the stand-ins and decodes the reference frame');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

type Rgb = { width: number; height: number; rgb: Uint8Array };
/** Worst ΔE2000 over 8 × 4 patch means, and PSNR (copied from t14-review.spec.ts). */
function compare(a: Rgb, b: Rgb) {
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  let worst = 0, se = 0;
  for (let py = 0; py < 4; py++) for (let px = 0; px < 8; px++) {
    const sa = [0, 0, 0], sb = [0, 0, 0]; let n = 0;
    for (let y = Math.floor(py * a.height / 4) + 1; y < Math.floor((py + 1) * a.height / 4) - 1; y++) for (let x = Math.floor(px * a.width / 8) + 1; x < Math.floor((px + 1) * a.width / 8) - 1; x++) {
      const o = (y * a.width + x) * 3; for (let c = 0; c < 3; c++) { sa[c] += a.rgb[o + c] / 255; sb[c] += b.rgb[o + c] / 255; } n++;
    }
    if (n) worst = Math.max(worst, deltaE2000(lab(sa.map(v => v / n)), lab(sb.map(v => v / n))));
  }
  for (let i = 0; i < a.rgb.length; i++) se += (a.rgb[i] - b.rgb[i]) ** 2;
  return { worstDeltaE: worst, psnr: 10 * Math.log10(255 * 255 / (se / a.rgb.length || 1e-9)) };
}
/** referencePixel of ffmpeg's yuv420p10le decode of source frame k (built as t14-review.spec.ts F13 l.150-155 does). */
function hdrReference(file: string, k: number, transfer: 'pq' | 'hlg', w: number, h: number): Rgb {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', `select=eq(n\\,${k})`, '-fps_mode', 'passthrough', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'yuv420p10le', '-'], { maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(String(r.stderr));
  const raw = r.stdout as Buffer, Y = new Uint16Array(raw.buffer, raw.byteOffset, w * h), U = new Uint16Array(raw.buffer, raw.byteOffset + w * h * 2, w * h / 4), V = new Uint16Array(raw.buffer, raw.byteOffset + w * h * 2.5, w * h / 4);
  const rgb = new Uint8Array(w * h * 3); for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const c = (y >> 1) * (w >> 1) + (x >> 1); referencePixel(Y[y * w + x], U[c], V[c], transfer).forEach((v, i) => { rgb[(y * w + x) * 3 + i] = Math.round(v * 255); }); }
  return { width: w, height: h, rgb };
}

const CLIPS = [
  { name: 'HDR10 PQ', s5: 'S5b-hdr10-pq-hevc10.mp4', stand: 'hevc10-pq.mp4', transfer: 'pq' },
  { name: 'HLG', s5: 'S5c-hlg-hevc10.mp4', stand: 'hevc10-hlg.mp4', transfer: 'hlg' },
] as const;
for (const c of CLIPS) {
  test(`HDR preview, ${c.name} (${c.s5}): frame 15 is painted exactly, is not black, no page error; ΔE2000 to referencePixel(…, '${c.transfer}') logged (written-spec oracle: T14 acceptance l.81)`, async ({ page }) => {
    const s5 = hasStore ? fixture('synthetic', c.s5) : '', store = !!s5 && haveFile(s5), file = store ? s5 : media(c.stand);
    test.info().annotations.push({ type: 'source', description: file });
    // Harness waits, not bounds. A store file takes L10's values: T14 sends HDR sources down its WASM path and S5b ingest took about
    // 113 s there (t16a-remux.spec.ts L10), so the test gets 600 s, the settle poll 480 s and the first exact frame 60 s. The stand-ins
    // keep the t15-eac3 values.
    if (store) test.setTimeout(600_000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    // The project is the source's size (videoDoc defaults to 1080×1920), so the ΔE log below runs on the 320×180 stand-ins.
    const p = ffprobe(file), v = p.streams.find(s => s.codec_type === 'video')!, src = { ms: Math.round(Number(p.format.duration) * 1000) }, size = { width: Number(v.width), height: Number(v.height) };
    // useProxy false: by default the preview takes T14's SDR proxy (media/resolver.ts:12, :18), and the stage marks only an original HDR (render/sources.ts:46).
    await openWithVideos(page, videoDoc([{ id: 'vid', to: src.ms, sourceDuration: src.ms, details: { useProxy: false } }], { duration: src.ms, size }), { vid: { path: file } }, 'T15 HDR');
    await expect.poll(() => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.library()).assets.every((a: { processing_status: string }) => a.processing_status === 'ready' || a.processing_status === 'failed'); }), { timeout: store ? 480_000 : 90_000 }).toBe(true);
    await seekMs(page, 500); // frame 15 at 30 fps
    await shown(page, 15, 0, store ? 60_000 : 15000);
    // Precondition: the HDR original was painted, not only requested. itemMedia returns the cached ItemMedia per mediaKey
    // (render/sources.ts:27-28, :37-39) and reads the asset row from the store itself, ignoring its asset argument (:35-36),
    // so with the stage's own store and document item (editor/preview-stage.tsx:58, 90) it is the object the stage drew from;
    // readyMedia is set only once the stage's request resolved (sources.ts:50 sets it, :59 reads it).
    const painted = await page.evaluate(async () => {
      const s = '/src/render/sources.ts', d = '/src/store/database.ts', e = '/src/editor.tsx';
      const [{ itemMedia, readyMedia }, { projectStore }, { activeSession }] = await Promise.all([import(s), import(d), import(e)]);
      const item = activeSession.document.items.find((i: { id: string }) => i.id === 'vid'), asset = (await projectStore.library()).assets.find((a: { id: string }) => a.id === item?.metadata?.assetId);
      const before = readyMedia(item, asset), m = await itemMedia(projectStore, item, asset);
      return { kind: m.kind, hdr: m.hdr, stageObject: !!before && before === m };
    });
    expect(painted, 'the stage drew the HDR original (ItemMedia kind and hdr)').toEqual({ kind: 'original', hdr: true, stageObject: true });
    const stage = await canvasSizeOf(page), px = await crop(page, 0, 0, stage.width, stage.height);
    let lo = 255, hi = 0;
    for (let i = 0; i < px.length; i += 4) { const y = 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; lo = Math.min(lo, y); hi = Math.max(hi, y); }
    console.log(`F-15 HDR preview ${c.name}: stage ${stage.width}×${stage.height}, luma spread ${(hi - lo).toFixed(1)}`);
    expect(hi - lo, 'the stage is not black (luma spread)').toBeGreaterThan(20);
    expect(errors, 'no page errors').toEqual([]);
    // Log only: a failure here is logged, never a test failure, and runs after the asserts.
    try {
      if (stage.width === size.width && stage.height === size.height) {
        const rgb = new Uint8Array(stage.width * stage.height * 3);
        for (let p = 0; p < stage.width * stage.height; p++) for (let k = 0; k < 3; k++) rgb[p * 3 + k] = px[p * 4 + k];
        const d = compare({ ...stage, rgb }, hdrReference(file, 15, c.transfer, size.width, size.height));
        console.log(`F-15 HDR preview ${c.name}: frame 15 ΔE ${d.worstDeltaE.toFixed(2)} PSNR ${d.psnr.toFixed(1)} dB (logged, not asserted)`);
      } else console.log(`F-15 HDR preview ${c.name}: ΔE not logged, the stage is ${stage.width}×${stage.height} and the source ${size.width}×${size.height}`);
    } catch (e) { console.log(`F-15 HDR preview ${c.name}: ΔE log failed: ${String((e as Error)?.message ?? e)}`); }
  });
}
