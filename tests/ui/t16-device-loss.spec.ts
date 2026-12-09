// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 R28: WebGPU device loss mid-export, no blank frame (T16a notes O10). Moved unchanged from t16-failures.spec.ts: its
// test.use({ channel, launchOptions }) forces a new worker, which Playwright allows only at the top level of a file (as
// t10-render-webgpu.spec.ts l.20), so the group has a file of its own. The skip, timeout and tour lines are t16-failures.spec.ts's.
// Oracle: "O10" = T16a export pipeline core notes §5 O10 (a device loss must never write a blank frame).
// Not run by the author (lane rule: Playwright runs need lane A's heavy slot).
import { test, expect } from '@playwright/test';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { grayscale } from './t10-failures-support';
import { completed, decodeRgba, mkDoc, runExport, setup } from './t16a-support';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the source clip');
test.setTimeout(120_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });
// T16_GPU=1 (set only by the R28 GPU kit): the confirmed GPU launch, gpu-probe project probe-spec-args as recorded (headed, its three args, no channel); the t12-oracle.spec.ts l.15 pattern. Unset: as before.
const gpu = process.env.T16_GPU === '1';
test.use(gpu ? { headless: false, launchOptions: { args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu'] } } : { channel: 'chromium', launchOptions: { args: ['--enable-unsafe-webgpu'] } });

test.describe('R28 / O10 device loss', () => {
  // The default test Chromium has no WebGPU: this group runs the browser as t10-render-webgpu.spec.ts does and skips when the page's effect
  // backend is not 'webgpu' (no adapter, or a fallback adapter the stage refuses).
  const LIT = 24; // a pixel counts as picture when its largest channel is above this (decoded black is 0–3 after H.264)
  test('R28 O10: loseEffectsDevice() (not awaited) at frame ≥ 10 of a 90-frame effect export → completed, and no frame is blank (lit fraction ≥ 0.5 × the median frame\'s; median > 0.1)', async ({ page }) => {
    const doc = mkDoc([{ id: 'fx', type: 'image', from: 0, to: 3000, effects: [grayscale()] }], { fps: 30, size: { width: 160, height: 90 } });
    const { id } = await setup(page, doc, { fx: media('pattern.png') });
    const probe = await page.evaluate(async () => { const e = '/src/render/effects.ts', fx = await import(e); return { backend: await fx.setEffectsBackend('auto') as string | null, refusal: fx.webgpuRefusal() as string | null }; });
    // T16_GPU=1: the row's own adapter, requestAdapter() with no options (as effects.ts l.63), recorded before the skip as annotation 'gpu-adapter'; never thrown.
    const adapter = gpu ? await page.evaluate(async () => { try { const a = await (navigator as unknown as { gpu?: { requestAdapter(): Promise<{ info?: { vendor?: string; architecture?: string } } | null> } }).gpu?.requestAdapter(); return a ? { vendor: a.info?.vendor ?? null, architecture: a.info?.architecture ?? null } : { error: a === undefined ? 'no navigator.gpu' : 'no adapter' }; } catch (e) { return { error: String(e) }; } }) : null;
    if (adapter) test.info().annotations.push({ type: 'gpu-adapter', description: JSON.stringify(adapter) });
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
