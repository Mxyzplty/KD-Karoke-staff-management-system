// SPDX-License-Identifier: AGPL-3.0-only
// T16 W10 A20: CODEC_RECLAIMED from the decoders (apps/web/src/export/decoders.ts, against a fake worker) and from the encoder's
// error (pipeline.ts encoderError). Oracles:
//   "EC §12"   = error codes §12 row CODEC_RECLAIMED (l.338): text "codec reclaimed"; system_error, user_fixable; the dialog says to
//                keep the tab in front during the export.
//   "Chromium" = third_party/blink/renderer/modules/webcodecs/reclaimable_codec.cc l.192 at aba14550ed0b4620deb59e7c5f551cbde8970fb3:
//                a reclaimed codec errors with a QuotaExceededError "Codec reclaimed due to inactivity."
//   "D26"      = lane C ruling (15 Nov): a reclaimed decoder fails the export, with no WASM retry.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportDecoders, isReclaimed } from '../apps/web/src/export/decoders';
import { classifyExportError } from '../apps/web/src/export/errors';
import { encoderError } from '../apps/web/src/export/pipeline';

const RECLAIMED = 'Codec reclaimed due to inactivity.';
type Req = { id: number; forceWasm: boolean };
/** A decoder worker whose replies are failures with the given message (and code). */
class FakeWorker {
  static all: FakeWorker[] = [];
  static reply: { message: string; code?: string } = { message: RECLAIMED };
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  asks: Req[] = [];
  constructor() { FakeWorker.all.push(this); }
  postMessage(r: Req) { this.asks.push(r); queueMicrotask(() => this.onmessage?.({ data: { id: r.id, ok: false, ...FakeWorker.reply } })); }
  terminate() { /* stub */ }
}
const ref = { key: 'a', blob: new Blob(['x']), rotation: 0 as const, stackedAlpha: false };
const realWorker = (globalThis as { Worker?: unknown }).Worker;
beforeEach(() => { FakeWorker.all = []; (globalThis as { Worker?: unknown }).Worker = FakeWorker; });
afterEach(() => { (globalThis as { Worker?: unknown }).Worker = realWorker; });

describe('isReclaimed (Chromium)', () => {
  it.each([
    [{ name: 'QuotaExceededError', message: RECLAIMED }, true],
    [{ name: 'QuotaExceededError', message: 'anything' }, true],
    [{ message: RECLAIMED }, true], // a worker reply keeps only the message
    [{ message: 'Decoding error: codec reclaimed for testing.' }, true],
    [{ name: 'EncodingError', message: 'Decoding error.' }, false],
    [null, false],
  ])('%j → %s', (e, want) => { expect(isReclaimed(e)).toBe(want); });
});

describe('decoder reply (EC §12, D26)', () => {
  it('a reclaimed reply fails the frame as CODEC_RECLAIMED, with no WASM worker and no second ask', async () => {
    const d = new ExportDecoders();
    const e = await d.frame(ref, 0).catch(x => x);
    expect(e).toMatchObject({ code: 'CODEC_RECLAIMED', message: RECLAIMED });
    expect(FakeWorker.all).toHaveLength(1); expect(FakeWorker.all[0].asks).toHaveLength(1);
    expect(d.stats.wasmRetries).toBe(0);
    expect(classifyExportError(e)).toMatchObject({ code: 'CODEC_RECLAIMED', category: 'system_error', kind: 'user_fixable', detail: RECLAIMED });
    d.closeAll();
  });
  it('a reclaimed reply that carries DECODE_ERROR is still CODEC_RECLAIMED', async () => {
    FakeWorker.reply = { message: `Decoding error: ${RECLAIMED}`, code: 'DECODE_ERROR' };
    const d = new ExportDecoders();
    expect(await d.frame(ref, 0).catch(x => x)).toMatchObject({ code: 'CODEC_RECLAIMED' });
    expect(d.stats.wasmRetries).toBe(0);
    d.closeAll();
  });
  it('control: a plain DECODE_ERROR reply is retried once through WASM, then fails as DECODE_ERROR', async () => {
    FakeWorker.reply = { message: 'Decoding error.', code: 'DECODE_ERROR' };
    const d = new ExportDecoders();
    expect(await d.frame(ref, 0).catch(x => x)).toMatchObject({ code: 'DECODE_ERROR' });
    expect(d.stats.wasmRetries).toBe(1); expect(FakeWorker.all.map(w => w.asks[0]?.forceWasm)).toEqual([false, true]);
    d.closeAll();
  });
  afterEach(() => { FakeWorker.reply = { message: RECLAIMED }; });
});

describe('encoder error (EC §12, Chromium)', () => {
  it('a QuotaExceededError from the VideoEncoder is CODEC_RECLAIMED, not ENCODE_ERROR', () => {
    const e = encoderError({ name: 'QuotaExceededError', message: RECLAIMED });
    expect(e).toMatchObject({ code: 'CODEC_RECLAIMED', message: `VideoEncoder error: ${RECLAIMED}` });
    expect(classifyExportError(e).code).toBe('CODEC_RECLAIMED');
  });
  it('during flush the detail says so', () => {
    expect(encoderError({ name: 'QuotaExceededError', message: RECLAIMED }, ' during flush')).toMatchObject({ code: 'CODEC_RECLAIMED', message: `VideoEncoder error during flush: ${RECLAIMED}` });
  });
  it('control: any other encoder error stays ENCODE_ERROR', () => {
    expect(encoderError({ name: 'EncodingError', message: 'Encoding error.' })).toMatchObject({ code: 'ENCODE_ERROR', message: 'VideoEncoder error: Encoding error.' });
  });
});
