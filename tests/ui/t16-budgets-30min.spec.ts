// SPDX-License-Identifier: AGPL-3.0-only
// HEAVY (W15's heavy runs only, through lane A's heavy slot): a 30-minute 1080p export, about an hour. Do not run in a light pass.
// The test skips unless CUTFRAME_HEAVY=1 is set, so a local full suite with the fixture store does not run it unplanned.
// T16 A18: a 30-minute 1080p timeline exports within the master plan §1b budgets (ticket T16 l.186, master plan l.68): memory
// ≤ 1.5 GB, encoder queue ≤ 2 frames, ≤ 4 decoders, prefetch ≤ 2 s. Fixture: FX-2's 30-min project (prerequisites/, 66 clips
// from 5 store sources, 54 000 frames at 30 fps). Memory under D27: the peak rise of the sum of all this browser's processes'
// private bytes over the last sample before startExport (number of record; working set reported next to it), bound read as
// 10⁹ B (1 430 MiB, the stricter reading). Pids come from CDP SystemInfo.getProcessInfo, so another lane's Chromium is not
// counted; sizes from Get-Process every 5 s (Windows, D2). The export goes to the product's own sink (OPFS, W4) so the
// integrity check (W6) reads it back; the memory window is startExport → completed and includes that check. The file is then
// copied out for ffprobe (ground truth: 54 000 video packets, 30/1) and deleted from OPFS. The MG cache part of A18 is in
// t16-fallbacks.spec.ts: this timeline has no motion graphic.
import { expect, type Browser } from '@playwright/test';
import { execFile } from 'node:child_process';
import { closeSync, openSync, readFileSync, rmSync, writeSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ffmpegAvailable } from '../media-fixtures';
import { skipTour } from './t02-support';
import { test } from './t16-persistent-support';
import { completed, ff, fixture, haveFile, NO_STORE, runExport, setup } from './t16a-support';

const FX2 = fixture('prerequisites', 'FX-2-30min-1080p.json'), BOUND = 1.5e9, PERIOD_MS = 5000, BASELINE_MS = 60_000;
const run = promisify(execFile);

test.skip(process.env.CUTFRAME_HEAVY !== '1', 'HEAVY: W15 heavy slot only (set CUTFRAME_HEAVY=1)');
test.skip(process.platform !== 'win32', 'D27 memory is sampled on the D2 Windows machine (OQ13 / D53)');
test.skip(!ffmpegAvailable(), 'ffprobe reads the exported file back');
test.setTimeout(7_200_000);
test.beforeEach(async ({ page }) => { await skipTour(page); });

type Sample = { t: number; priv: number; ws: number; byType: Record<string, number> };
/** Samples the private bytes and working set of every process of this browser every PERIOD_MS until stop(). */
async function sampler(browser: Browser) {
  const cdp = await browser.newBrowserCDPSession(), samples: Sample[] = [];
  let on = true;
  const loop = (async () => {
    while (on) {
      const t0 = Date.now();
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo') as { processInfo: { type: string; id: number }[] };
      const type = new Map(processInfo.map(p => [p.id, p.type]));
      const ps = `Get-Process -Id ${[...type.keys()].join(',')} -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id) $($_.PrivateMemorySize64) $($_.WorkingSet64)" }`;
      const { stdout } = await run('powershell', ['-NoProfile', '-Command', ps]);
      const s: Sample = { t: t0, priv: 0, ws: 0, byType: {} };
      for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
        const [id, priv, ws] = line.trim().split(' ').map(Number), k = type.get(id) ?? '?';
        s.priv += priv; s.ws += ws; s.byType[k] = (s.byType[k] ?? 0) + priv;
      }
      samples.push(s);
      await new Promise(r => setTimeout(r, Math.max(0, PERIOD_MS - (Date.now() - t0))));
    }
  })();
  return { samples, stop: async () => { on = false; await loop; await cdp.detach(); } };
}
const MiB = (b: number) => Math.round(b / 2 ** 20);

