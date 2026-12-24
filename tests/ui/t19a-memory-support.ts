// SPDX-License-Identifier: AGPL-3.0-only
// The measuring helpers of t19a-memory.spec.ts, shared with t36-webgpu-models.spec.ts: hash-checked models served same-origin, and the peak
// memory of one kind of Chromium process and a one-second sample of the renderer, on Windows.
import { expect, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import path from 'node:path';
import { STORE } from './t15-support';

const servers: Server[] = [];
export function closeServers() { while (servers.length) servers.pop()!.close(); }

/** `media`: what `/t19a-media/<key>` serves, as absolute paths. */
export async function serve(page: Page, ids: string[], media: Record<string, string>) {
  const manifest: { models: { id: string; files: { path: string; sha256: string }[] }[] } = JSON.parse(readFileSync(path.join(process.cwd(), 'datasets/manifest.json'), 'utf8'));
  const byRelative = new Map<string, string>();
  for (const id of ids) expect(manifest.models.some(m => m.id === id), `manifest row ${id}`).toBe(true);
  for (const file of manifest.models.filter(m => ids.includes(m.id)).flatMap(m => m.files)) {
    const abs = path.join(STORE, file.path);
    expect(existsSync(abs), file.path).toBe(true);
    expect(createHash('sha256').update(readFileSync(abs)).digest('hex'), file.path).toBe(file.sha256);
    byRelative.set(file.path.replace(/^models\/t19a\//, ''), abs);
  }
  for (const [relative, abs] of Object.entries(media)) byRelative.set(relative, abs);
  // T19q T8: requests that reach Qwen3-ASR's model directory (counted whether or not the file is served).
  const qwenPrefix = '/t19a-models/' + manifest.models.find(m => m.id === 'T19a-qwen3-asr')!.files[0].path.replace(/^models\/t19a\//, '').replace(/[^/]+$/, '');
  let qwen = 0;
  const server = createServer((req, res) => {
    const abs = byRelative.get(decodeURIComponent((req.url ?? '').replace(/^\//, '').split('?')[0]));
    if (!abs) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': statSync(abs).size });
    createReadStream(abs).pipe(res);
  });
  servers.push(server);
  const local = await new Promise<string>(resolve => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
  const origin = new URL(page.url()).origin;
  let remote = 0;
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { remote++; return route.abort(); }
    if (decodeURIComponent(url.pathname).startsWith(qwenPrefix)) qwen++;
    for (const root of ['/t19a-models/', '/t19a-media/']) if (url.pathname.startsWith(root)) {
      const relative = decodeURIComponent(url.pathname.slice(root.length));
      return byRelative.has(relative) ? route.continue({ url: `${local}/${relative}` }) : route.abort();
    }
    return route.continue();
  });
  return { remote: () => remote, qwen: () => qwen };
}

/** The peaks of every process of that type; Chromium's names are 'renderer' (a page with its workers) and 'GPU'. */
export async function processMemory(page: Page, type: 'renderer' | 'GPU' = 'renderer') {
  const cdp = await page.context().browser()!.newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo') as { processInfo: { type: string; id: number }[] };
  const pids = processInfo.filter(p => p.type === type).map(p => p.id);
  return pids.map(pid => {
    const out = execFileSync('powershell', ['-NoProfile', '-Command', `$p = Get-Process -Id ${pid}; "$($p.PeakWorkingSet64) $($p.PeakPagedMemorySize64) $($p.WorkingSet64)"`]).toString().trim().split(' ').map(Number);
    return { pid, peakWorkingSetBytes: out[0], peakPrivateBytes: out[1], workingSetBytes: out[2] };
  });
}

/** Samples the renderer's working set and private bytes once a second into a CSV (ms since epoch, bytes, bytes). */
export async function startSampler(page: Page, file: string) {
  const cdp = await page.context().browser()!.newBrowserCDPSession();
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo') as { processInfo: { type: string; id: number }[] };
  const pid = processInfo.filter(p => p.type === 'renderer').map(p => p.id)[0];
  const { spawn } = await import('node:child_process');
  const script = `while ($true) { try { $p = Get-Process -Id ${pid} -ErrorAction Stop; "$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()),$($p.WorkingSet64),$($p.PrivateMemorySize64)" | Out-File -Append -Encoding ascii '${file}' } catch { break }; Start-Sleep -Milliseconds 1000 }`;
  const child = spawn('powershell', ['-NoProfile', '-Command', script], { stdio: 'ignore' });
  return () => child.kill();
}
