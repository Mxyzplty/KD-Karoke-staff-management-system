// SPDX-License-Identifier: AGPL-3.0-only
// T12 smart masks on a PC whose card shows an adapter but refuses its device: the request still gets its mask, on WASM, from a second worker.
// After the refusal ONNX Runtime throws a bare number, and the next InferenceSession.create in that worker, on WASM too, never ends and blocks its
// thread. The fault is ONNX Runtime's own, so the MaskWorker, mask.worker.ts and the WASM file here are the real ones.
// Without the repair the first answer is exactly 'no answer in 30 s'. Any other first answer that is not a mask (MASK_FAILED, for example) is a
// broken start and proves nothing about this fault.
// No real model is needed: the fault comes while a graph is opened, whatever is in it. The five graphs are made below and answer constants.
// No card is needed: a stand-in refuses in its place on every PC, with or without WebGPU.
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

const WORKER = '/src/masks/mask.worker.ts', CLIP = '/t12-clip.webm', LATE = 'no answer in 30 s';
const LOCAL = /^(blob:)?http:\/\/127\.0\.0\.1[:/]/;
test.describe.configure({ retries: 0 });
test.setTimeout(90_000);
// Playwright answers the page and the changed worker, not the dev server: Chromium may then ask leave for their requests to 127.0.0.1.
test.use({ permissions: ['local-network-access'] });

const varint = (n: number): number[] => n < 128 ? [n] : [n % 128 + 128, ...varint(Math.floor(n / 128))];
const join = (...parts: Uint8Array[]) => Buffer.concat(parts);
/** One protobuf field: a number as a varint, a text or bytes behind their length. */
function field(no: number, value: number | string | Uint8Array): Buffer {
  if (typeof value === 'number') return Buffer.from([...varint(no * 8), ...varint(value)]);
  const bytes = typeof value === 'string' ? Buffer.from(value) : value;
  return join(Buffer.from([...varint(no * 8 + 2), ...varint(bytes.length)]), bytes);
}
const tensor = (name: string, type: number, dims: number[], data: Float32Array | BigInt64Array) =>
  join(...dims.map(d => field(1, d)), field(2, type), field(8, name), field(9, new Uint8Array(data.buffer)));
/** An input or output: its name and element type (1 float32, 6 int32), no shape. */
const port = (name: string) => join(field(1, name), field(2, field(1, field(1, name === 'input_labels' ? 6 : 1))));
/** An ONNX file (IR 8, opset 13) that takes `inputs` and gives constants: one ConstantOfShape node per output, written as [value, ...shape]. */
function graph(inputs: string[], outputs: Record<string, number[]>): Buffer {
  const out = Object.entries(outputs);
  const nodes = out.map(([name, [value]]) => join(field(1, `${name}_shape`), field(2, name), field(3, name), field(4, 'ConstantOfShape'),
    field(5, join(field(1, 'value'), field(5, tensor('value', 1, [1], Float32Array.of(value))), field(20, 4)))));
  const shapes = out.map(([name, [, ...shape]]) => tensor(`${name}_shape`, 7, [shape.length], BigInt64Array.from(shape, BigInt)));
  return join(field(1, 8), field(7, join(...nodes.map(n => field(1, n)), field(2, 'constants'), ...shapes.map(s => field(5, s)),
    ...inputs.map(name => field(11, port(name))), ...out.map(([name]) => field(12, port(name))))), field(8, join(field(1, ''), field(2, 13))));
}
const SAM = '/models/diffusionstudio/sam2.1-tiny-video-onnx-fp16/', ANY = [1, 1, 1, 1, 1];
/** What Sam2.load reads, with the input and output names of sam2.ts. The mask is 10 everywhere, so the whole picture is kept. */
const FILES: Record<string, Buffer> = {
  [`${SAM}constants.json`]: Buffer.from(JSON.stringify({ image_size: 512, memory_frames: 7, image_mean: [0, 0, 0], image_std: [1, 1, 1], memory_temporal_positional_encoding: [] })),
  [`${SAM}onnx/vision_encoder.onnx`]: graph(['pixel_values'], { feats0: ANY, feats1: ANY, feats2: ANY, feats2_no_mem: ANY, vision_pos_embed: ANY }),
  [`${SAM}onnx/mask_decoder.onnx`]: graph(['feats0', 'feats1', 'feats2_cond', 'input_points', 'input_labels'], { high_res_mask: [10, 1, 1, 512, 512], object_score_logits: [10, 1, 1], iou: [1, 1], object_pointer: [1, 1, 256] }),
  [`${SAM}onnx/memory_encoder.onnx`]: graph(['feats2', 'high_res_mask', 'object_score_logits', 'binarize'], { memory_tokens: ANY, memory_pos: ANY }),
  [`${SAM}onnx/memory_attention.onnx`]: graph(['current_vision_features', 'current_vision_position_embeddings', 'memory', 'memory_pos'], { conditioned_feats: ANY }),
  [`${SAM}onnx/pointer_tpos.onnx`]: graph(['normalized_diffs'], { pointer_pos: ANY }),
};

/** Added at the end of the served worker, never to the checkout: the card that refuses, and a report of each question to it and each file read. ONNX
 *  Runtime reads no more of a card than this before it asks for the device; where the browser has no WebGPU, the class it may look at is missing too. */
