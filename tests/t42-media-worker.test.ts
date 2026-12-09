// SPDX-License-Identifier: AGPL-3.0-only
// T42, media/ side: every media job (the media.worker.ts WorkerRequest ops, without T34's `image`) over the REAL runWorker and
// a controlled browser Worker that answers { ok: false } with a code that is not a MEDIA_CODES key: a DOMException-style legacy
// number (11) or an errno name ('ENOENT'). Pinned in every row (lane A, 29 Nov 09:05): the promise settles before this file's
// own timer, rejected with an Error named 'WorkerError' that keeps the posted message and is not a MediaError; the worker's
// handler throws nothing; the worker is terminated exactly once. One guard row: a media code still rejects as a MediaError with
// that code and message (tests/t34-worker-image.test.ts pins this only downstream, for the image job).
// Red today (D150): worker-client.ts:24 builds new MediaError(code) for any truthy code; codes.ts:49-50 throws a TypeError for a
// non-key inside onmessage, so reject never runs. Green only with the T42 fix in worker-client.ts.
// A setup fact that does not hold throws PreconditionError (never an expect), so a precondition failure is told from the red by
// its error type: the red is always the AssertionError of the one toEqual per row. Synthetic data only. No vi.mock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MediaError } from '../apps/web/src/media/codes';
import type { WorkerRequest } from '../apps/web/src/media/media.worker';
import type { MediaInfo } from '../apps/web/src/media/probe';
import { runWorker } from '../apps/web/src/media/worker-client';

class PreconditionError extends Error { name = 'PreconditionError'; }
const need = (fact: boolean, what: string) => { if (!fact) throw new PreconditionError(what); };

const MESSAGE = 'synthetic worker failure';
type Failure = { name?: string; message?: string; code?: unknown } | undefined;
type Sent = { op?: string };
/** The browser Worker runWorker builds (shape from tests/t12-worker-client.test.ts:13-21). It answers in a microtask: a
 *  synchronous answer inside postMessage would throw out of the Promise executor (worker-client.ts:27), the promise would
 *  reject and the bug would be hidden. A handler throw is caught and kept, as a browser reports it and settles nothing. */
class FakeMediaWorker {
  static made: FakeMediaWorker[] = [];
  static reply: { ok: false; error: { code: number | string; message: string } } = { ok: false, error: { code: 11, message: MESSAGE } };
  sent: Sent[] = []; terminated = 0; answered = false; thrown: Failure = undefined;
  onmessage: ((e: { data: unknown }) => void) | null = null; onerror: ((e: { message: string }) => void) | null = null;
  constructor() { FakeMediaWorker.made.push(this); }
  postMessage(m: Sent) {
    this.sent.push(m);
    queueMicrotask(() => { this.answered = true; try { this.onmessage?.({ data: FakeMediaWorker.reply }); } catch (e) { this.thrown = e as Failure; } });
  }
  terminate() { this.terminated++; }
}
const fail = (code: number | string) => { FakeMediaWorker.reply = { ok: false, error: { code, message: MESSAGE } }; };

type Outcome = { state: 'resolved' | 'rejected' | 'pending'; e?: Failure };
/** Real timers: p's outcome, or 'pending' when this file's timer fires first (never the vitest timeout). Both handlers are on
 *  p before the first await, so neither today's code nor the fixed code leaves an unhandled rejection. */
const WAIT_MS = 50;
async function within(p: Promise<unknown>): Promise<Outcome> {
  const settled = p.then((): Outcome => ({ state: 'resolved' }), (e: Failure): Outcome => ({ state: 'rejected', e }));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Outcome>(r => { timer = setTimeout(() => r({ state: 'pending' }), WAIT_MS); });
  try { return await Promise.race([settled, late]); } finally { clearTimeout(timer); }
}
/** The preconditions: one media worker was made, it was sent exactly the expected op, and it answered. */
function theWorker(op: string) {
  need(FakeMediaWorker.made.length === 1, `one media worker expected, ${FakeMediaWorker.made.length} made`);
  const w = FakeMediaWorker.made[0];
  need(w.sent.length === 1 && w.sent[0].op === op, `the media worker was sent ${JSON.stringify(w.sent.map(m => m.op))}, expected ["${op}"]`);
  need(w.answered, 'the fake media worker did not answer');
  return w;
}
const summary = (o: Outcome, w: FakeMediaWorker) => ({ state: o.state, error: o.e instanceof Error, name: o.e?.name, message: o.e?.message, mediaError: o.e instanceof MediaError, thrown: w.thrown ? w.thrown.name : null, terminated: w.terminated });
const EXPECTED = { state: 'rejected', error: true, name: 'WorkerError', message: MESSAGE, mediaError: false, thrown: null, terminated: 1 };

/** A probed video with audio (shape from tests/t42-analysis-worker.test.ts); the fake worker never reads it. */
const info = { container: 'mp4', mimeType: 'video/mp4', durationMs: 6000, video: { displayWidth: 640, displayHeight: 360 }, audio: { sampleRate: 48000, channels: 2 }, image: null, capturedAt: null, latitude: null, longitude: null, decoder: null } as unknown as MediaInfo;
const blob = new Blob(['synthetic']);
const JOBS: WorkerRequest[] = [
  { op: 'thumbnails', blob, info }, { op: 'waveform', blob, info }, { op: 'proxy', blob, info },
  { op: 'frames', blob, info, times: [0, 1000], box: 768 }, { op: 'pcm', blob, info }, { op: 'audio', blob, info },
  { op: 'clip', blob, info, range: [0, 6] },
];
const ROWS = JOBS.flatMap(request => [11, 'ENOENT'].map(code => ({ op: request.op, code, request })));

describe('T42 media/ side: a worker failure with a non-media code settles runWorker in every media job', () => {
  beforeEach(() => { FakeMediaWorker.made = []; vi.stubGlobal('Worker', FakeMediaWorker); });
  afterEach(() => { vi.unstubAllGlobals(); FakeMediaWorker.made = []; });

  it.each(ROWS)('$op, code $code: runWorker is rejected with a WorkerError, message kept, worker terminated once', async ({ op, code, request }) => {
    fail(code);
    const outcome = await within(runWorker(request));
    const w = theWorker(op);
    expect(summary(outcome, w)).toEqual(EXPECTED);
  });

  it('guard, proxy, media code CORRUPT_FILE: runWorker is still rejected with a MediaError of that code and message, worker terminated once', async () => {
    fail('CORRUPT_FILE');
    const outcome = await within(runWorker({ op: 'proxy', blob, info }));
    const w = theWorker('proxy');
    const { state, error, message, mediaError, thrown, terminated } = summary(outcome, w);
    expect({ state, error, code: outcome.e?.code, message, mediaError, thrown, terminated })
      .toEqual({ state: 'rejected', error: true, code: 'CORRUPT_FILE', message: MESSAGE, mediaError: true, thrown: null, terminated: 1 });
  });
});
