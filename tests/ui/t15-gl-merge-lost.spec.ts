// SPDX-License-Identifier: AGPL-3.0-only
// T15 audit F13 (red-first, D115): after a WebGL context loss drawArrays does nothing, so glMergeInto must return false (its caller
// then uses the merge pool) and must set up a new context on the next call.
// Oracle: glMergeInto's own contract ("False when WebGL2 is unavailable; the caller then falls back to the merge pool") and the
// stacked layout of merge-pool.ts: out.rgb = the left half's rgb, out.a = the right half's red.
// The picture is all solid colour with alpha 255 or 0, so the 2D canvas' premultiplied storage cannot round a value.
import { test, expect } from '@playwright/test';

test('F13: a merge on a lost WebGL2 context returns false, and the next merge draws the right pixels in a new context', async ({ page }) => {
  await page.goto('/');
  const r = await page.evaluate(async () => {
    const m = '/src/render/gl-merge.ts', { glMergeInto } = await import(m), proto = OffscreenCanvas.prototype, orig = proto.getContext;
    const contexts: WebGL2RenderingContext[] = [];
    proto.getContext = function (this: OffscreenCanvas, type: string, ...rest: unknown[]) {
      const c = (orig as (...a: unknown[]) => unknown).call(this, type, ...rest);
      if (type === 'webgl2' && c) contexts.push(c as WebGL2RenderingContext);
      return c;
    } as typeof orig;
    // Both halves are 2 x 2: colour (top row red, green; bottom row blue, white), alpha (top row 255, 255; bottom row 255, 0).
    const frame = new ImageData(new Uint8ClampedArray([
      255, 0, 0, 255, 0, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255,
      0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]), 4, 2);
    const merge = () => {
      const out = new OffscreenCanvas(2, 2), ok = glMergeInto(frame, 4, 2, out) as boolean;
      return { ok, pixels: Array.from(out.getContext('2d')!.getImageData(0, 0, 2, 2).data), contexts: contexts.length };
    };
    try {
      const first = merge();
      if (!contexts.length) return { first, lost: null, isLost: false, next: null };
      contexts[0].getExtension('WEBGL_lose_context')!.loseContext();
      const isLost = contexts[0].isContextLost(), lost = merge();
      return { first, isLost, lost, next: merge() };
    } finally { proto.getContext = orig; }
  });
  const right = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0];
  expect(r.first, 'before the loss').toEqual({ ok: true, pixels: right, contexts: 1 });
  expect(r.isLost, 'the context is lost').toBe(true);
  expect(r.lost?.ok, 'the merge on the lost context').toBe(false);
  expect(r.next, 'the next merge, in a new context').toEqual({ ok: true, pixels: right, contexts: 2 });
});

test('F13 (review L2): when the first new context after a loss cannot be made, the next merge tries again and draws the right pixels', async ({ page }) => {
  await page.goto('/');
  const r = await page.evaluate(async () => {
    const m = '/src/render/gl-merge.ts', { glMergeInto } = await import(m), proto = OffscreenCanvas.prototype, orig = proto.getContext;
    const contexts: WebGL2RenderingContext[] = [];
    let refuse = 0, refused = 0; // how many of the next WebGL2 requests give null, as just after a GPU reset
    proto.getContext = function (this: OffscreenCanvas, type: string, ...rest: unknown[]) {
      if (type === 'webgl2' && refuse > 0) { refuse--; refused++; return null; }
      const c = (orig as (...a: unknown[]) => unknown).call(this, type, ...rest);
      if (type === 'webgl2' && c) contexts.push(c as WebGL2RenderingContext);
      return c;
    } as typeof orig;
    // The picture of the test above.
    const frame = new ImageData(new Uint8ClampedArray([
      255, 0, 0, 255, 0, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255,
      0, 0, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255]), 4, 2);
    const merge = () => {
      const out = new OffscreenCanvas(2, 2), ok = glMergeInto(frame, 4, 2, out) as boolean;
      return { ok, pixels: Array.from(out.getContext('2d')!.getImageData(0, 0, 2, 2).data), contexts: contexts.length, refused };
    };
    try {
      const first = merge();
      if (!contexts.length) return { first, lost: null, none: null, next: null };
      contexts[0].getExtension('WEBGL_lose_context')!.loseContext();
      const lost = merge();
      refuse = 1;
      return { first, lost, none: merge(), next: merge() };
    } finally { proto.getContext = orig; }
  });
  const right = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0];
  expect(r.first, 'before the loss').toEqual({ ok: true, pixels: right, contexts: 1, refused: 0 });
  expect(r.lost?.ok, 'the merge on the lost context').toBe(false);
  expect(r.none, 'the merge whose new context cannot be made').toMatchObject({ ok: false, contexts: 1, refused: 1 });
  expect(r.next, 'the next merge, in a new context').toEqual({ ok: true, pixels: right, contexts: 2, refused: 1 });
});
