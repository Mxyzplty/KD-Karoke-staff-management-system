// SPDX-License-Identifier: AGPL-3.0-only
// T36 harness, the vision model first: acceptance 1 (the scorer's vision rows on WebGPU), 2 (two runs identical), 3 (memory, D25) and
// 5 (time next to WASM). Run in this order, one test per invocation, so each half has a fresh browser (the peaks are lifetime peaks):
// --grep 'wasm half$', --grep 'webgpu half$', then --grep 'compare'. Each half writes T36_OUT/<half>.json; 'compare' needs no model.
// T36_OUT/<half>-progress.log gets each phase and each finished description as it arrives, so a timeout or a crash keeps them.
// --grep 'device loss' (acceptance 4 on a real device) stands alone.
// Both halves run the scorer's inputs (score.ts footageChecks: ffmpeg frames at t = 0.5 s, every 2 s, full size; 16 kHz mono PCM) in one
// worker, with every other model of the engine resident first, in the order of t19a-memory's 'engine-footage-gate'.
import { test, expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { SearchResponse, TranscriptionResult, VisualAnalysis } from '../../apps/web/src/analysis/types';
import { STORE, hasStore } from './t15-support';
import { closeServers, processMemory, serve, startSampler } from './t19a-memory-support';

const OUT = process.env.T36_OUT ?? '';
// The skip rule of t19a-memory.spec.ts, with this harness's own output folder: no gate and no CI runs it.
test.skip(!(hasStore && !!OUT && process.platform === 'win32'), 'a measurement: needs the fixture store, T36_OUT (the output folder) and Windows');
test.describe.configure({ retries: 0 });
test.setTimeout(5_400_000);
// The GPU launch of t16-gpu-export.spec.ts. Both halves use it, so the browser is the same.
test.use({ headless: false, launchOptions: { args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--force_high_performance_gpu'] } });
test.afterEach(closeServers);

const CLIPS = [{ id: 'tos-speech-45s', duration: 45 }, { id: 'tos-action-30s', duration: 30 }, { id: 'tos-credits-music-40s', duration: 40 }];
const MODELS = ['whisper', 'qwen3-asr', 'aligner', 'sound', 'vad', 'wespeaker', 'beat-this-fold0', 'vision', 'clip', 'embedding'].map(id => `T19a-${id}`);
const readKey = (): { clips: Record<string, unknown>; queries: { id: string; query: string }[] } => JSON.parse(readFileSync('fixtures/OT-3 search relevance key (C).json', 'utf8'));
/** FS-P03 Q09 and the FS-P03 mean are parked red (D41). They have a test of their own, so that they stay red and hide no other row. */
const PARKED = ['FS-P03 Q09', 'FS-P03 mean'];

type Input = { id: string; duration: number; width: number; height: number; times: number[]; sha256: string };
type Adapter = { vendor: string; architecture: string; device: string; description: string; fallback: boolean };
type Run = { analysis: VisualAnalysis; seconds: number; vision: string };
type Half = {
  inputs: Input[]; adapter: Adapter | null; backends: Record<string, string>; transcripts: Record<string, TranscriptionResult>; beats: unknown;
  /** Per clip: one run on WASM, two on WebGPU. */
  runs: Record<string, Run[]>;
  /** Two analyses of the speech clip's first frame (the scorer's `Determinism footage`). */
  repeat: Run[];
  searches: Record<string, { seconds: number; low: SearchResponse; medium: SearchResponse; high: SearchResponse }>;
};

const media = (file: string) => path.join(OUT, 'inputs', file);
/** score.ts frames() and pcm(), written to files the page fetches: `<clip>.rgba` (the frames one after the other) and `<clip>.f32`. */
function prepare(clip: typeof CLIPS[number], count = Infinity): Input {
  const file = path.join(STORE, 'corpus', clip.id + '.mp4');
  const { width, height } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', file], { encoding: 'utf8' })).streams[0] as { width: number; height: number };
  const times: number[] = [], frames: Buffer[] = [];
  for (let t = 0.5; t < clip.duration && times.length < count; t += 2) {
    times.push(t);
    frames.push(execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'], { maxBuffer: 32 * 1024 * 1024 }));
  }
  const pcm = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', 'pipe:1'], { maxBuffer: 512 * 1024 * 1024 });
  const rgba = Buffer.concat(frames);
  expect(rgba.length, `${clip.id}: every frame decoded`).toBe(times.length * width * height * 4);
  mkdirSync(path.join(OUT, 'inputs'), { recursive: true });
  writeFileSync(media(clip.id + '.rgba'), rgba); writeFileSync(media(clip.id + '.f32'), pcm);
  return { ...clip, width, height, times, sha256: createHash('sha256').update(rgba).update(pcm).digest('hex') };
}
async function open(page: Page, ids: string[], inputs: Input[]) {
  // As t19a-memory.spec.ts: a Vite hot-reload must not disturb the measurement.
  await page.route('**/@vite/client', route => route.fulfill({ contentType: 'application/javascript', body: '' }));
  await page.goto('/src/analysis/tools/check.html');
  return serve(page, ids, Object.fromEntries(inputs.flatMap(({ id }) => ['.rgba', '.f32'].map(kind => [id + kind, media(id + kind)]))));
}
/** Appended to the worker's served engine.ts, never to the checkout: posts the adapter behind the device that ONNX Runtime opens. */
const ADAPTER_HOOK = `
const t36 = new BroadcastChannel('t36'); let t36Device;
if (typeof GPUAdapter !== 'undefined') {
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    t36Device = await requestDevice.apply(this, args);
    const { vendor, architecture, device, description, isFallbackAdapter } = this.info;
    t36.postMessage({ adapter: { vendor, architecture, device, description, fallback: !!(isFallbackAdapter ?? this.isFallbackAdapter) } });
    return t36Device;
  };
}`;
const hookWorker = (page: Page, hook: string) => page.route('**/src/analysis/engine.ts*', async route => {
  const response = await route.fetch();
  await route.fulfill({ response, body: `${await response.text()}\n${hook}\n` });
});
/** Dedicated video memory of the GPU process now, in bytes (null: no reading). A model on a discrete GPU sits here, in no working set. */
function videoMemory(pid: number | undefined) {
  try { return Number(execFileSync('powershell', ['-NoProfile', '-Command', `((Get-Counter '\\GPU Process Memory(pid_${pid}_*)\\Dedicated Usage' -ErrorAction Stop).CounterSamples | Measure-Object CookedValue -Sum).Sum`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()) || null; } catch { return null; }
}
const save = (name: string, value: unknown) => writeFileSync(path.join(OUT, name), JSON.stringify(value, null, 2) + '\n');
const load = (half: string): Half => JSON.parse(readFileSync(path.join(OUT, `${half}.json`), 'utf8'));

for (const half of ['wasm', 'webgpu'] as const) test(`${half} half`, async ({ page }) => {
  const inputs = CLIPS.map(clip => prepare(clip)), requests = await open(page, MODELS, inputs);
  await hookWorker(page, ADAPTER_HOOK);
  const stopSampler = await startSampler(page, path.join(OUT, `${half}-samples.csv`).replace(/\//g, '\\'));
  const phases: { t: number; text: string }[] = [], progress = path.join(OUT, `${half}-progress.log`);
  writeFileSync(progress, '');
  page.on('console', message => {
    const text = message.text();
    if (text.startsWith('[phase]')) phases.push({ t: Date.now(), text });
    if (/^\[(phase|run)\]/.test(text)) appendFileSync(progress, `${new Date().toISOString()} ${text}\n`);
  });
  const result = await page.evaluate(async ({ inputs, webgpu, queries }): Promise<Half> => {
    const { AnalysisWorker } = await import('/src/analysis/worker-client.ts' as string);
    const channel = new BroadcastChannel('t36'); let adapter: Adapter | null = null;
    channel.onmessage = ({ data }) => { adapter = data.adapter ?? adapter; };
    const bytes = async (file: string) => (await fetch('/t19a-media/' + file)).arrayBuffer();
    const pcm = async (id: string) => ({ sampleRate: 16000, channels: 1, data: [new Float32Array(await bytes(id + '.f32'))] });
    const worker = new AnalysisWorker();
    await worker.init({ modelRoot: '/t19a-models/', device: 'wasm', ...(webgpu ? { webgpu: ['vision'] } : {}) });
    const transcripts: Half['transcripts'] = {}, runs: Half['runs'] = {}, repeat: Run[] = [], searches: Half['searches'] = {};
    for (const { id } of inputs) { console.log(`[phase] transcribe ${id}`); transcripts[id] = (await worker.run({ task: 'transcribe', pcm: await pcm(id) })).value; }
    // BeatThis is loaded to have the whole engine resident; its beats are compared between the halves (sameBeats) and scored nowhere here.
    const music = inputs[2].id;
    console.log('[phase] beats'); const beats = (await worker.run({ task: 'beats', pcm: await pcm(music), asset: { type: 'audio', filename: music + '.mp4' } })).value;
    const describe = async (name: string, frames: unknown[], duration: number): Promise<Run> => {
      const reply = await worker.run({ task: 'describe', frames, duration });
      const run = { analysis: reply.value, seconds: reply.elapsedMs / 1000, vision: reply.backends.vision };
      console.log(`[run] ${JSON.stringify({ name, ...run })}`);
      return run;
    };
    for (const { id, duration, width, height, times } of inputs) {
      const all = await bytes(id + '.rgba'), size = width * height * 4;
      const frames = times.map((timestamp, i) => ({ timestamp, width, height, data: new Uint8ClampedArray(all.slice(i * size, (i + 1) * size)) }));
      runs[id] = [];
      for (let run = 0; run < (webgpu ? 2 : 1); run++) { console.log(`[phase] describe ${id} run ${run + 1}`); runs[id].push(await describe(`${id} run ${run + 1}`, frames, duration)); }
      if (id === inputs[0].id) for (let run = 0; run < 2; run++) repeat.push(await describe(`${id} first frame ${run + 1}`, frames.slice(0, 1), duration));
      await worker.run({ task: 'index', asset: { id, filename: id + '.mp4', type: 'video', duration, projectIds: ['corpus'] }, analysis: runs[id][0].analysis, transcript: transcripts[id].transcript });
    }
    console.log('[phase] search');
    let backends: Record<string, string> = {};
    for (const { id, query } of queries) {
      const search = async (threshold: 'low' | 'medium' | 'high') => { const reply = await worker.run({ task: 'search', request: { query, projectId: 'corpus', mode: 'general', options: { threshold, limit: 30 } } }); backends = reply.backends; return reply.value as SearchResponse; };
      const start = performance.now(), medium = await search('medium'), seconds = (performance.now() - start) / 1000;
      searches[id] = { seconds, medium, low: await search('low'), high: await search('high') };
    }
    return { inputs, adapter, backends, transcripts, beats, runs, repeat, searches }; // the worker stays open for the memory readings
  }, { inputs, webgpu: half === 'webgpu', queries: readKey().queries });
  const memory = await processMemory(page), gpuMemory = await processMemory(page, 'GPU'), gpuDedicatedBytes = videoMemory(gpuMemory[0]?.pid);
  stopSampler();
  const peak = Math.max(...memory.map(m => m.peakWorkingSetBytes));
  // Written before any check, so a red run leaves its numbers.
  save(`${half}.json`, { half, finishedAt: new Date().toISOString(), remoteRequests: requests.remote(), qwenFileRequests: requests.qwen(), peakWorkingSetBytes: peak, memory, gpuMemory, gpuDedicatedBytes, phases, ...result });
  expect.soft(requests.remote(), 'remote requests').toBe(0);
  expect.soft(requests.qwen(), 'Qwen3-ASR file requests: the whole engine was resident').toBeGreaterThan(0);
  expect.soft(gpuMemory.length, 'GPU process readings (recorded, no limit)').toBeGreaterThan(0);
  const described = [...Object.values(result.runs).flat(), ...result.repeat];
  expect.soft(described.map(run => run.vision), 'the backend of every description').toEqual(described.map(() => half));
  if (half === 'wasm') return;
  expect.soft(result.adapter, 'the adapter ONNX Runtime opened').not.toBeNull();
  expect.soft(result.adapter?.fallback, 'a fallback adapter').toBe(false);
  expect.soft(JSON.stringify(result.adapter), 'a software adapter').not.toMatch(/swiftshader|llvmpipe|basic render/i);
  // Acceptance 2: descriptions, times, tags, summary and vectors, value by value.
  for (const [id, [first, second]] of Object.entries(result.runs)) expect.soft(second.analysis, `${id}: two WebGPU runs`).toEqual(first.analysis);
  // Acceptance 3, as t19a-memory.spec.ts reads D25: the largest renderer peak, in decimal GB.
  expect.soft(peak, 'peak working set (bytes)').toBeGreaterThan(0);
  expect.soft(peak, 'peak working set (bytes), D25').toBeLessThanOrEqual(5_000_000_000);
});

/** The scorer's vision rows for a half, with the scorer's own conditions (tools/metrics.ts, loaded through Vite: it imports a JSON file). Not
 *  here: FS-P02 (file names) and FS-P05 (spoken words), which no description can change, and the report-only rows. */
async function rowsOf(page: Page, half: Half) {
  return page.evaluate(async ({ half, key, clips }) => {
    const { footageShape, footageRecall, meanRecallPass, searchTimePass, searchShapePass, thresholdsNest } = await import('/src/analysis/tools/metrics.ts' as string);
    const ids = clips.map(clip => clip.id), searches = Object.values(half.searches);
    if (Object.keys(key.clips).join() !== ids.map(id => id + '.mp4').join()) throw Error('OT-3 clip order changed; Xapp clip numbers cannot be mapped');
    const queries = key.queries.map(q => ({ id: q.id, ...footageRecall(q, half.searches[q.id].medium, ids) })) as { id: string; recall: number; xappRecall: number; pass: boolean | null; noMatchPass: boolean }[];
    const scored = queries.filter(q => q.pass !== null), mean = scored.reduce((sum, q) => sum + q.recall, 0) / scored.length;
    const rows: { item: string; measured: unknown; pass: boolean }[] = clips.map(({ id, duration }) => ({ item: `TR-P07 ${id}`, measured: half.runs[id][0].analysis.tags, pass: footageShape(half.runs[id][0].analysis, duration).pass }));
    for (const { id, recall, xappRecall, pass } of scored) rows.push({ item: `FS-P03 ${id}`, measured: { recall, xappRecall }, pass: !!pass });
    rows.push({ item: 'FS-P03 mean', measured: mean, pass: meanRecallPass(mean, scored.every(q => q.pass)) });
    rows.push({ item: 'FS-P04', measured: queries.filter(q => !q.noMatchPass).map(q => q.id), pass: queries.every(q => q.noMatchPass) });
    rows.push({ item: 'FS-P01', measured: null, pass: searchShapePass(half.searches.Q11.medium, 'This is pretty freaky') });
    rows.push({ item: 'FS-P06', measured: Math.max(...searches.map(s => s.seconds)), pass: searchTimePass(searches.map(s => s.seconds)) });
    rows.push({ item: 'FS-P07', measured: null, pass: searches.every(s => thresholdsNest(s.low, s.medium, s.high)) });
    rows.push({ item: 'Determinism footage', measured: null, pass: JSON.stringify(half.repeat[0].analysis) === JSON.stringify(half.repeat[1].analysis) });
    return rows;
  }, { half, key: readKey(), clips: CLIPS });
}
/** Both halves' rows and times (acceptance 5), written to T36_OUT/compare.json. A half that did not run on its own backend is refused. */
async function compare(page: Page) {
  const wasm = load('wasm'), webgpu = load('webgpu');
  expect(webgpu.inputs, 'both halves had the same frames and sound').toEqual(wasm.inputs);
  expect([wasm.backends.vision, webgpu.backends.vision], 'the vision backends').toEqual(['wasm', 'webgpu']);
  await page.goto('/src/analysis/tools/check.html');
  const [onWasm, onWebGpu] = [await rowsOf(page, wasm), await rowsOf(page, webgpu)];
  const seconds = CLIPS.map(({ id }) => ({ clip: id, wasm: wasm.runs[id].map(run => run.seconds), webgpu: webgpu.runs[id].map(run => run.seconds) }));
  // The WebGPU half's other models run on ONNX Runtime's asyncify build, the WASM half's on its jsep build. Reported, not checked.
  const sameTranscripts = JSON.stringify(wasm.transcripts) === JSON.stringify(webgpu.transcripts), sameBeats = JSON.stringify(wasm.beats) === JSON.stringify(webgpu.beats);
  save('compare.json', { adapter: webgpu.adapter, seconds, sameTranscripts, sameBeats, rows: onWebGpu.map((row, i) => ({ item: row.item, webgpu: row.pass, wasm: onWasm[i].pass, measuredWebGpu: row.measured, measuredWasm: onWasm[i].measured })) });
  return onWebGpu;
}
test('compare: the vision rows of the scorer pass on WebGPU', async ({ page }) => {
  const rows = (await compare(page)).filter(row => !PARKED.includes(row.item));
  expect(rows).toHaveLength(23);
  expect(rows.filter(row => !row.pass), 'red rows').toEqual([]);
});
test('compare: the rows parked red (D41) pass on WebGPU', async ({ page }) => {
  const rows = (await compare(page)).filter(row => PARKED.includes(row.item));
  expect(rows).toHaveLength(2);
  expect(rows.filter(row => !row.pass), 'red rows').toEqual([]);
});

/** Appended after ADAPTER_HOOK: on `{ loseAfter: n }` the device is destroyed right after its n-th queue submit from then on. */
const LOSS_HOOK = `
let t36Left = 0; const t36Submit = GPUQueue.prototype.submit;
GPUQueue.prototype.submit = function (...args) { t36Submit.apply(this, args); if (t36Left && !--t36Left) { void t36Device.lost.then(({ reason }) => t36.postMessage({ lost: reason })); t36Device.destroy(); } };
t36.onmessage = ({ data }) => { if (data.loseAfter) { t36Left = data.loseAfter; t36.postMessage({ armed: true }); } };`;
// Acceptance 4 in a real browser; the red-first tests with a stand-in library are tests/t36-webgpu-per-model.test.ts.
// `after.seconds` is vision on WASM in the asyncify build, on the frame that the WASM half's `repeat` describes in the jsep build.
test('device loss: the description runs again on WASM and WASM stays', async ({ page }) => {
  test.setTimeout(600_000);
  const inputs = [prepare(CLIPS[0], 1)], requests = await open(page, ['T19a-vision', 'T19a-clip'], inputs);
  await hookWorker(page, ADAPTER_HOOK + LOSS_HOOK);
  const result = await page.evaluate(async ([{ id, duration, width, height, times }]) => {
    const { AnalysisWorker } = await import('/src/analysis/worker-client.ts' as string);
    const channel = new BroadcastChannel('t36'), heard: Record<string, unknown> = {}; let armed!: () => void;
    const ready = new Promise<void>(resolve => { armed = resolve; });
    channel.onmessage = ({ data }) => { Object.assign(heard, data); if (data.armed) armed(); };
    const frames = [{ timestamp: times[0], width, height, data: new Uint8ClampedArray(await (await fetch(`/t19a-media/${id}.rgba`)).arrayBuffer()) }];
    const worker = new AnalysisWorker();
    await worker.init({ modelRoot: '/t19a-models/', device: 'wasm', webgpu: ['vision'] });
    const describe = async () => { const reply = await worker.run({ task: 'describe', frames, duration }); return { vision: reply.backends.vision as string, seconds: reply.elapsedMs / 1000, analysis: reply.value as VisualAnalysis }; };
    const before = await describe();
    channel.postMessage({ loseAfter: 10 }); await ready;
    const during = await describe(), after = await describe();
    worker.close();
    return { heard, before, during, after };
  }, inputs);
  save('device-loss.json', result);
  expect(requests.remote(), 'remote requests').toBe(0);
  expect(result.before.vision, 'the backend before the loss').toBe('webgpu');
  expect(result.heard.lost, 'the device was lost').toBe('destroyed');
  expect([result.during.vision, result.after.vision], 'the backends from the loss on').toEqual(['wasm', 'wasm']);
  expect(result.during.analysis, 'the retried description is the WASM one').toEqual(result.after.analysis);
});
