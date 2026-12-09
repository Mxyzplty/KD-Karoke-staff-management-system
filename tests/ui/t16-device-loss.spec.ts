// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 R28: WebGPU device loss mid-export, no blank frame (T16a notes O10). Moved unchanged from t16-failures.spec.ts: its
// test.use({ channel, launchOptions }) forces a new worker, which Playwright allows only at the top level of a file (as
// t10-render-webgpu.spec.ts l.20), so the group has a file of its own. The skip, timeout and tour lines are t16-failures.spec.ts's.
// Oracle: "O10" = T16a export pipeline core notes §5 O10 (a device loss must never write a blank frame).
// Not run by the author (lane rule: Playwright runs need lane A's heavy slot).
import { test, expect, type Page, type TestInfo } from '@playwright/test';
import { ffmpegAvailable, media } from '../media-fixtures';
import { skipTour } from './t02-support';
import { grayscale } from './t10-failures-support';
import { completed, decodeRgba, mkDoc, runExport, setup } from './t16a-support';
import { writeFile } from 'node:fs/promises';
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
    // T16 R28 item 43: the device is destroyed inside the pipeline's checkpoint just before frame index 10's first composite(), in the same JS turn as that draw.
    let run!: R28Run, trace: R28Trace | undefined;
    try { run = await runExport(page, id, {}, r28Hook(10)); }
    finally { trace = await r28Read(page); if (trace) await r28Save(test.info(), trace); } // r28-loss-timeline.json, attached before any result check
    const result = completed(run);
    expect(trace, 'the loss timeline was read back from the page').toBeDefined();
    const t = trace!, w = r28Window(t);
    expect(t.injections, 'the device was destroyed once').toBe(1);
    expect(t.preCount, 'the loss count is unchanged from the baseline to the target draw').toBe(t.baseline);
    expect(w.firstEnd?.backend, 'the target frame was first composited on WebGPU').toBe('webgpu');
    expect(w.ordered, `destroy returns, then the target frame's first composite starts and ends, then the loss callback counts, then the first post-yield checkpoint (seq ${JSON.stringify(w.seq)})`).toBe(true);
    expect(w.postYield?.count, 'the first post-yield checkpoint observes the increase').toBeGreaterThan(t.baseline);
    const lost = { before: t.baseline, after: t.final, backend: t.preBackend, frame: t.target };
    expect(lost.backend, 'the loss hit a WebGPU frame').toBe('webgpu');
    expect(lost.after, `a loss was reported (at progress frame ${lost.frame})`).toBeGreaterThan(lost.before);
    const { width, height } = result.size, frames = decodeRgba(run.file!, width, height);
    expect(frames.length).toBe(result.frames);
    const lit = frames.map(f => { let n = 0; for (let i = 0; i < f.length; i += 4) if (Math.max(f[i], f[i + 1], f[i + 2]) > LIT) n++; return n / (width * height); });
    const median = [...lit].sort((a, b) => a - b)[lit.length >> 1];
    expect(median, 'the picture is on screen in a normal frame').toBeGreaterThan(0.1);
    expect(lit.map((v, k) => ({ frame: k, lit: v })).filter(x => x.lit < median * 0.5), 'frames with the effect item blank').toEqual([]);
    expect(t.redraws, 'the injected frame was redrawn').toBeGreaterThanOrEqual(1);
  });
});

// ---- R28 item 43 helpers: the loss timeline (design 67218b89, "Shared trigger and observations").
type R28Event = { seq: number; t: number; type: 'destroy' | 'composite-start' | 'composite-end' | 'post-yield' | 'loss'; frame?: number; redraw?: boolean; backend?: string | null; count: number };
type R28Trace = { target: number; baseline: number; final: number; preBackend: string | null; preCount: number | null; injections: number; redraws: number; events: R28Event[] };
type R28Run = Awaited<ReturnType<typeof runExport>>;
/** The page-side hook body (t16a-support runExport): subscribes to the real loss callback, and returns the pipeline's
 *  onDrawCheckpoint, which destroys the device (not awaited) at the first composite-start of frame index `target`. */
function r28Hook(target: number) {
  return `
    const f = '/src/render/effects.ts', fx = await import(f), target = ${target};
    const t = { target, baseline: fx.effectsDeviceLosses(), preBackend: null, preCount: null, injections: 0, events: [] };
    const push = (type, o) => { t.events.push({ seq: t.events.length, t: performance.now(), type, ...o }); };
    let count = t.baseline;
    t.off = fx.onEffectsBackendChange(() => { const c = fx.effectsDeviceLosses(); if (c !== count) { count = c; push('loss', { count: c }); } });
    window.__r28 = t;
    return { onDrawCheckpoint: p => {
      if (p.stage === 'composite-start' && p.frame === target && !p.redraw && t.injections === 0) {
        t.preBackend = p.backend; t.preCount = p.losses; t.injections++;
        void fx.loseEffectsDevice();
        push('destroy', { frame: p.frame, count: fx.effectsDeviceLosses() });
      }
      push(p.stage, { frame: p.frame, redraw: p.redraw, backend: p.backend, count: p.losses });
    } };`;
}
/** Reads the trace and removes its loss listener; undefined when the page is not reachable or the hook never ran. */
async function r28Read(page: Page): Promise<R28Trace | undefined> {
  const raw = await page.evaluate(async () => {
    const e = '/src/render/effects.ts', fx = await import(e);
    const t = (window as unknown as { __r28?: Omit<R28Trace, 'final' | 'redraws'> & { off(): void } }).__r28;
    if (!t) return null;
    t.off();
    return { target: t.target, baseline: t.baseline, final: fx.effectsDeviceLosses() as number, preBackend: t.preBackend, preCount: t.preCount, injections: t.injections, events: t.events };
  }).catch(() => null);
  return raw ? { ...raw, redraws: raw.events.filter(e => e.type === 'composite-end' && e.frame === raw.target && e.redraw).length } : undefined;
}
/** Writes r28-loss-timeline.json to the test's output directory and attaches it to the row. */
async function r28Save(info: TestInfo, trace: R28Trace) {
  const file = info.outputPath('r28-loss-timeline.json');
  await writeFile(file, JSON.stringify(trace, null, 2));
  await info.attach('r28-loss-timeline.json', { path: file, contentType: 'application/json' });
}
/** The loss window: the destroy, the target frame's first composite start and end, the first counted loss, and the first
 *  post-yield checkpoint of that composite, with their sequence numbers (-1 when missing) and whether they are in that order. */
function r28Window(t: R28Trace) {
  const first = (p: (e: R28Event) => boolean) => t.events.find(p), target = (e: R28Event) => e.frame === t.target && !e.redraw;
  const destroy = first(e => e.type === 'destroy'), firstStart = first(e => e.type === 'composite-start' && target(e)), firstEnd = first(e => e.type === 'composite-end' && target(e));
  const loss = first(e => e.type === 'loss' && e.count > t.baseline), postYield = first(e => e.type === 'post-yield' && target(e));
  const seq = [destroy, firstStart, firstEnd, loss, postYield].map(e => e?.seq ?? -1);
  return { destroy, firstStart, firstEnd, loss, postYield, seq, ordered: seq.every((s, i) => s >= 0 && (i === 0 || s > seq[i - 1])) };
}