test('HEAVY A18 FX-2 30-min 1080p: completes within the §1b budgets (D27 memory rise ≤ 1.5 GB, queue ≤ 2, decoders ≤ 4, prefetch ≤ 2 s) and the file holds 54 000 frames (written-spec oracle: master plan §1b l.68, D27; ffprobe ground truth)', async ({ page, browser }) => {
  test.skip(!haveFile(FX2), NO_STORE);
  const doc = JSON.parse(readFileSync(FX2, 'utf8')), expected = Math.ceil(doc.duration / 1000 * doc.fps);
  // One store file per clip (details.src = fixture://<store path>); setup uploads each file once and links every clip to it.
  const files = Object.fromEntries(doc.items.map((i: any) => [i.id, fixture(...String(i.details.src).replace('fixture://', '').split('/'))]));
  const { id } = await setup(page, doc, files, 'T16 A18 FX-2 30 min', 600_000);

  const mem = await sampler(browser);
  await page.waitForTimeout(BASELINE_MS); // idle baseline after ingest (T16a L9 run 2)
  const tStart = Date.now();
  const exp = await runExport(page, id, {}, undefined, false);
  const tEnd = Date.now();
  await mem.stop();
  const r = completed(exp);
  const before = mem.samples.filter(s => s.t < tStart), inside = mem.samples.filter(s => s.t >= tStart && s.t <= tEnd);
  const base = before[before.length - 1], peak = inside.reduce((a, s) => (s.priv > a.priv ? s : a), inside[0]);
  const peakWs = Math.max(...inside.map(s => s.ws));
  test.info().annotations.push({ type: 'stats', description: JSON.stringify({ wallMs: exp.wallMs, sink: r.sink, path: r.stats.path, maxEncodeQueue: r.stats.maxEncodeQueue, encodeWaits: r.stats.encodeWaits, decoders: r.stats.decoders, heapPeakBytes: r.stats.heapPeakBytes, audioChunks: r.stats.audioChunks, timing: r.stats.timing }) });
  test.info().annotations.push({ type: 'memory-MiB (D27)', description: JSON.stringify({ samples: mem.samples.length, inside: inside.length, basePrivate: MiB(base.priv), peakPrivate: MiB(peak.priv), risePrivate: MiB(peak.priv - base.priv), peakAtS: Math.round((peak.t - tStart) / 1000), baseWorkingSet: MiB(base.ws), riseWorkingSet: MiB(peakWs - base.ws), basePrivateByType: Object.fromEntries(Object.entries(base.byType).map(([k, v]) => [k, MiB(v)])), peakPrivateByType: Object.fromEntries(Object.entries(peak.byType).map(([k, v]) => [k, MiB(v)])) }) });

  expect(r.frames).toBe(expected);
  expect(r.sink).toBe('opfs');
  expect(inside.length).toBeGreaterThan(10);
  expect(peak.priv - base.priv).toBeLessThanOrEqual(BOUND);
  expect(r.stats.maxEncodeQueue).toBeLessThanOrEqual(2);
  expect(r.stats.decoders.maxOpen).toBeLessThanOrEqual(4);
  expect(r.stats.decoders.maxPrefetchS).toBeLessThanOrEqual(2);

  // Copy the OPFS file out in 16 MiB chunks, then release the export and delete the file, so 4.4 GB is not left in the profile.
  const dir = path.join(tmpdir(), 'cutframe-t16-w15'); mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `fx2-30min-${Date.now()}.mp4`), fd = openSync(out, 'w'), CHUNK = 16 * 2 ** 20;
  try {
    for (let at = 0; at < r.blobSize; at += CHUNK) {
      const b64 = await page.evaluate(async ({ name, at, n }) => {
        const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe')).getDirectoryHandle('exports');
        const bytes = new Uint8Array(await (await (await d.getFileHandle(name)).getFile()).slice(at, at + n).arrayBuffer());
        let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        return btoa(bin);
      }, { name: r.sinkName as string, at, n: CHUNK });
      writeSync(fd, Buffer.from(b64, 'base64'));
    }
  } finally { closeSync(fd); }
  const left = await page.evaluate(async ({ rid, name }) => {
    const e = '/src/export/index.ts'; (await import(e)).releaseExport(rid);
    const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle('cutframe')).getDirectoryHandle('exports');
    await d.removeEntry(name);
    const names: string[] = []; for await (const [n] of (d as unknown as { entries(): AsyncIterable<[string, unknown]> }).entries()) names.push(n);
    return names;
  }, { rid: exp.renderId, name: r.sinkName as string });
  expect(left).not.toContain(r.sinkName);

  const v = JSON.parse(ff('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=codec_name,width,height,r_frame_rate,avg_frame_rate,nb_read_packets', '-of', 'json', out])).streams[0];
  test.info().annotations.push({ type: 'ffprobe', description: JSON.stringify({ file: out, bytes: r.blobSize, ...v }) });
  expect(v).toMatchObject({ codec_name: 'h264', width: 1920, height: 1080, r_frame_rate: '30/1', avg_frame_rate: '30/1' });
  expect(Number(v.nb_read_packets)).toBe(expected);
  rmSync(out); // kept only when an assertion above fails, for diagnosis
});