const CARD = `
{
  const channel = new BroadcastChannel('t12-refused-card'), worker = Math.random(), read = self.fetch, report = what => channel.postMessage({ worker, what });
  const requestDevice = async () => { report('device'); throw new DOMException('refused by the test', 'OperationError'); };
  const requestAdapter = async () => { report('adapter'); return { features: new Set(), limits: {}, info: {}, requestDevice }; };
  Object.defineProperty(navigator, 'gpu', { configurable: true, value: { requestAdapter } });
  self.GPUSupportedLimits ??= class {};
  self.fetch = (input, init) => { report(new URL(input.url ?? input, location.href).pathname); return read(input, init); };
  report('start');
}
`;

test('the card refuses its device: two smart masks still come, from a second worker', async ({ page }) => {
  const remote: string[] = [], unknown: string[] = [];
  let made = 0;
  page.on('worker', worker => { if (worker.url().includes(WORKER)) made++; });
  // Playwright asks the newest route first: this one gets what the others leave.
  await page.route('**/*', route => {
    const url = route.request().url();
    if (LOCAL.test(url)) return route.continue();
    remote.push(url); return route.abort();
  });
  // No Vite client: a hot reload must not disturb the test. Its names stay: a served module that imports one of them does not load without it.
  await page.route('**/@vite/client', route => route.fulfill({ contentType: 'application/javascript', body: 'export const injectQuery = url => url; export const createHotContext = () => ({ accept() {}, dispose() {}, prune() {}, on() {}, off() {}, send() {}, invalidate() {}, data: {} });' }));
  // Node fetches the page: an antivirus can put its own script into a page on its way to the browser, and `remote` would count that script's requests.
  await page.route('**/src/masks/tools/check.html', async route => route.fulfill({ response: await route.fetch() }));
  await page.route(`**${WORKER}*`, async route => { const response = await route.fetch(); await route.fulfill({ response, body: `${await response.text()}\n${CARD}` }); });
  await page.route(`**${CLIP}`, route => route.fulfill({ contentType: 'video/webm', body: readFileSync('vendor/demo-pack/slowmo-dune-drift.webm') }));
  await page.route(url => url.pathname.startsWith('/models/'), route => {
    const file = new URL(route.request().url()).pathname, body = FILES[file];
    if (body) return route.fulfill({ contentType: 'application/octet-stream', body });
    unknown.push(file); return route.fulfill({ status: 404 });
  });
  // With an empty library cache the dev server packs a library when it first serves a file that imports it, and a worker that starts just then breaks
  // (504, "Outdated Optimize Dep"). So Node first asks for all that this test loads, until one whole round is answered 200: nothing is packed any more.
  await expect(async () => {
    const urls = new Set(['/src/masks/tools/browser-check.ts', '/src/masks/worker-client.ts', `${WORKER}?worker_file&type=module`]);
    for (const url of urls) { // the set grows on the way
      const response = await page.request.get(url);
      expect(response.status(), `the dev server's answer for ${url}`).toBe(200);
      if (url.includes('/deps/')) continue; // the cache folder's own name differs between runs
      // Each static import, and each packed library that the file names. The app's own dynamic imports stay out: this test loads none of them.
      const named = (await response.text()).matchAll(/\b(?:from|import)\s*["'](\/[^"']+)["']|["'](\/[^"']*\/deps\/[^"']+)["']/g);
      for (const [, file, library] of named) urls.add(file ?? library);
    }
  }).toPass();
  await page.goto('/src/masks/tools/check.html');

  const run = await page.evaluateHandle(async client => {
    const channel = new BroadcastChannel('t12-refused-card'), seen: { worker: number; what: string }[] = [];
    channel.onmessage = ({ data }) => { seen.push(data); };
    return { channel, seen, masks: new (await import(client)).MaskWorker() };
  }, '/src/masks/worker-client.ts');
  const answers = await run.evaluate(async ({ masks }, { clip, late }) => {
    const source = { blob: await (await fetch(clip)).blob(), rotation: 0 }, strokes = [{ label: 1, points: [[0.5, 0.5]], radius: 0.05 }];
    // The worker's thread may be blocked, so the limit is a timer of the page.
    const ask = () => Promise.race([
      masks.run({ task: 'preview', source, atUs: 0, strokes }).then(({ width, height, area }: { width: number; height: number; area: number }) => ({ width, height, area }), (error: Error & { code?: string }) => `${error.code}: ${error.message}`),
      new Promise(resolve => setTimeout(resolve, 30_000, late)),
    ]);
    const first = await ask();
    return first === late ? [first] : [first, await ask()];
  }, { clip: CLIP, late: LATE });
  const living = page.workers().filter(worker => worker.url().includes(WORKER)).length, seen = await run.evaluate(({ seen }) => seen);
  await run.evaluate(({ masks, channel }) => { masks.close(); channel.close(); });

  const whole = { width: 1280, height: 720, area: 1 }, ids = [...new Set(seen.map(({ worker }) => worker))];
  const second = seen.filter(({ worker }) => worker !== ids[0]).map(({ what }) => what);
  expect.soft(answers, 'both requests get a mask of the whole picture').toEqual([whole, whole]);
  expect.soft(seen.filter(({ what }) => what === 'device'), 'the card was asked for a device, and refused it, once: in the first worker').toEqual([{ worker: ids[0], what: 'device' }]);
  expect.soft(second.filter(what => what === 'adapter' || what === 'device'), 'the second worker never asks the card').toEqual([]);
  expect.soft(second, 'the second worker reads the model files').toEqual(expect.arrayContaining(Object.keys(FILES)));
  expect.soft({ made, living }, 'the first worker has ended, the second one served both requests').toEqual({ made: 2, living: 1 });
  expect.soft(unknown, 'files asked for under /models/ that this test does not have').toEqual([]);
  expect.soft(remote, 'requests that would leave this PC').toEqual([]);
});
