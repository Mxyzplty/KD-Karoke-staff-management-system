// SPDX-License-Identifier: AGPL-3.0-only
// T31 acceptance 7: the 60 s caption play shared by t15-playback-captions.spec.ts (test A) and t15-playback-captions-b.spec.ts
// (test B): the timeline, play() with every bound, and the worker option that gives each file its own browser. The oracles are in
// the header of t15-playback-captions.spec.ts.
import { test as base, expect, type Page } from '@playwright/test';
import { S1, openWithVideos, videoDoc } from './t15-support';

/** Each file that calls play() sets its own value of captionPlay at its top level. No test reads it: Playwright starts a new worker,
 *  so a new browser, for a file whose worker-scoped option differs. */
export const test = base.extend<object, { captionPlay: string }>({ captionPlay: ['', { scope: 'worker', option: true }] });

const SECONDS = 60, FPS = 30, CAPTION_MS = 2000, MAX_BROWSER_AGE_S = 115;
const clips = ['v1', 'v2'].flatMap(track => Array.from({ length: 6 }, (_, k) => ({ id: `${track}-${k}`, track, from: k * 10000, to: (k + 1) * 10000, sourceDuration: 10000 })));
const p = (v: unknown) => ({ defaultValue: v, keyframes: [] });
/** Test A's timeline, plus (with captions) a caption track C1 above V2: one caption per 2 s, every second one "multiply". */
export function timeline(captions: boolean) {
  const d = videoDoc(clips, { duration: SECONDS * 1000 });
  if (!captions) return d;
  const items = Array.from({ length: SECONDS * 1000 / CAPTION_MS }, (_, k) => {
    const text = `Caption ${k + 1}`, words = [{ text, startMs: 0, endMs: CAPTION_MS, sourceStartMs: 0, sourceEndMs: CAPTION_MS }];
    return {
      id: `cap-${k}`, type: 'caption', trackId: 'c1', display: { from: k * CAPTION_MS, to: (k + 1) * CAPTION_MS }, trim: { from: 0, to: CAPTION_MS }, playbackRate: 1, masks: [], effects: [],
      metadata: { captionMode: 'detached' },
      details: { text, words, fontFamily: 'Roboto-Bold', fontFamilyDisplay: 'Roboto', renderMode: 'default', renderConfig: {}, ...(k % 2 ? { blendMode: 'multiply' } : {}) },
      properties: { fontSize: p(120), fontWeight: p('700'), color: p('#FF8000'), backgroundColor: p('transparent'), borderWidth: p(0), textAlign: p('center'), scale: p(1), rotation: p(0), positionX: p(0), positionY: p(1500), width: p(1080), height: p(300), opacity: p(1) },
    };
  });
  const c1 = { id: 'c1', name: 'C1', kind: 'caption', muted: false, solo: false, locked: false, hidden: false, volume: 1 };
  return { ...d, tracks: [...d.tracks, c1], layerOrder: [...d.layerOrder, { type: 'track', id: 'c1' }], items: [...d.items, ...items] };
}

