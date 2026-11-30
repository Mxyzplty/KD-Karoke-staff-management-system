// SPDX-License-Identifier: AGPL-3.0-only
// T14 audit F-06 (long media) in real Chromium, red-first. S1: a 25-min Ogg Opus file with 2.5 ms packets (600,000
// packets) through the media worker's waveform op; oracle: the file's own construction (ffmpeg sine, amplitude 1/8, 100
// buckets per second). S3 only logs each preparation step's time per source second for a 10 s 4K HEVC Main10 HLG file
// and the 90-min extrapolation against the preparation budget (lane A Q2: no assertion on times or outcomes).
import { test, expect, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ffmpegAvailable } from '../media-fixtures';

test.skip(!ffmpegAvailable(), 'ffmpeg makes the long files');
const BX = ['-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact'];
// Not in MEDIA: tests/t14-probe.test.ts runs ffprobe over every MEDIA key in the light vitest.
const LONG: Record<string, string[]> = {
  'long-2p5ms.opus': ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1500', '-ac', '1', '-c:a', 'libopus', '-b:a', '64k', '-frame_duration', '2.5', '-fflags', '+bitexact', '-flags:a', '+bitexact'],
  'hlg-4k-10s.mp4': ['-f', 'lavfi', '-i', 'testsrc2=size=3840x2160:rate=30:duration=10', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=10', '-vf', 'format=yuv420p10le', '-c:v', 'libx265', '-preset', 'ultrafast',
    '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', '-tag:v', 'hvc1', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-c:a', 'aac', '-shortest', ...BX],
};
/** Generate once per machine run (cached in the OS temp folder by a hash of the arguments, as media() does). */
function longMedia(name: string): string {
  const key = createHash('sha256').update(JSON.stringify([name, LONG[name]])).digest('hex').slice(0, 10), dir = path.join(tmpdir(), 'cutframe-t14-media', key), out = path.join(dir, name);
  mkdirSync(dir, { recursive: true }); if (existsSync(out)) return out;
  const r = spawnSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', ...LONG[name], out], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${name}: ${r.stderr}`); return out;
}
async function serve(page: Page, file: string) {
  const name = path.basename(file); await page.route(`**/__f06/${name}`, route => route.fulfill({ path: file, contentType: 'application/octet-stream' }));
  return `/__f06/${name}`;
}
type S1 = { ok: true; buckets: number; bucketsPerSecond: number; durationMs: number; sampleRate: number; channels: number; nonFinite: number; badBuckets: number; firstBad: null | { b: number; min: number; max: number }; wallMs: number }
  | { ok: false; stage: 'probe' | 'waveform' | 'timeout' | 'renderer'; name?: string; code?: string; message: string };

test('F-06 S1: a 25-min Opus file with 2.5 ms packets gets its waveform in the media worker', async ({ page }) => {
  test.setTimeout(15 * 60_000);
  const url = await serve(page, longMedia('long-2p5ms.opus')); await page.goto('/');
  const supported = await page.evaluate(async () => (await AudioDecoder.isConfigSupported({ codec: 'opus', sampleRate: 48000, numberOfChannels: 1 }).catch(() => ({ supported: false }))).supported);
  expect(supported, 'WebCodecs must decode Opus here, else S1 would test the WASM path, not decode.ts l.91-102').toBe(true);
  let r: S1;
  try {
    r = await page.evaluate(async url => {
      const p = '/src/media/probe.ts', w = '/src/media/worker-client.ts'; const { probeMedia } = await import(p), { runWorker } = await import(w);
      const blob = await (await fetch(url)).blob(); let info;
      try { info = await probeMedia(blob, 'long-2p5ms.opus', 'audio'); } catch (e: any) { return { ok: false as const, stage: 'probe' as const, name: e?.name, code: e?.code, message: String(e?.message ?? e) }; }
      const ac = new AbortController(); let timedOut = false; const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 8 * 60_000), t0 = performance.now();
      try {
        const wave = await runWorker({ op: 'waveform', blob, info, forceWasm: false }, ac.signal), wallMs = performance.now() - t0, peaks: Float32Array = wave.peaks, buckets = peaks.length / 2;
        let nonFinite = 0, badBuckets = 0, firstBad: null | { b: number; min: number; max: number } = null;
        for (let i = 0; i < peaks.length; i++) if (!Number.isFinite(peaks[i])) nonFinite++;
        // Steady state away from the edges: amplitude 1/8, so min ≤ −0.08, max ≥ 0.08 and both within 0.25.
        for (let b = 100; b < buckets - 100; b++) { const min = peaks[2 * b], max = peaks[2 * b + 1]; if (!(min <= -0.08 && max >= 0.08 && Math.abs(min) <= 0.25 && Math.abs(max) <= 0.25)) { badBuckets++; firstBad ??= { b, min, max }; } }
        return { ok: true as const, buckets, bucketsPerSecond: wave.bucketsPerSecond, durationMs: wave.durationMs, sampleRate: wave.sampleRate, channels: wave.channels, nonFinite, badBuckets, firstBad, wallMs };
      } catch (e: any) { return { ok: false as const, stage: timedOut ? 'timeout' as const : 'waveform' as const, name: e?.name, code: e?.code, message: String(e?.message ?? e) }; }
      finally { clearTimeout(timer); }
    }, url);
  } catch (e) { r = { ok: false, stage: 'renderer', message: String((e as Error)?.message ?? e) }; }
  console.log(`F06-S1 ${JSON.stringify(r)}`);
  const why = r.ok ? `stage=waveform name=- code=- message=- ${JSON.stringify(r)}` : `stage=${r.stage} name=${r.name} code=${r.code} message=${r.message}`;
  expect(r.ok, why).toBe(true); if (!r.ok) return;
  expect(r.bucketsPerSecond, why).toBe(100);
  expect(Math.abs(r.buckets - 150_000), why).toBeLessThanOrEqual(2);
  expect(Math.abs(r.durationMs - 1_500_000), why).toBeLessThanOrEqual(20);
  expect([r.sampleRate, r.channels], why).toEqual([48000, 1]);
  expect(r.nonFinite, why).toBe(0);
  expect(r.badBuckets, why).toBe(0);
});

