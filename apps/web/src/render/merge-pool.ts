// SPDX-License-Identifier: AGPL-3.0-only
// Colour/alpha merge pool (findings §13): clamp(CPU cores, 1, 4) inline workers, requests round-robin, recombine the two
// halves of a stacked-alpha frame into one RGBA frame. A worker holds at most one request; the others wait here, first in, first
// out. Any worker error rejects every pending request, waiting ones too, with "Color/alpha merge worker error" (the failed worker is
// replaced). A request over its time limit also replaces its worker, but rejects only itself, with its own text (T15 audit F12,
// review L1). The limit runs from the post to the worker, so the wait doesn't count: preview and export share the pool, and a slow
// preview merge doesn't time out the export's requests behind it. An error in the worker's handler rejects only its request, with the
// error's own name and message, and the worker stays (T15 audit L4).

/** The packing (findings §6 "alpha video packed side by side"; FX-1: left half straight RGB, right half R = G = B = alpha).
 *  The one place the merge reads its layout from. Which half holds what is our fixture's layout, not a stated Xapp fact. */
export const STACKED_ALPHA = { colour: 'left', alpha: 'right', channel: 0 } as const;
export const mergeCount = (cores = globalThis.navigator?.hardwareConcurrency || 4) => Math.min(4, Math.max(1, cores));

/** out(x, y).rgb = in(colour half).rgb, out.a = in(alpha half).channel. Self-contained: it also runs as worker source. */
export function mergeHalves(src: Uint8ClampedArray, width: number, height: number, colourX: number, alphaX: number, channel: number): Uint8ClampedArray {
  const w = width >> 1, out = new Uint8ClampedArray(w * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < w; x++) {
    const o = (y * w + x) * 4, c = (y * width + x + colourX) * 4, a = (y * width + x + alphaX) * 4;
    out[o] = src[c]; out[o + 1] = src[c + 1]; out[o + 2] = src[c + 2]; out[o + 3] = src[a + channel];
  }
  return out;
}
/** Half-frame offsets of the layout above for a frame `width` px wide. */
export const halves = (width: number) => { const w = width >> 1; return STACKED_ALPHA.colour === 'left' ? { colourX: 0, alphaX: width - w } : { colourX: width - w, alphaX: 0 }; };

const SOURCE = `const merge = ${mergeHalves.toString()};
onmessage = async e => {
  const { id, data, width, height, colourX, alphaX, channel, bitmap } = e.data;
  try {
    const out = merge(new Uint8ClampedArray(data), width, height, colourX, alphaX, channel), w = width >> 1;
    if (!bitmap) return postMessage({ id, data: out.buffer, width: w, height }, [out.buffer]);
    const image = await createImageBitmap(new ImageData(out, w, height));
    postMessage({ id, bitmap: image, width: w, height }, [image]);
  } catch (x) { postMessage({ id, error: { name: x.name, message: x.message } }); } // the handler is async: its throw doesn't reach onerror
};`;
/** The preview's limit for one merge: equal to REQUEST_TIMEOUT_MS in decoder-pool.ts, which imports this file. */
const MERGE_TIMEOUT_MS = 5000;
type Merged = { bitmap?: ImageBitmap; data?: ArrayBuffer; width: number; height: number };
type Job = { message: { id: number; data: ArrayBuffer }; limitMs: number; resolve: (v: Merged) => void; reject: (e: Error) => void; timer?: ReturnType<typeof setTimeout> };
let workers: Worker[] = [], next = 0, ids = 0, url: string | null = null;
/** `running[i]`: the request worker i holds. `queue`: the requests that wait for a free worker. */
let running: (Job | undefined)[] = [], queue: Job[] = [];
export const mergeStats = { workers: 0, requests: 0, errors: 0 };

function spawn(i: number) {
  url ??= URL.createObjectURL(new Blob([SOURCE], { type: 'text/javascript' }));
  const worker = new Worker(url);
  worker.onmessage = (e: MessageEvent) => {
    const job = running[i], { id, error } = e.data;
    if (!job || job.message.id !== id) return;
    running[i] = undefined; clearTimeout(job.timer);
    if (error) { mergeStats.errors++; job.reject(Object.assign(new Error(error.message), { name: error.name })); } else job.resolve(e.data);
    pump();
  };
  worker.onerror = event => { event.preventDefault(); if (workers[i] === worker) fail(i); }; // not the late error of a replaced or closed worker
  workers[i] = worker;
}
/** Replaces worker i. A timeout (its text) rejects the request of worker i; a worker error rejects every pending request. The other
 *  workers still work on theirs then, so each keeps its rejected request and its timer, and gets no new one, until it answers or is
 *  replaced at its limit. */
function fail(i: number, timeout?: string) {
  mergeStats.errors++;
  workers[i]?.terminate(); spawn(i);
  clearTimeout(running[i]?.timer);
  for (const job of timeout ? [running[i]] : [...running, ...queue.splice(0)]) job?.reject(new Error(timeout ?? 'Color/alpha merge worker error'));
  running[i] = undefined; pump();
}
/** Posts the waiting requests to the free workers, in turn from worker `next`. */
function pump() {
  while (queue.length) {
    const i = workers.map((_, k) => (next + k) % workers.length).find(k => !running[k]);
    if (i === undefined) return;
    const job = queue.shift()!, { message, limitMs } = job;
    try { workers[i].postMessage(message, [message.data]); } catch (e) { job.reject(e as Error); continue; } // no timer, and worker i is still free
    job.timer = setTimeout(() => fail(i, `Color/alpha merge timed out after ${limitMs / 1000} s.`), limitMs);
    running[i] = job; next = (i + 1) % workers.length;
  }
}
/** Merge one stacked-alpha RGBA frame (`width` = both halves) within `limitMs` of its post to a worker. The buffer is transferred then. */
export function mergeStackedAlpha(data: ArrayBuffer, width: number, height: number, out: 'bitmap' | 'data' = 'bitmap', limitMs = MERGE_TIMEOUT_MS) {
  if (!workers.length) { workers = []; for (let i = 0; i < mergeCount(); i++) spawn(i); mergeStats.workers = workers.length; }
  const message = { id: ++ids, data, width, height, ...halves(width), channel: STACKED_ALPHA.channel, bitmap: out === 'bitmap' };
  mergeStats.requests++;
  return new Promise<Merged>((resolve, reject) => { queue.push({ message, limitMs, resolve, reject }); pump(); });
}
/** Ends the pool (tests). */
export function closeMergePool() { for (const job of running) clearTimeout(job?.timer); for (const w of workers) w.terminate(); workers = []; running = []; queue = []; next = 0; mergeStats.workers = 0; }