type Gap = { gapMs: number; atMs: number; playheadMs: number | null };
type LongTask = { startMs: number; durationMs: number; playheadMs: number | null };
type Counted = { __runFillText: number; __rafGaps: Gap[]; __rafLast: number; __longTasks: LongTask[]; __longTaskType: boolean; __view?: () => { playheadMs: number } };
export async function play(page: Page, captions: boolean, label: string) {
  // Counts the fillText calls on a run canvas's context (the stage's canvas.run elements), from the first document on. Information
  // only: records each gap between animation frames longer than one frame (1000 / FPS ms: any such gap can skip an index), from the
  // frame timestamps the rAF callbacks receive: the gap, the late frame's timestamp atMs (the time origin of a long task's
  // startTime) and the view's playheadMs (editor/view.ts) as the late frame starts, i.e. after the paint of the last frame.
  await page.addInitScript(() => {
    const w = window as unknown as Counted, proto = CanvasRenderingContext2D.prototype, fillText = proto.fillText;
    w.__runFillText = 0;
    proto.fillText = function (this: CanvasRenderingContext2D, ...args: Parameters<typeof fillText>) {
      if (this.canvas?.classList?.contains('run')) w.__runFillText++;
      return fillText.apply(this, args);
    };
    const raf = window.requestAnimationFrame.bind(window);
    w.__rafGaps = []; w.__rafLast = 0;
    window.requestAnimationFrame = (callback: FrameRequestCallback) => raf(ts => {
      if (ts !== w.__rafLast) {
        if (w.__rafLast && ts - w.__rafLast > 1000 / 30) w.__rafGaps.push({ gapMs: Math.round((ts - w.__rafLast) * 10) / 10, atMs: Math.round(ts * 10) / 10, playheadMs: w.__view ? w.__view().playheadMs : null });
        w.__rafLast = ts;
      }
      callback(ts);
    });
    // Information only: main-thread long tasks (startTime and duration, 0.1 ms) with the view's playheadMs when the entry is
    // seen. A long task (>= 50 ms) overlapping a gap (atMs - gapMs .. atMs) puts the stall on the main thread; none overlapping it
    // means the gap is not one long main-thread task.
    w.__longTasks = []; w.__longTaskType = PerformanceObserver.supportedEntryTypes.includes('longtask');
    const tenth = (x: number) => Math.round(x * 10) / 10;
    if (w.__longTaskType) new PerformanceObserver(list => {
      for (const e of list.getEntries()) w.__longTasks.push({ startMs: tenth(e.startTime), durationMs: tenth(e.duration), playheadMs: w.__view ? w.__view().playheadMs : null });
    }).observe({ type: 'longtask', buffered: false });
  });
  await openWithVideos(page, timeline(captions), Object.fromEntries(clips.map(c => [c.id, { path: S1() }])), `T31 ${label}`);
  await expect.poll(() => page.evaluate(async () => { const p = '/src/store/database.ts'; const { projectStore } = await import(p); return (await projectStore.library()).assets.every((a: { processing_status: string }) => a.processing_status === 'ready' || a.processing_status === 'failed'); }), { timeout: 120_000 }).toBe(true);
  await page.waitForTimeout(1500);
  await page.evaluate(async () => { const p = '/src/render/playback.ts'; (await import(p)).resetPlaybackStats(); });
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.evaluate(async () => {
    const w = window as unknown as Counted, v = '/src/editor/view.ts';
    w.__view = (await import(v)).view;
    w.__runFillText = 0; w.__rafGaps = []; w.__rafLast = 0; w.__longTasks = [];
  });
  // process.uptime() is the age of this Playwright worker, which started its browser: the browser is never older than this. A slow import before Play counts too.
  const age = process.uptime();
  expect(age + SECONDS, `this browser may be ${age.toFixed(1)} s old, so a ${SECONDS} s play could reach the age of about 120 s at which Chromium starts its DirectX information process and one frame is late (T31 revision 4). Either other tests ran in this browser first (start this play in a new browser) or the import before Play was slow`).toBeLessThan(MAX_BROWSER_AGE_S);
  const t0 = Date.now();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
  if (captions) await expect.poll(() => page.$$eval('canvas.run', els => els.some(e => ((e as HTMLCanvasElement).dataset.tracks ?? '').split(' ').includes('c1'))), { message: 'playing: a run canvas lists the caption track', timeout: 5000 }).toBe(true);
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: (SECONDS + 30) * 1000 }); // it pauses itself at the end
  const wall = (Date.now() - t0) / 1000;
  const stats = await page.evaluate(async () => { const p = '/src/render/playback.ts'; return { ...(await import(p)).playbackStats } as Record<string, number>; });
  const drawn = await page.evaluate(() => (window as unknown as Counted).__runFillText);
  const { gaps, tasks, observed } = await page.evaluate(() => { const w = window as unknown as Counted; return { gaps: w.__rafGaps, tasks: w.__longTasks, observed: w.__longTaskType }; });
  const slow = `rAF gaps > 1 frame ${JSON.stringify(gaps)}; long tasks${observed ? '' : ' (longtask not supported)'} ${JSON.stringify(tasks)}`;
  const fps = stats.painted / SECONDS;
  console.log(`T31 ${label} playback: wall ${wall.toFixed(1)} s, fps ${fps.toFixed(2)}, run-canvas fillText ${drawn}, ${slow}, stats ${JSON.stringify(stats)}`);
  test.info().annotations.push({ type: 'measured', description: `${label}: fps ${fps.toFixed(2)}; maxRafGapMs ${stats.maxRafGapMs}; maxDriftMs ${stats.maxDriftMs}; run-canvas fillText ${drawn}; ${slow}; ${JSON.stringify(stats)}` });
  expect(stats.skipped, `frame indices never painted; ${slow}`).toBe(0);
  expect(stats.notReady, `draws with no picture yet; ${slow}`).toBe(0);
  expect(stats.failed, `draws that showed the grey failed picture; ${slow}`).toBe(0);
  expect(stats.droppedVideoFrames, `dropped video frames; ${slow}`).toBe(0);
  expect(Math.abs(fps - FPS), `fps ${fps}; ${slow}`).toBeLessThanOrEqual(2);
  expect(stats.resyncs, `element resyncs; ${slow}`).toBe(0);
  expect(stats.maxDriftMs, `max drawn-frame drift from the master clock (ms); ${slow}`).toBeLessThan(1000 / FPS);
  expect(stats.lateMounts, `media elements made while the clock runs; ${slow}`).toBe(0);
  expect(errors, `page errors while playing; ${slow}`).toEqual([]);
  if (captions) expect(drawn, `caption glyph draws on the run canvas: fillText count ${drawn}, stats.painted ${stats.painted} (wanted >= painted - 1; the end frame at t = duration has no caption); ${slow}`).toBeGreaterThanOrEqual(stats.painted - 1);
  else expect(drawn, 'no fillText on a run canvas without captions').toBe(0);
}