test('F-06 S3 (log only): 10 s 4K HEVC Main10 HLG through thumbnails, waveform and proxy', async ({ page }) => {
  test.setTimeout(50 * 60_000);
  const file = longMedia('hlg-4k-10s.mp4'); expect(existsSync(file)).toBe(true);
  const url = await serve(page, file); await page.goto('/');
  const r: { steps: { step: string; ms: number; outcome: string }[]; durationMs: number | null; budget: number; decoder: string; cores: number; ua: string } = await page.evaluate(async url => {
    const p = '/src/media/probe.ts', w = '/src/media/worker-client.ts', d = '/src/media/decode.ts', b = '/src/media/prepare.ts';
    const [{ probeMedia }, { runWorker }, { videoDecoder }, { preparationBudgetMs }] = await Promise.all([import(p), import(w), import(d), import(b)]);
    const blob = await (await fetch(url)).blob(), steps: { step: string; ms: number; outcome: string }[] = [];
    const fail = (e: any) => `${e?.code ?? e?.name}: ${e?.message ?? e}`;
    let info: any = null, t0 = performance.now();
    try { info = await probeMedia(blob, 'hlg-4k-10s.mp4', 'video'); steps.push({ step: 'probe', ms: performance.now() - t0, outcome: 'ok' }); } catch (e) { steps.push({ step: 'probe', ms: performance.now() - t0, outcome: fail(e) }); }
    for (const op of ['thumbnails', 'waveform', 'proxy']) {
      if (!info) { steps.push({ step: op, ms: 0, outcome: 'skipped: no probe' }); continue; }
      const ac = new AbortController(); let timedOut = false; const timer = setTimeout(() => { timedOut = true; ac.abort(); }, 15 * 60_000); t0 = performance.now();
      try { await runWorker({ op, blob, info }, ac.signal); steps.push({ step: op, ms: performance.now() - t0, outcome: 'ok' }); }
      catch (e) { steps.push({ step: op, ms: performance.now() - t0, outcome: timedOut ? 'timeout' : fail(e) }); }
      finally { clearTimeout(timer); }
    }
    let decoder: string; try { decoder = await videoDecoder(blob); } catch (e) { decoder = fail(e); }
    return { steps, durationMs: info?.durationMs ?? null, budget: preparationBudgetMs(5_400_000), decoder, cores: navigator.hardwareConcurrency, ua: navigator.userAgent };
  }, url);
  const sourceS = (r.durationMs ?? NaN) / 1000; let total = 0;
  for (const s of r.steps) { const per = s.ms / sourceS; total += per; console.log(`F06-S3 step=${s.step} ms=${Math.round(s.ms)} msPerSourceSecond=${per.toFixed(1)} outcome=${s.outcome}`); }
  const extrapolated = total * 5400;
  console.log(`F06-S3 total msPerSourceSecond=${total.toFixed(1)} extrapolated90minMs=${Math.round(extrapolated)} budget90minMs=${r.budget} ratio=${(extrapolated / r.budget).toFixed(3)} decoder=${r.decoder} cores=${r.cores}`);
  console.log(`F06-S3 ua=${r.ua}`);
});
